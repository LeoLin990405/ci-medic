// Anchored unlink, rename, create, and install. node:fs has no unlinkat/renameat,
// and a worker thread cannot chdir (ERR_WORKER_UNSUPPORTED_OPERATION), so the
// blocking syscall runs in a child whose cwd is private. The child opens the
// directory and compares (dev, ino) before chdir. A mismatch restores the
// previous cwd and does not create, write, or unlink anything. A later check
// uses lstat(".") and never chdirs back onto a path that may have been swapped
// (R21-01, R22-01).
import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { basename, dirname } from "node:path";
import { Aborted, ArtifactCorrupt, scrubIoCause, StoreUnavailable } from "../errors.js";
import { offloopShortWrite, offloopStallMs, offloopStatFaults, offloopUnlinkStallMs } from "./offloop-stall.js";

interface IoResult {
  readonly ok: boolean;
  readonly bytes?: Uint8Array;
  readonly missing?: boolean;
  readonly corrupt?: boolean;
  readonly tooLarge?: boolean;
  readonly dev?: number;
  readonly ino?: number;
  readonly nlink?: number;
  readonly ioCode?: string;
}

/** A live anchored-io helper. Test-only visibility: no host path is exposed. */
export interface AnchoredIoChild {
  readonly pid: number;
  readonly roots: readonly string[];
}

interface IoSignal {
  readonly aborted: boolean;
  addEventListener?(type: "abort", listener: () => void): void;
  removeEventListener?(type: "abort", listener: () => void): void;
}

interface Pending {
  readonly resolve: (result: IoResult) => void;
  readonly reject: (error: unknown) => void;
  onMkdir?: (stage?: string) => Promise<void>;
  onStaged?: (stage?: string) => Promise<void>;
  onVerified?: (stage?: string) => Promise<void>;
  onPinned?: (stage?: string) => Promise<void>;
  onSyscall?: (stage?: string) => Promise<void>;
  onAck?: (stage?: string) => Promise<void>;
  onPartial?: (stage?: string) => Promise<void>;
  aborted: boolean;
  deadline: number;
  commitNoted: boolean;
  signal?: IoSignal;
  onAbort?: (() => void) | undefined;
}

interface IoChild {
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  readonly pid?: number | undefined;
  unref(): void;
  kill(signal?: string): boolean;
  send(message: unknown): boolean;
  on(event: string, listener: (...args: unknown[]) => void): this;
  once(event: string, listener: (...args: unknown[]) => void): this;
  disconnect(): void;
}

/** Installs whose commit has already been sent. A timeout must wait for those. */
let commitsPending = 0;

function noteCommit(entry: Pending): void {
  if (entry.commitNoted) return;
  entry.commitNoted = true;
  commitsPending += 1;
}

function forgetCommit(entry: Pending): void {
  if (!entry.commitNoted) return;
  entry.commitNoted = false;
  if (commitsPending > 0) commitsPending -= 1;
}

/** True while a staged install has been told to rename and has not settled. */
export function anchoredCommitPending(): boolean {
  return commitsPending > 0;
}

// The install path is appended to the base helper. Function declarations are
// hoisted, so the message handler below can call installAnchored.
const INSTALL_CHILD_SOURCE = String.raw`
const crypto = require("node:crypto");
function enterAt(path, dev, ino) {
  try { process["chdir"](path); } catch (error) { return false; }
  let here;
  try { here = fs.lstatSync("."); } catch (error) { return false; }
  return here.isDirectory() && !here.isSymbolicLink() && here.dev === dev && here.ino === ino;
}
function openedDir(name) {
  const fd = fs.openSync(name, DIR);
  try {
    const info = fs.fstatSync(fd);
    const named = fs.lstatSync(name);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("not a directory");
    if (!named.isDirectory() || named.isSymbolicLink()) throw new Error("named entry is not a directory");
    if (named.dev !== info.dev || named.ino !== info.ino) throw new Error("identity drift");
    return { fd: fd, info: info };
  } catch (error) {
    try { fs.closeSync(fd); } catch (closeError) {}
    throw error;
  }
}
function isEEXIST(error) {
  return error !== null && typeof error === "object" && error.code === "EEXIST";
}
function readWhole(fd, size) {
  const out = Buffer.alloc(size);
  let offset = 0;
  while (offset < out.length) {
    const count = fs.readSync(fd, out, offset, out.length - offset, offset);
    if (!Number.isInteger(count) || count <= 0) return undefined;
    offset += count;
  }
  return offset === size ? out : undefined;
}
function shaOfBuffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}
function writeHeld(name, bytes, mode, shortWrite) {
  let fd = -1;
  try {
    fd = fs.openSync(name, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
    shortWrote = 0;
    if (!writeAll(fd, bytes, shortWrite)) return { ok: false, fd: fd, info: fs.fstatSync(fd) };
    fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
    return { ok: true, fd: fd, info: fs.fstatSync(fd) };
  } catch (error) {
    if (fd >= 0) { try { fs.closeSync(fd); } catch (closeError) {} }
    return { ok: false, fd: -1 };
  }
}
function stageMatches(msg, bytes, staged, stageInfo) {
  try {
    const named = fs.lstatSync(msg.leaf);
    const held = fs.fstatSync(staged.fd);
    if (!named.isFile() || named.isSymbolicLink()) return false;
    if (named.dev !== held.dev || named.ino !== held.ino) return false;
    if (held.dev !== staged.info.dev || held.ino !== staged.info.ino) return false;
    return sameBytes(staged.fd, bytes);
  } catch (error) {
    return false;
  }
}
// Classify the canonical leaf by opening it in the pinned shard: intact regular
// evidence, a confirmed corrupt regular file, or an untrusted entry. Only the
// first may be reused and only the second may be atomically replaced.
function sameExisting(name, bytes, expected) {
  let info;
  try { info = fs.lstatSync(name); } catch (error) {
    if (missing(error)) return { kind: "missing" };
    return { kind: "untrusted" };
  }
  if (info.isSymbolicLink() || !info.isFile()) return { kind: "untrusted" };
  if (info.size !== bytes.length) return { kind: "corrupt" };
  let fd = -1;
  try {
    fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const held = fs.fstatSync(fd);
    if (!held.isFile() || held.isSymbolicLink()) return { kind: "untrusted" };
    if (held.dev !== info.dev || held.ino !== info.ino || held.size !== bytes.length) return { kind: "untrusted" };
    const got = readWhole(fd, held.size);
    if (got === undefined) return { kind: "corrupt" };
    return shaOfBuffer(got) === expected ? { kind: "intact" } : { kind: "corrupt" };
  } catch (error) {
    return { kind: "untrusted" };
  } finally {
    if (fd >= 0) { try { fs.closeSync(fd); } catch (error) {} }
  }
}
function cleanupStage(msg, stageDev, stageIno, stagedInfo) {
  try {
    if (!enterAt(msg.dir, msg.dev, msg.ino)) return;
    let named;
    try { named = fs.lstatSync(msg.stage); } catch (error) { return; }
    if (named.isSymbolicLink() || !named.isDirectory() || named.dev !== stageDev || named.ino !== stageIno) return;
    const inside = msg.dir + "/" + msg.stage;
    if (!enterAt(inside, stageDev, stageIno)) return;
    if (stagedInfo !== undefined) {
      try {
        const leaf = fs.lstatSync(msg.leaf);
        if (!leaf.isSymbolicLink() && leaf.isFile() && leaf.dev === stagedInfo.dev && leaf.ino === stagedInfo.ino) fs.unlinkSync(msg.leaf);
      } catch (error) {}
    }
    if (!enterAt(msg.dir, msg.dev, msg.ino)) return;
    const again = fs.lstatSync(msg.stage);
    if (again.isSymbolicLink() || !again.isDirectory() || again.dev !== stageDev || again.ino !== stageIno) return;
    if (!enterAt(inside, stageDev, stageIno)) return;
    if (fs.readdirSync(".").length !== 0) return;
    if (!enterAt(msg.dir, msg.dev, msg.ino)) return;
    const final = fs.lstatSync(msg.stage);
    if (!final.isSymbolicLink() && final.isDirectory() && final.dev === stageDev && final.ino === stageIno) fs.rmdirSync(msg.stage);
  } catch (error) {}
}
function cleanupPub(msg, pubDev, pubIno, leafInfo) {
  try {
    if (!enterAt(msg.rootDir, msg.rootDev, msg.rootIno)) return;
    let named;
    try { named = fs.lstatSync(msg.pubName); } catch (error) { return; }
    if (named.isSymbolicLink() || !named.isDirectory() || named.dev !== pubDev || named.ino !== pubIno) return;
    const inside = msg.rootDir + "/" + msg.pubName;
    if (!enterAt(inside, pubDev, pubIno)) return;
    if (leafInfo !== undefined) {
      try {
        const leaf = fs.lstatSync(msg.final);
        if (!leaf.isSymbolicLink() && leaf.isFile() && leaf.dev === leafInfo.dev && leaf.ino === leafInfo.ino) fs.unlinkSync(msg.final);
      } catch (error) {}
    }
    if (!enterAt(msg.rootDir, msg.rootDev, msg.rootIno)) return;
    const again = fs.lstatSync(msg.pubName);
    if (again.isSymbolicLink() || !again.isDirectory() || again.dev !== pubDev || again.ino !== pubIno) return;
    if (!enterAt(inside, pubDev, pubIno)) return;
    if (fs.readdirSync(".").length !== 0) return;
    if (!enterAt(msg.rootDir, msg.rootDev, msg.rootIno)) return;
    const final = fs.lstatSync(msg.pubName);
    if (!final.isSymbolicLink() && final.isDirectory() && final.dev === pubDev && final.ino === pubIno) fs.rmdirSync(msg.pubName);
  } catch (error) {}
}
function waitDecision(id) {
  return new Promise((resolve) => { decisions.set(id, resolve); });
}
async function installAnchored(msg) {
  const bytes = asBuffer(msg.bytes);
  if (bytes === undefined) return false;
  if (!oneSegment(msg.leaf) || !oneSegment(msg.final) || !oneSegment(msg.stage) || !oneSegment(msg.pubName)) return false;
  if (typeof msg.rootDev !== "number" || typeof msg.rootIno !== "number") return false;
  if (!enterAt(msg.dir, msg.dev, msg.ino)) return false;
  let stageCreated = false;
  let stageInfo;
  let staged;
  let pubInfo;
  let pubLeafInfo;
  let succeeded = false;
  try {
    try { fs.mkdirSync(msg.stage, 0o700); stageCreated = true; } catch (error) { if (!isEEXIST(error)) return false; }
    if (!stageCreated) return false;
    if (msg.pauseMkdir === true) {
      process.send({ id: msg.id, phase: "mkdir", stage: msg.stage });
      const cmd = await waitDecision(msg.id);
      decisions.delete(msg.id);
      if (cmd !== "continue" || !enterAt(msg.dir, msg.dev, msg.ino)) return false;
    }
    const opened = openedDir(msg.stage);
    stageInfo = opened.info;
    try { fs.closeSync(opened.fd); } catch (error) {}
    const stageAbs = msg.dir + "/" + msg.stage;
    if (!enterAt(stageAbs, stageInfo.dev, stageInfo.ino)) return false;
    staged = writeHeld(msg.leaf, bytes, 0o400, msg.shortWrite === true);
    if (staged.ok !== true) {
      if (msg.pausePartial === true && staged.info !== undefined) {
        process.send({ id: msg.id, phase: "partial", wrote: shortWrote });
        await waitDecision(msg.id);
        decisions.delete(msg.id);
      }
      return false;
    }
    process.send({ id: msg.id, phase: "staged", dev: staged.info.dev, ino: staged.info.ino });
    const cmd = await waitDecision(msg.id);
    decisions.delete(msg.id);
    if (cmd !== "commit") return false;
    if (!enterAt(stageAbs, stageInfo.dev, stageInfo.ino) || !stageMatches(msg, bytes, staged, stageInfo)) return false;
    if (msg.pauseRename === true) {
      process.send({ id: msg.id, phase: "verified" });
      const next = await waitDecision(msg.id);
      decisions.delete(msg.id);
      if (next !== "rename") return false;
      if (!enterAt(stageAbs, stageInfo.dev, stageInfo.ino) || !stageMatches(msg, bytes, staged, stageInfo)) return false;
    }
    // A private .pub-* directory in the verified blob root. The install never
    // writes through a name that predates this call.
    if (!enterAt(msg.rootDir, msg.rootDev, msg.rootIno)) return false;
    try { fs.mkdirSync(msg.pubName, 0o700); } catch (error) { return false; }
    const pubOpened = openedDir(msg.pubName);
    pubInfo = pubOpened.info;
    try { fs.fchmodSync(pubOpened.fd, 0o700); } catch (error) {}
    try { fs.closeSync(pubOpened.fd); } catch (error) {}
    const pubAbs = msg.rootDir + "/" + msg.pubName;
    if (!enterAt(pubAbs, pubInfo.dev, pubInfo.ino)) return false;
    const published = writeHeld(msg.final, bytes, 0o400, false);
    pubLeafInfo = published.info;
    try { fs.closeSync(published.fd); } catch (error) {}
    if (published.ok !== true) return false;
    if (!enterAt(msg.rootDir, msg.rootDev, msg.rootIno)) return false;
    const pubNamed = fs.lstatSync(msg.pubName);
    if (pubNamed.isSymbolicLink() || !pubNamed.isDirectory() || pubNamed.dev !== pubInfo.dev || pubNamed.ino !== pubInfo.ino) return false;
    if (msg.pausePinned === true) {
      process.send({ id: msg.id, phase: "pinned" });
      const go = await waitDecision(msg.id);
      decisions.delete(msg.id);
      if (go !== "pinned-go") return false;
      // The pinned check is still before the syscall barrier: a stage moved
      // here must be refused. The later syscall barrier is allowed to move it
      // because the verified bytes already live in the private .pub-* link.
      if (!enterAt(stageAbs, stageInfo.dev, stageInfo.ino) || !stageMatches(msg, bytes, staged, stageInfo)) return false;
    }
    if (msg.pauseSyscall === true) {
      process.send({ id: msg.id, phase: "syscall" });
      const go = await waitDecision(msg.id);
      decisions.delete(msg.id);
      if (go !== "syscall-go") return false;
    }
    // The verified bytes are installed through a fresh same-directory temp and
    // an atomic rename. A corrupt regular canonical is repaired in place; an
    // intact one is reused unless this call asked for a new generation.
    if (!enterAt(msg.dir, msg.dev, msg.ino)) return false;
    const tempName = ".tmp-" + crypto.randomBytes(6).toString("hex");
    const temp = writeHeld(tempName, bytes, 0o400, false);
    if (temp.ok !== true) {
      if (temp.fd >= 0) { try { fs.closeSync(temp.fd); } catch (error) {} }
      return false;
    }
    try {
      const state = sameExisting(msg.final, bytes, msg.final);
      if (state.kind === "untrusted") return false;
      if (state.kind === "intact" && msg.replaceExisting !== true) {
        const named = fs.lstatSync(tempName);
        if (!named.isSymbolicLink() && named.isFile() && named.dev === temp.info.dev && named.ino === temp.info.ino) fs.unlinkSync(tempName);
        succeeded = true;
      } else {
        fs.renameSync(tempName, msg.final);
        const after = fs.lstatSync(msg.final);
        if (!after.isFile() || after.isSymbolicLink() || after.dev !== temp.info.dev || after.ino !== temp.info.ino) return false;
        succeeded = true;
      }
      const dirFd = fs.openSync(".", DIR);
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } finally {
      try { fs.closeSync(temp.fd); } catch (error) {}
      try {
        const left = fs.lstatSync(tempName);
        if (!left.isSymbolicLink() && left.isFile() && left.dev === temp.info.dev && left.ino === temp.info.ino) fs.unlinkSync(tempName);
      } catch (error) {}
    }
  } catch (error) {
    succeeded = false;
  } finally {
    if (staged !== undefined) {
      try { fs.closeSync(staged.fd); } catch (error) {}
      if (stageInfo !== undefined) cleanupStage(msg, stageInfo.dev, stageInfo.ino, staged.info);
    } else if (stageCreated && stageInfo !== undefined) {
      cleanupStage(msg, stageInfo.dev, stageInfo.ino, undefined);
    }
    if (pubInfo !== undefined) cleanupPub(msg, pubInfo.dev, pubInfo.ino, pubLeafInfo);
  }
  if (!succeeded) return false;
  if (msg.pauseAck === true) {
    process.send({ id: msg.id, phase: "ack" });
    const ack = await waitDecision(msg.id);
    decisions.delete(msg.id);
    if (ack !== "ack-go") return false;
  }
  return true;
}
`;

// Runs inside the child. Replies carry only id and ok: a host path never
// crosses back to the caller.
const IO_CHILD_SOURCE = [
  'const fs = require("node:fs");',
  "const DIR = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;",
  "let pinFd = -1;",
  "let pinDev = 0;",
  "let pinIno = 0;",
  "let pinPath = \"\";",
  "let rootDev = 0;",
  "let rootIno = 0;",
  "let shortWrote = 0;",
  "function stall(ms) {",
  "  if (typeof ms !== \"number\" || !(ms > 0)) return;",
  "  const end = Date.now() + ms;",
  "  while (Date.now() < end) {}",
  "}",
  "function oneSegment(name) {",
  "  return typeof name === \"string\" && name.length > 0 && name !== \".\" && name !== \"..\" && !name.includes(\"/\") && !name.includes(\"\\u0000\");",
  "}",
  "function missing(error) {",
  "  return error !== null && typeof error === \"object\" && (error.code === \"ENOENT\" || error.code === \"ENOTDIR\");",
  "}",
  "function still(msg) {",
  "  let here;",
  "  try { here = fs.lstatSync(\".\"); } catch (error) { return false; }",
  "  return here.isDirectory() && !here.isSymbolicLink() && here.dev === msg.dev && here.ino === msg.ino;",
  "}",
  "function dotIs(dev, ino) {",
  "  let here;",
  "  try { here = fs.lstatSync(\".\"); } catch (error) { return false; }",
  "  return here.isDirectory() && !here.isSymbolicLink() && here.dev === dev && here.ino === ino;",
  "}",
  "function pinHeld() {",
  "  if (pinFd < 0) return false;",
  "  let held;",
  "  let named;",
  "  try {",
  "    held = fs.fstatSync(pinFd);",
  "    named = fs.lstatSync(pinPath);",
  "  } catch (error) { return false; }",
  "  return held.isDirectory() && !held.isSymbolicLink() && named.isDirectory() && !named.isSymbolicLink() && held.dev === pinDev && held.ino === pinIno && named.dev === held.dev && named.ino === held.ino;",
  "}",
  "function pinDot() {",
  "  if (!pinHeld()) return false;",
  "  let dot;",
  "  try { dot = fs.lstatSync(\".\"); } catch (error) { return false; }",
  "  return dot.isDirectory() && !dot.isSymbolicLink() && dot.dev === pinDev && dot.ino === pinIno;",
  "}",
  "function rememberPin(msg) {",
  "  if (pinFd >= 0) { try { fs.closeSync(pinFd); } catch (error) {} pinFd = -1; }",
  "  let fd = -1;",
  "  try {",
  "    fd = fs.openSync(\".\", DIR);",
  "    const info = fs.fstatSync(fd);",
  "    if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== msg.dev || info.ino !== msg.ino) {",
  "      try { fs.closeSync(fd); } catch (error) {}",
  "      return false;",
  "    }",
  "    pinFd = fd;",
  "    pinDev = info.dev;",
  "    pinIno = info.ino;",
  "    pinPath = process.cwd();",
  "    return pinDot();",
  "  } catch (error) {",
  "    if (fd >= 0) { try { fs.closeSync(fd); } catch (e) {} }",
  "    return false;",
  "  }",
  "}",
  "function backToPin() {",
  "  if (pinFd < 0) return false;",
  "  if (typeof fs.fchdirSync === \"function\") {",
  "    try { fs.fchdirSync(pinFd); } catch (error) { return false; }",
  "  } else {",
  "    try { process[\"chdir\"](pinPath); } catch (error) { return false; }",
  "  }",
  "  return pinDot();",
  "}",
  "function stageInside(staged) {",
  "  if (!staged || typeof staged.stageDir !== \"string\" || pinPath === \"\") return false;",
  "  try {",
  "    const linked = fs.lstatSync(pinPath + \"/\" + staged.stageDir);",
  "    return linked.isDirectory() && !linked.isSymbolicLink() && linked.dev === staged.stageDev && linked.ino === staged.stageIno;",
  "  } catch (error) { return false; }",
  "}",
  "function enter(msg) {",
  "  let fd = -1;",
  "  try {",
  "    fd = fs.openSync(msg.dir, DIR);",
  "    const info = fs.fstatSync(fd);",
  "    if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== msg.dev || info.ino !== msg.ino) return false;",
  "  } catch (error) {",
  "    return false;",
  "  } finally {",
  "    if (fd >= 0) { try { fs.closeSync(fd); } catch (error) {} }",
  "  }",
  "  let previous;",
  "  try { previous = process.cwd(); } catch (error) { previous = undefined; }",
  "  try { process[\"chdir\"](msg.dir); } catch (error) { return false; }",
  "  if (!still(msg) || !rememberPin(msg)) {",
  "    if (typeof previous === \"string\") { try { process[\"chdir\"](previous); } catch (error) {} }",
  "    return false;",
  "  }",
  "  return true;",
  "}",
  "function fsyncDir() {",
  "  const fd = fs.openSync(\".\", fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);",
  "  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }",
  "}",
  "function unlinkIfMatch(leaf, info) {",
  "  if (!info) return;",
  "  try {",
  "    const named = fs.lstatSync(leaf);",
  "    if (named.isSymbolicLink() || named.dev !== info.dev || named.ino !== info.ino) return;",
  "    fs.unlinkSync(leaf);",
  "  } catch (error) {}",
  "}",
  "function statLeaf(msg) {",
  "  if (!still(msg) || !oneSegment(msg.leaf)) return { ok: false };",
  "  let info;",
  "  try { info = fs.lstatSync(msg.leaf); } catch (error) { return { ok: false, missing: missing(error) }; }",
  "  if (info.isSymbolicLink() || !info.isFile()) return { ok: false, corrupt: true };",
  "  let fd = -1;",
  "  try {",
  "    fd = fs.openSync(msg.leaf, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);",
  "    const held = fs.fstatSync(fd);",
  "    if (!held.isFile() || held.isSymbolicLink() || held.dev !== info.dev || held.ino !== info.ino) return { ok: false, corrupt: true };",
  "    if (msg.statFailFstat === true) return { ok: false, ioCode: \"EIO\" };",
  "    if (msg.statFailLstat === true) return { ok: false, ioCode: \"injected\" };",
  "    return { ok: true, dev: held.dev, ino: held.ino, nlink: typeof held.nlink === \"number\" ? held.nlink : 1 };",
  "  } catch (error) {",
  "    if (missing(error)) return { ok: false, missing: true };",
  "    if (error !== null && typeof error === \"object\" && error.code === \"ELOOP\") return { ok: false, corrupt: true };",
  "    return { ok: false };",
  "  } finally { if (fd >= 0) { try { fs.closeSync(fd); } catch (error) {} } }",
  "}",
  "function unlinkLeaf(msg) {",
  "  if (!oneSegment(msg.leaf) || !still(msg)) return false;",
  "  let info;",
  "  try { info = fs.lstatSync(msg.leaf); } catch (error) { return missing(error); }",
  "  if (info.isSymbolicLink()) return false;",
  "  if (typeof msg.fileDev === \"number\" && (info.dev !== msg.fileDev || info.ino !== msg.fileIno)) return true;",
  "  if (typeof msg.unlinkStallMs === \"number\" && msg.unlinkStallMs > 0) {",
  "    const cap = Date.now() + Math.min(msg.unlinkStallMs, 10000);",
  "    const stop = typeof msg.stopAt === \"number\" ? msg.stopAt : cap;",
  "    const end = cap < stop ? cap : stop;",
  "    while (Date.now() < end) {}",
  "    if (Date.now() >= stop) return false;",
  "    let again;",
  "    try { again = fs.lstatSync(msg.leaf); } catch (error) { return missing(error); }",
  "    if (again.isSymbolicLink() || again.dev !== info.dev || again.ino !== info.ino) return true;",
  "  }",
  "  fs.unlinkSync(msg.leaf);",
  "  fsyncDir();",
  "  return true;",
  "}",
  "function renameLeaf(msg) {",
  "  if (!oneSegment(msg.from) || !oneSegment(msg.to) || !still(msg)) return false;",
  "  const info = fs.lstatSync(msg.from);",
  "  if (!info.isFile() || info.isSymbolicLink()) return false;",
  "  if (info.dev !== msg.fileDev || info.ino !== msg.fileIno) return false;",
  "  try {",
  "    const dest = fs.lstatSync(msg.to);",
  "    if (dest.isSymbolicLink()) return false;",
  "  } catch (error) {",
  "    if (!missing(error)) return false;",
  "  }",
  "  fs.renameSync(msg.from, msg.to);",
  "  fsyncDir();",
  "  return still(msg);",
  "}",
  "function asBuffer(bytes) {",
  "  if (Buffer.isBuffer(bytes)) return bytes;",
  "  if (bytes instanceof Uint8Array) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);",
  "  return undefined;",
  "}",
  "function writeAll(fd, bytes, shortWrite) {",
  "  if (shortWrite === true) {",
  "    const mid = Math.floor(bytes.length / 2);",
  "    if (!(mid > 0)) return false;",
  "    const wrote = fs.writeSync(fd, bytes, 0, mid, 0);",
  "    if (wrote !== mid) return false;",
  "    shortWrote = wrote;",
  "    return false;",
  "  }",
  "  let offset = 0;",
  "  while (offset < bytes.length) {",
  "    const wrote = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);",
  "    if (!Number.isInteger(wrote) || wrote <= 0) return false;",
  "    offset += wrote;",
  "  }",
  "  return true;",
  "}",
  "function writeBytes(msg) {",
  "  if (!oneSegment(msg.leaf) || !still(msg)) return false;",
  "  const bytes = asBuffer(msg.bytes);",
  "  if (bytes === undefined) return false;",
  "  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;",
  "  let fd = -1;",
  "  let info;",
  "  let ok = false;",
  "  try {",
  "    fd = fs.openSync(msg.leaf, flags, 0o644);",
  "    const wroteAll = writeAll(fd, bytes, msg.shortWrite);",
  "    info = fs.fstatSync(fd);",
  "    if (!wroteAll || !info.isFile() || info.size !== bytes.length) return false;",
  "    fs.fsyncSync(fd);",
  "    ok = true;",
  "    return still(msg);",
  "  } catch (error) {",
  "    return false;",
  "  } finally {",
  "    if (fd >= 0) { try { fs.closeSync(fd); } catch (error) {} }",
  "    if (!ok && still(msg)) unlinkIfMatch(msg.leaf, info);",
  "  }",
  "}",
  "function sameBytes(fd, bytes) {",
  "  const info = fs.fstatSync(fd);",
  "  if (!info.isFile() || info.size !== bytes.length) return false;",
  "  const got = Buffer.alloc(bytes.length);",
  "  let offset = 0;",
  "  while (offset < got.length) {",
  "    const read = fs.readSync(fd, got, offset, got.length - offset, offset);",
  "    if (!Number.isInteger(read) || read <= 0) return false;",
  "    offset += read;",
  "  }",
  "  return got.equals(bytes);",
  "}",
  "function removeStageName(stage) {",
  "  if (!oneSegment(stage)) return;",
  "  // The stage is this helper's private 0700 directory. Remove it with its",
  "  // remaining leaf even if an unlink raced, but never follow a symlink.",
  "  try { fs.rmSync(stage, { recursive: true, force: true }); } catch (error) {}",
  "}",
  "function dropStaged(staged, msg) {",
  "  const inside = staged ? stageInside(staged) : false;",
  "  if (staged) {",
  "    if (inside && staged.inside === true) {",
  "      try { fs.fchdirSync(staged.stageDirFd); } catch (error) {}",
  "      if (dotIs(staged.stageDev, staged.stageIno)) {",
  "        try {",
  "          const held = fs.fstatSync(staged.fd);",
  "          unlinkIfMatch(staged.leaf, held);",
  "        } catch (error) {}",
  "      }",
  "    }",
  "    try { fs.closeSync(staged.fd); } catch (error) {}",
  "    try { fs.closeSync(staged.stageDirFd); } catch (error) {}",
  "    if (staged.inside === true) {",
  "      staged.inside = false;",
  "      if (pinFd >= 0) { try { fs.fchdirSync(pinFd); } catch (error) {} }",
  "    }",
  "  }",
  "  backToPin();",
  "  if (staged && dotIs(pinDev, pinIno)) removeStageName(staged.stageDir);",
  "  else if (!staged && msg && dotIs(pinDev, pinIno)) removeStageName(msg.stage);",
  "  cleanupPublish(msg, staged);",
  "}",
  "function openStage(msg) {",
  "  let dirFd = -1;",
  "  try {",
  "    dirFd = fs.openSync(msg.stage, DIR);",
  "  } catch (error) {",
  "    return undefined;",
  "  }",
  "  try {",
  "    const opened = fs.fstatSync(dirFd);",
  "    if (!opened.isDirectory() || opened.isSymbolicLink()) return undefined;",
  "    let named;",
  "    try { named = fs.lstatSync(msg.stage); } catch (error) { return undefined; }",
  "    if (named.isSymbolicLink() || !named.isDirectory() || named.dev !== opened.dev || named.ino !== opened.ino) return undefined;",
  "    fs.fchmodSync(dirFd, 0o700);",
  "    const rootDev = msg.dev;",
  "    const rootIno = msg.ino;",
  "    try { process[\"chdir\"](msg.stage); } catch (error) { return undefined; }",
  "    let here;",
    "    try { here = fs.lstatSync(\".\"); } catch (error) {",
  "      backToPin();",
  "      return undefined;",
  "    }",
  "    if (here.isSymbolicLink() || here.dev !== opened.dev || here.ino !== opened.ino) {",
  "      backToPin();",
  "      return undefined;",
  "    }",
  "    const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;",
  "    let fd = -1;",
  "    let keep = false;",
  "    try {",
      "      fd = fs.openSync(msg.leaf, flags, 0o400);",
  "      const bytes = asBuffer(msg.bytes);",
  "      shortWrote = 0;",
  "      const wroteAll = bytes !== undefined && writeAll(fd, bytes, msg.shortWrite);",
  "      if (!wroteAll && shortWrote > 0) {",
  "        const partial = fs.fstatSync(fd);",
  "        const partialFd = fd;",
  "        fd = -1;",
  "        keep = true;",
  "        const stageFd = dirFd;",
  "        dirFd = -1;",
  "        return { partial: true, wrote: shortWrote, fd: partialFd, dev: partial.dev, ino: partial.ino, size: partial.size, leaf: msg.leaf, stageDir: msg.stage, stageDirFd: stageFd, stageDev: opened.dev, stageIno: opened.ino, inside: true, rootDev: rootDev, rootIno: rootIno };",
  "      }",
  "      if (!wroteAll) return undefined;",
  "      const info = fs.fstatSync(fd);",
  "      if (!info.isFile() || info.size !== bytes.length) return undefined;",
  "      fs.fchmodSync(fd, 0o400);",
  "      fs.fsyncSync(fd);",
  "      const held = fd;",
  "      fd = -1;",
  "      const stageFd = dirFd;",
  "      dirFd = -1;",
  "      keep = true;",
  "      return { fd: held, dev: info.dev, ino: info.ino, size: info.size, leaf: msg.leaf, stageDir: msg.stage, stageDirFd: stageFd, stageDev: opened.dev, stageIno: opened.ino, inside: true, rootDev: rootDev, rootIno: rootIno };",
  "    } catch (error) {",
  "      return undefined;",
  "    } finally {",
  "      if (!keep && fd >= 0) {",
  "        try { unlinkIfMatch(msg.leaf, fs.fstatSync(fd)); } catch (error) {}",
  "      }",
      "      if (fd >= 0) { try { fs.closeSync(fd); } catch (error) {} }",
  "      if (!keep) backToPin();",
  "    }",
  "  } finally {",
  "    try { fs.closeSync(dirFd); } catch (error) {}",
  "  }",
  "}",
  "function exposeLeaf(msg) {",
  "  if (!still(msg) || !oneSegment(msg.leaf) || typeof msg.privateDir !== \"string\" || msg.privateDir.length === 0) return false;",
  "  let info;",
  "  try { info = fs.lstatSync(msg.leaf); } catch (error) { return false; }",
  "  if (!info.isFile() || info.isSymbolicLink()) return false;",
  "  const priv = msg.privateDir + \"/\" + msg.leaf;",
  "  try { fs.mkdirSync(msg.privateDir, { mode: 0o700 }); } catch (error) { return false; }",
  "  try { fs.chmodSync(msg.privateDir, 0o700); } catch (error) { try { fs.rmdirSync(msg.privateDir); } catch (e) {} return false; }",
  "  try { fs.linkSync(msg.leaf, priv); } catch (error) { try { fs.rmdirSync(msg.privateDir); } catch (e) {} return false; }",
  "  let linked;",
  "  try { linked = fs.lstatSync(priv); } catch (error) { try { fs.unlinkSync(priv); } catch (e) {} try { fs.rmdirSync(msg.privateDir); } catch (e) {} return false; }",
  "  if (linked.isSymbolicLink() || !linked.isFile() || linked.dev !== info.dev || linked.ino !== info.ino) {",
  "    try { fs.unlinkSync(priv); } catch (e) {}",
  "    try { fs.rmdirSync(msg.privateDir); } catch (e) {}",
  "    return false;",
  "  }",
  "  msg.exposed = { dev: info.dev, ino: info.ino };",
  "  return true;",
  "}",
  "function stagedReady(msg, staged) {",
  "  const bytes = asBuffer(msg.bytes);",
  "  if (bytes === undefined || !staged || staged.inside !== true) return false;",
  "  try {",
  "    const named = fs.lstatSync(staged.leaf);",
  "    const held = fs.fstatSync(staged.fd);",
  "    if (!named.isFile() || named.isSymbolicLink() || named.dev !== held.dev || named.ino !== held.ino) return false;",
  "    if (named.dev !== staged.dev || named.ino !== staged.ino) return false;",
  "    if (!sameBytes(staged.fd, bytes)) return false;",
  "    return pinHeld() && stageInside(staged);",
  "  } catch (error) { return false; }",
  "}",
  "function rootHeld() {",
  "  let here;",
  "  try { here = fs.lstatSync(\".\"); } catch (error) { return false; }",
  "  return here.isDirectory() && !here.isSymbolicLink() && here.dev === rootDev && here.ino === rootIno;",
  "}",
  "function enterParentRoot(msg) {",
  "  if (pinFd < 0 || typeof msg.rootDir !== \"string\" || msg.rootDir.length === 0) return false;",
  "  let here;",
  "  let parent;",
  "  try { here = fs.lstatSync(\".\"); parent = fs.lstatSync(\"..\"); } catch (error) { return false; }",
  "  if (!here.isDirectory() || here.isSymbolicLink() || here.dev !== pinDev || here.ino !== pinIno) return false;",
  "  if (!parent.isDirectory() || parent.isSymbolicLink()) return false;",
  "  let fd = -1;",
  "  try {",
  "    fd = fs.openSync(msg.rootDir, DIR);",
  "    const info = fs.fstatSync(fd);",
  "    if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== parent.dev || info.ino !== parent.ino) return false;",
  "    process[\"chdir\"](msg.rootDir);",
  "    const rootHere = fs.lstatSync(\".\");",
  "    if (rootHere.isSymbolicLink() || !rootHere.isDirectory() || rootHere.dev !== info.dev || rootHere.ino !== info.ino) return false;",
  "    rootDev = info.dev;",
  "    rootIno = info.ino;",
  "    return true;",
  "  } catch (error) { return false; } finally { if (fd >= 0) { try { fs.closeSync(fd); } catch (error) {} } }",
  "}",
  "function cleanupPublish(msg, staged) {",
  "  if (!msg || !oneSegment(msg.pubName) || !oneSegment(msg.final) || !rootHeld()) return;",
  "  try {",
  "    const named = fs.lstatSync(msg.pubName);",
  "    if (named.isSymbolicLink() || !named.isDirectory()) return;",
  "    if (typeof msg.pubDev !== \"number\" || named.dev !== msg.pubDev || named.ino !== msg.pubIno) return;",
  "    try {",
  "      const leaf = fs.lstatSync(msg.pubName + \"/\" + msg.final);",
  "      if (staged && !leaf.isSymbolicLink() && leaf.isFile() && leaf.dev === staged.dev && leaf.ino === staged.ino) {",
  "        fs.unlinkSync(msg.pubName + \"/\" + msg.final);",
  "      }",
  "    } catch (error) {}",
  "    try { fs.rmdirSync(msg.pubName); } catch (error) {}",
  "  } catch (error) {}",
  "}",
  "function sameExistingSha(dest, staged, msg) {",
  "  const crypto = require(\"node:crypto\");",
  "  let existing;",
  "  try { existing = fs.lstatSync(dest); } catch (error) { return false; }",
  "  if (existing.isSymbolicLink() || !existing.isFile() || existing.size !== staged.size) return false;",
  "  let fd = -1;",
  "  try {",
  "    fd = fs.openSync(dest, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);",
  "    const held = fs.fstatSync(fd);",
  "    if (!held.isFile() || held.isSymbolicLink() || held.dev !== existing.dev || held.ino !== existing.ino || held.size !== staged.size) return false;",
  "    const got = Buffer.alloc(held.size);",
  "    let offset = 0;",
  "    while (offset < got.length) {",
  "      const count = fs.readSync(fd, got, offset, got.length - offset, offset);",
  "      if (!Number.isInteger(count) || count <= 0) return false;",
  "      offset += count;",
  "    }",
  "    return crypto.createHash(\"sha256\").update(got).digest(\"hex\") === msg.final;",
  "  } catch (error) { return false; } finally { if (fd >= 0) { try { fs.closeSync(fd); } catch (error) {} } }",
  "}",
  "function commitStaged(msg, staged) {",
  "  const bytes = asBuffer(msg.bytes);",
  "  if (bytes === undefined || staged.inside !== true) return false;",
  "  let pubFd = -1;",
  "  try {",
  "    if (!stageInside(staged) || !pinHeld()) return false;",
  "    let here;",
  "    try { here = fs.lstatSync(\".\"); } catch (error) { return false; }",
  "    if (here.isSymbolicLink() || here.dev !== staged.stageDev || here.ino !== staged.stageIno) return false;",
  "    const named = fs.lstatSync(staged.leaf);",
  "    const held = fs.fstatSync(staged.fd);",
  "    if (!named.isFile() || named.isSymbolicLink() || named.dev !== held.dev || named.ino !== held.ino) return false;",
  "    if (named.dev !== staged.dev || named.ino !== staged.ino) return false;",
  "    if (!sameBytes(staged.fd, bytes)) return false;",
  "    if (!backToPin() || !pinDot()) return false;",
  "    const from = \"./\" + staged.stageDir + \"/\" + staged.leaf;",
  "    let fromInfo;",
  "    try { fromInfo = fs.lstatSync(from); } catch (error) { return false; }",
  "    if (fromInfo.isSymbolicLink() || fromInfo.dev !== staged.dev || fromInfo.ino !== staged.ino) return false;",
  "    if (!enterParentRoot(msg)) return false;",
  "    if (!oneSegment(msg.pubName)) return false;",
  "    try { fs.mkdirSync(msg.pubName, { mode: 0o700 }); } catch (error) { return false; }",
  "    try { fs.chmodSync(msg.pubName, 0o700); } catch (error) { return false; }",
  "    pubFd = fs.openSync(msg.pubName, DIR);",
  "    const pubInfo = fs.fstatSync(pubFd);",
  "    const pubNamed = fs.lstatSync(msg.pubName);",
  "    if (!pubInfo.isDirectory() || pubInfo.isSymbolicLink() || pubNamed.isSymbolicLink() || !pubNamed.isDirectory() || pubNamed.dev !== pubInfo.dev || pubNamed.ino !== pubInfo.ino) return false;",
  "    msg.pubDev = pubInfo.dev;",
  "    msg.pubIno = pubInfo.ino;",
  "    const pubLeaf = msg.pubName + \"/\" + msg.final;",
  "    try { fs.linkSync(msg.shardBase + \"/\" + msg.stage + \"/\" + msg.leaf, pubLeaf); } catch (error) { return false; }",
  "    const linked = fs.lstatSync(pubLeaf);",
  "    if (linked.isSymbolicLink() || !linked.isFile() || linked.dev !== staged.dev || linked.ino !== staged.ino) return false;",
  "    fs.fsyncSync(pubFd);",
  "    if (msg.pauseSyscall === true) return { ready: true };",
  "    return finishInstall(staged, msg);",
  "  } catch (error) {",
  "    if (rootHeld()) cleanupPublish(msg, staged);",
  "    return false;",
  "  } finally {",
  "    if (pubFd >= 0) { try { fs.closeSync(pubFd); } catch (error) {} }",
  "  }",
  "}",
  "function finishInstall(staged, msg) {",
  "  let backup = \"\";",
  "  try {",
  "    if (!rootHeld()) return false;",
  "    const namedPub = fs.lstatSync(msg.pubName);",
  "    if (namedPub.isSymbolicLink() || !namedPub.isDirectory() || namedPub.dev !== msg.pubDev || namedPub.ino !== msg.pubIno) return false;",
  "    const pubLeaf = msg.pubName + \"/\" + msg.final;",
  "    let pubLeafInfo;",
  "    try { pubLeafInfo = fs.lstatSync(pubLeaf); } catch (error) { return false; }",
  "    if (pubLeafInfo.isSymbolicLink() || !pubLeafInfo.isFile() || pubLeafInfo.dev !== staged.dev || pubLeafInfo.ino !== staged.ino) return false;",
  "    const dest = msg.shardBase + \"/\" + msg.final;",
  "    let linked = false;",
  "    try {",
  "      fs.linkSync(pubLeaf, dest);",
  "      linked = true;",
  "    } catch (error) {",
  "      if (!error || error.code !== \"EEXIST\") return false;",
  "      if (!sameExistingSha(dest, staged, msg)) return false;",
  "      if (msg.replaceExisting === true) {",
  "        backup = msg.pubName + \"/.old-\" + Date.now() + \"-\" + Math.floor(Math.random() * 1e9);",
  "        try { fs.renameSync(dest, backup); } catch (renameError) { backup = \"\"; return false; }",
  "        try {",
  "          fs.linkSync(pubLeaf, dest);",
  "          linked = true;",
  "        } catch (linkError) {",
  "          try { fs.renameSync(backup, dest); } catch (restoreError) {}",
  "          backup = \"\";",
  "          return false;",
  "        }",
  "      }",
  "    }",
  "    if (linked) {",
  "      let after;",
  "      try { after = fs.lstatSync(dest); } catch (error) { after = undefined; }",
  "      if (after === undefined || after.isSymbolicLink() || !after.isFile() || after.dev !== staged.dev || after.ino !== staged.ino) {",
  "        if (after !== undefined) unlinkIfMatch(dest, after);",
  "        if (backup !== \"\") { try { fs.renameSync(backup, dest); } catch (restoreError) {} }",
  "        backup = \"\";",
  "        return false;",
  "      }",
  "    }",
  "    if (backup !== \"\") { try { fs.unlinkSync(backup); } catch (error) {} backup = \"\"; }",
  "    cleanupPublish(msg, staged);",
  "    try { if (pinFd >= 0) fs.fsyncSync(pinFd); } catch (error) {}",
  "    return true;",
  "  } catch (error) {",
  "    if (backup !== \"\") { try { fs.unlinkSync(backup); } catch (cleanupError) {} }",
  "    if (rootHeld()) cleanupPublish(msg, staged);",
  "    return false;",
  "  }",
  "}",
  "const decisions = new Map();",
  "let chain = Promise.resolve();",
  "function enqueue(run) {",
  "  const next = chain.then(run, run);",
  "  chain = next.then(() => undefined, () => undefined);",
  "  return next;",
  "}",
  'process.on("message", (msg) => {',
  "  if (msg.cmd === \"ready\") { process.send({ ready: true }); return; }",
  "  if (msg.cmd === \"commit\" || msg.cmd === \"abort\" || msg.cmd === \"continue\" || msg.cmd === \"rename\" || msg.cmd === \"pinned-go\" || msg.cmd === \"syscall-go\" || msg.cmd === \"ack-go\") {",
  "    const decide = decisions.get(msg.id);",
  "    if (decide) decide(msg.cmd);",
  "    return;",
  "  }",
  "  function waitCmd(id) {",
  "    return new Promise((resolve) => { decisions.set(id, resolve); });",
  "  }",
  "  enqueue(() => (async () => {",
  "    let ok = false;",
  "    let staged;",
  "    let made = false;",
  "    try {",
  "      if (enter(msg)) {",
  "        stall(msg.stallMs);",
  "        if (still(msg)) {",
  "          if (msg.cmd === \"expose\") {",
  "            if (exposeLeaf(msg)) { process.send({ id: msg.id, ok: true, dev: msg.exposed.dev, ino: msg.exposed.ino }); return; }",
  "            process.send({ id: msg.id, ok: false });",
  "            return;",
  "          }",
  "          if (msg.cmd === \"stat\") {",
  "            const result = statLeaf(msg);",
  "            process.send({ id: msg.id, ...result });",
  "            return;",
  "          }",
  "          if (msg.cmd === \"unlink\") ok = unlinkLeaf(msg);",
  "          else if (msg.cmd === \"rename\") ok = renameLeaf(msg);",
  "          else if (msg.cmd === \"write\") ok = writeBytes(msg);",
  "          else if (msg.cmd === \"install\" && oneSegment(msg.leaf) && oneSegment(msg.final) && oneSegment(msg.stage)) {",
  "            ok = await installAnchored(msg);",
  "          }",
  "        }",
  "      }",
  "    } catch (error) {",
  "      ok = false;",
  "    }",
  "    if (staged) dropStaged(staged, msg);",
  "    else if (made) dropStaged(undefined, msg);",
  "    process.send({ id: msg.id, ok: ok });",
  "  })());",
  "});",
  'process.on("disconnect", () => process.exit(0));',
].join("\n") + "\n" + INSTALL_CHILD_SOURCE;

/** A stalled helper must finish before this fires. The stall itself is capped at 10s. */
const IO_CHILD_BUDGET_MS = 15_000;

/**
 * A mutating helper runs inside a shard prefix (`<data>/blobs/<aa>`), but the
 * blob lock holder waits on the blobs root (`<data>/blobs`). Register the exit
 * reap under both keys so a timeout keyed on either one observes the same child
 * exit before the lock is released (R27-02).
 */
function rootsFor(dir: string): string[] {
  const keys = [dir];
  const parent = dirname(dir);
  if (basename(parent) === "blobs" && parent !== dir) keys.push(parent);
  return keys;
}

/** True once the kernel reports the pid gone. A kill error alone is not exit. */
function pidGone(pid: number | undefined): boolean {
  if (pid === undefined || pid <= 0) return true;
  const kill = (process as unknown as { kill?: (pid: number, signal: number) => void }).kill;
  if (kill === undefined) return true;
  try {
    kill(pid, 0);
    return false;
  } catch (error) {
    return (error as { code?: string }).code === "ESRCH";
  }
}

class AnchoredIoHost {
  private child: IoChild | null = null;
  private nextId = 1;
  private readonly ledgers = new Map<IoChild, Map<number, Pending>>();
  private readonly oneShot = new WeakSet<IoChild>();
  private readonly childRoots = new WeakMap<IoChild, string[]>();
  private readonly reaps = new Map<IoChild, Promise<void>>();
  private readonly exits = new Map<number, number>();
  private readonly rootReaps = new Map<string, Set<Promise<void>>>();

  exitAt(pid: number): number | undefined {
    return this.exits.get(pid);
  }

  children(): AnchoredIoChild[] {
    const out: AnchoredIoChild[] = [];
    for (const child of this.ledgers.keys()) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      if (typeof child.pid !== "number") continue;
      out.push({ pid: child.pid, roots: this.childRoots.get(child) ?? [] });
    }
    return out;
  }

  stats(): { children: number; ledgers: number } {
    for (const child of [...this.ledgers.keys()]) {
      if (child.exitCode !== null || child.signalCode !== null) this.ledgers.delete(child);
    }
    return { children: this.ledgers.size, ledgers: this.ledgers.size };
  }

  private ledger(child: IoChild): Map<number, Pending> {
    const existing = this.ledgers.get(child);
    if (existing !== undefined) return existing;
    const created = new Map<number, Pending>();
    this.ledgers.set(child, created);
    return created;
  }

  private spawnChild(root?: string): IoChild {
    // The local shim's spawn options omit serialization. The property has to
    // stay on the object: JSON would turn the verified bytes into a plain
    // object, and advanced serialization keeps the Uint8Array (R21-04).
    const ioOptions: { stdio: Array<"ignore" | "pipe" | "inherit" | "ipc">; serialization: "advanced" } = {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      serialization: "advanced",
    };
    const child = spawn(process.execPath, ["-e", IO_CHILD_SOURCE], ioOptions) as unknown as IoChild;
    const pending = this.ledger(child);
    if (typeof root === "string" && root.length > 0) this.childRoots.set(child, rootsFor(root));
    child.unref();
    child.on("message", (raw: unknown) => {
      const message = raw as { id?: unknown; ok?: unknown; phase?: unknown; stage?: unknown; dev?: unknown; ino?: unknown };
      const id = message.id;
      if (typeof id !== "number") return;
      const entry = pending.get(id);
      if (entry === undefined) return;
      if (message.phase === "mkdir" || message.phase === "staged" || message.phase === "verified" || message.phase === "pinned" || message.phase === "syscall" || message.phase === "ack" || message.phase === "partial") {
        void this.advance(child, pending, id, entry, message);
        return;
      }
      pending.delete(id);
      this.detach(entry);
      forgetCommit(entry);
      const ok = message.ok === true;
      if (this.oneShot.has(child)) {
        // One-shot helpers must exit before the caller observes settle, so
        // active child/ledger counts return to baseline (R26-01).
        const result: IoResult = {
          ok,
          ...(typeof message.dev === "number" ? { dev: message.dev } : {}),
          ...(typeof message.ino === "number" ? { ino: message.ino } : {}),
        };
        void this.reapOneShot(child).then(() => {
          entry.resolve(result);
        }, () => {
          entry.resolve(result);
        });
        return;
      }
      entry.resolve({
        ok,
        ...(typeof message.dev === "number" ? { dev: message.dev } : {}),
        ...(typeof message.ino === "number" ? { ino: message.ino } : {}),
      });
    });
    const fail = (): void => {
      const waiting = [...pending.values()];
      pending.clear();
      this.ledgers.delete(child);
      if (this.child === child) this.child = null;
      for (const entry of waiting) {
        this.detach(entry);
        forgetCommit(entry);
        entry.reject(entry.aborted || entry.signal?.aborted === true ? new Aborted() : new StoreUnavailable());
      }
      this.finishReap(child);
    };
    child.on("error", fail);
    child.on("exit", () => {
      if (typeof child.pid === "number") this.exits.set(child.pid, Date.now());
      fail();
    });
    return child;
  }

  private ensure(): IoChild {
    const existing = this.child;
    if (existing !== null) return existing;
    const child = this.spawnChild();
    this.child = child;
    return child;
  }

  /** Start the shared helper and wait for its ready frame. */
  warm(): Promise<void> {
    let child: IoChild;
    try {
      child = this.ensure();
    } catch {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        resolve();
      };
      child.once("message", (raw: unknown) => {
        if ((raw as { ready?: unknown }).ready === true) finish();
      });
      try {
        child.send({ cmd: "ready" });
      } catch {
        finish();
      }
      setTimeout(finish, 500);
    });
  }

  request(payload: Record<string, unknown>, hooks?: {
    onMkdir?: (stage?: string) => Promise<void>;
    onStaged?: (stage?: string) => Promise<void>;
    onVerified?: (stage?: string) => Promise<void>;
    onPinned?: (stage?: string) => Promise<void>;
    onSyscall?: (stage?: string) => Promise<void>;
    onAck?: (stage?: string) => Promise<void>;
    onPartial?: (stage?: string) => Promise<void>;
    deadline?: number;
    signal?: IoSignal;
  }): Promise<IoResult> {
    const deadline = hooks?.deadline ?? Date.now() + IO_CHILD_BUDGET_MS;
    const budget = deadline - Date.now();
    // Check the caller budget before spawning so a spent deadline cannot leak a child (R26-01).
    if (!(budget > 0)) return Promise.reject(new StoreUnavailable());
    let child: IoChild;
    try {
      // install/unlink stay one-shot so settle cannot leak helpers (R26-01) and
      // one timeout cannot kill another live request (R25-04). Short writes keep
      // a shared helper so the stop lane is not charged a spawn per byte I/O.
      const mutating = payload["cmd"] === "install" || payload["cmd"] === "unlink" || payload["cmd"] === "open";
      if (mutating) {
        const root = typeof payload["dir"] === "string" ? payload["dir"] : undefined;
        child = this.spawnChild(root);
        this.oneShot.add(child);
      } else {
        child = this.ensure();
      }
    } catch {
      return Promise.reject(new StoreUnavailable());
    }
    const pending = this.ledger(child);
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<IoResult>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        const entry = pending.get(id);
        if (entry === undefined) return;
        // Keep the timer active during rename/fsync even after commitNoted (R25-04).
        this.detach(entry);
        forgetCommit(entry);
        pending.delete(id);
        this.drop(child, "SIGKILL");
        failEntry(new StoreUnavailable());
      }, budget);
      const settle = (result: IoResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const failEntry = (error: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };
      const entry: Pending = {
        resolve: settle,
        reject: failEntry,
        aborted: hooks?.signal?.aborted === true,
        deadline,
        commitNoted: false,
      };
      if (hooks?.onMkdir !== undefined) entry.onMkdir = hooks.onMkdir;
      if (hooks?.onStaged !== undefined) entry.onStaged = hooks.onStaged;
      if (hooks?.onVerified !== undefined) entry.onVerified = hooks.onVerified;
      if (hooks?.onPinned !== undefined) entry.onPinned = hooks.onPinned;
      if (hooks?.onSyscall !== undefined) entry.onSyscall = hooks.onSyscall;
      if (hooks?.onAck !== undefined) entry.onAck = hooks.onAck;
      if (hooks?.onPartial !== undefined) entry.onPartial = hooks.onPartial;
      if (hooks?.signal !== undefined) entry.signal = hooks.signal;
      const onAbort = (): void => {
        entry.aborted = true;
        if (!pending.has(id)) return;
        try {
          child.send({ cmd: "abort", id });
        } catch {
          // The helper is already gone. Settle as Aborted so the caller signal wins.
          pending.delete(id);
          this.detach(entry);
          forgetCommit(entry);
          if (this.oneShot.has(child)) this.drop(child, "SIGKILL");
          failEntry(new Aborted());
          return;
        }
        // Do not SIGKILL on abort: the helper replies, then the one-shot reap
        // runs. Killing here raced the Aborted path into StoreUnavailable.
      };
      entry.onAbort = onAbort;
      hooks?.signal?.addEventListener?.("abort", onAbort);
      pending.set(id, entry);
      const body: Record<string, unknown> = {
        ...payload,
        id,
        stallMs: offloopStallMs(),
        shortWrite: offloopShortWrite(),
      };
      if (payload["cmd"] === "unlink") {
        body["unlinkStallMs"] = offloopUnlinkStallMs();
        if (hooks?.deadline !== undefined) body["stopAt"] = hooks.deadline;
      }
      try {
        child.send(body);
      } catch {
        const waiting = pending.get(id);
        if (waiting === undefined) return;
        pending.delete(id);
        this.detach(waiting);
        forgetCommit(waiting);
        clearTimeout(timer);
        if (this.oneShot.has(child)) this.drop(child, "SIGKILL");
        waiting.reject(new StoreUnavailable());
      }
    });
  }

  private detach(entry: Pending): void {
    const onAbort = entry.onAbort;
    if (onAbort === undefined) return;
    entry.signal?.removeEventListener?.("abort", onAbort);
    entry.onAbort = undefined;
  }

  private refused(entry: Pending): boolean {
    return entry.aborted || entry.signal?.aborted === true || Date.now() >= entry.deadline;
  }

  private async advance(child: IoChild, pending: Map<number, Pending>, id: number, entry: Pending, message: { phase?: unknown; stage?: unknown }): Promise<void> {
    const phase = String(message.phase);
    // Yield so the child's send returns and its decision listener is installed
    // before this continue, commit, rename, or abort is delivered.
    await Promise.resolve();
    if (!pending.has(id)) return;
    const hook = phase === "mkdir" ? entry.onMkdir
      : phase === "staged" ? entry.onStaged
      : phase === "verified" ? entry.onVerified
      : phase === "pinned" ? entry.onPinned
      : phase === "syscall" ? entry.onSyscall
      : phase === "ack" ? entry.onAck
      : entry.onPartial;
    const allow = phase === "mkdir" ? "continue"
      : phase === "staged" ? "commit"
      : phase === "verified" ? "rename"
      : phase === "pinned" ? "pinned-go"
      : phase === "syscall" ? "syscall-go"
      : phase === "ack" ? "ack-go"
      : "continue";
    try {
      if (hook !== undefined) await hook(typeof message.stage === "string" ? message.stage : undefined);
      if (!pending.has(id)) return;
      if (this.refused(entry)) {
        child.send({ cmd: "abort", id });
        if (this.oneShot.has(child)) this.drop(child, "SIGKILL");
        return;
      }
      if (allow === "commit" || allow === "pinned-go" || allow === "syscall-go") noteCommit(entry);
      child.send({ cmd: allow, id });
    } catch {
      forgetCommit(entry);
      try {
        // Let the helper process the abort and remove only the private objects
        // it created. The request deadline still SIGKILLs a helper that hangs
        // here, so a slow hook cannot pin the queue (R30-01, R30-04).
        child.send({ cmd: "abort", id });
      } catch {
        // The helper is already gone. The exit handler rejects the waiter.
        if (this.oneShot.has(child)) this.drop(child, "SIGKILL");
      }
    }
  }

  /** Kill this root's one-shot helpers and register their exit waits. */
  abortRoot(root: string): void {
    for (const child of [...this.ledgers.keys()]) {
      if (!this.oneShot.has(child)) continue;
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const roots = this.childRoots.get(child);
      if (roots === undefined || !roots.includes(root)) continue;
      this.drop(child, "SIGKILL");
    }
  }

  /** Resolves once every tracked helper for `root` (or all roots) has exited. */
  stopped(root?: string): Promise<void> {
    if (typeof root === "string" && root.length > 0) {
      const set = this.rootReaps.get(root);
      if (set === undefined || set.size === 0) return Promise.resolve();
      return Promise.all([...set]).then(() => undefined, () => undefined);
    }
    if (this.reaps.size === 0) return Promise.resolve();
    return Promise.all([...this.reaps.values()]).then(() => undefined, () => undefined);
  }

  private trackReap(child: IoChild, wait: Promise<void>): void {
    this.reaps.set(child, wait);
    const roots = this.childRoots.get(child);
    if (roots === undefined) return;
    const sets: Array<[string, Set<Promise<void>>]> = [];
    for (const root of roots) {
      const set = this.rootReaps.get(root) ?? new Set<Promise<void>>();
      set.add(wait);
      this.rootReaps.set(root, set);
      sets.push([root, set]);
    }
    void wait.finally(() => {
      for (const [root, set] of sets) {
        set.delete(wait);
        if (set.size === 0) this.rootReaps.delete(root);
      }
    });
  }

  private finishReap(child: IoChild): void {
    this.reaps.delete(child);
  }

  private reapOneShot(child: IoChild): Promise<void> {
    this.drop(child, "SIGTERM");
    return this.reaps.get(child) ?? Promise.resolve();
  }

  private drop(child: IoChild, signal = "SIGTERM"): void {
    if (this.child === child) this.child = null;
    const wait = new Promise<void>((resolve) => {
      let done = false;
      let polling = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (typeof child.pid === "number" && !this.exits.has(child.pid)) this.exits.set(child.pid, Date.now());
        this.ledgers.delete(child);
        this.finishReap(child);
        resolve();
      };
      const poll = (): void => {
        if (done) return;
        if (pidGone(child.pid) || child.exitCode !== null || child.signalCode !== null) finish();
        else setTimeout(poll, 10);
      };
      child.once("exit", finish);
      // A signal error is not proof of exit: the child may still be running.
      // Only the kernel reporting the pid gone (or a real exit event) ends the
      // wait, so the blob lock is never released over a live helper (R27-02).
      child.once("error", () => {
        if (pidGone(child.pid)) finish();
        else if (!polling) {
          polling = true;
          setTimeout(poll, 10);
        }
      });
    });
    this.trackReap(child, wait);
    try {
      if (typeof child.disconnect === "function") child.disconnect();
    } catch {
      // IPC already closed.
    }
    try {
      child.kill(signal);
    } catch {
      // The helper is already gone.
      this.ledgers.delete(child);
      this.finishReap(child);
    }
  }
}

const host = new AnchoredIoHost();

let warmPromise: Promise<void> | undefined;

/** Start the shared write/rename helper and wait for it once per process. */
export function warmAnchoredIoAsync(): Promise<void> {
  if (warmPromise === undefined) warmPromise = host.warm();
  return warmPromise;
}

/** Kill this root's live one-shot helpers before waiting for their exit. */
export function anchoredAbortChildren(root: string): void {
  host.abortRoot(root);
}

/** Resolves when timed-out helpers for `root` (or all roots) have exited. */
export function anchoredChildStopped(root?: string): Promise<void> {
  return host.stopped(root);
}

/** Active one-shot/shared helper counts. Settled children must not linger (R26-01). */
export function anchoredIoStats(): { children: number; ledgers: number } {
  return host.stats();
}

/** Live helper pids plus the data-root keys they are registered under (tests). */
export function anchoredIoChildren(): AnchoredIoChild[] {
  return host.children();
}

/** Wall-clock time the child emitted its real exit event, if it has exited. */
export function anchoredChildExitAt(pid: number): number | undefined {
  return host.exitAt(pid);
}

/**
 * Link `leaf` from the directory inode (dev, ino) into a private 0700
 * directory on the same volume. The host opens that private path with ordinary
 * async node:fs and unlinks it in `finally`; no host cwd changes. The reply
 * carries the verified file identity, never a host path.
 */
export function anchoredExpose(
  dir: string,
  dev: number,
  ino: number,
  leaf: string,
  privateDir: string,
  deadline?: number,
): Promise<IoResult> {
  return host.request(
    { cmd: "expose", dir, dev, ino, leaf, privateDir },
    deadline === undefined ? {} : { deadline },
  );
}

/**
 * Stat a leaf inside the verified directory inode without reading its bytes.
 * The shared helper keeps the probe off the event loop while preserving the
 * `(dev, ino)` identity used by generation checks (R29-01).
 */
export async function anchoredStat(
  dir: string,
  dev: number,
  ino: number,
  leaf: string,
  deadline?: number,
): Promise<{ dev: number; ino: number; nlink: number } | null> {
  const faults = offloopStatFaults();
  const result = await host.request(
    {
      cmd: "stat", dir, dev, ino, leaf,
      statFailFstat: faults.fstat,
      statFailLstat: faults.lstat,
    },
    deadline === undefined ? {} : { deadline },
  );
  if (result.ok === true) {
    return {
      dev: typeof result.dev === "number" ? result.dev : 0,
      ino: typeof result.ino === "number" ? result.ino : 0,
      nlink: typeof result.nlink === "number" ? result.nlink : 1,
    };
  }
  if (result.missing === true) return null;
  if (result.corrupt === true) throw new ArtifactCorrupt();
  const failure = new StoreUnavailable();
  if (typeof result.ioCode === "string") {
    const raw = new Error(result.ioCode) as Error & { code?: string };
    raw.code = result.ioCode;
    const cause = scrubIoCause(raw);
    if (cause !== undefined) (failure as { cause?: unknown }).cause = cause;
  }
  throw failure;
}

/**
 * Unlink `leaf` inside the directory inode (dev, ino). A swapped directory is
 * refused. A leaf that is already gone, or that is no longer the captured
 * generation, is reported as success and left untouched.
 */
export function anchoredUnlink(
  dir: string,
  dev: number,
  ino: number,
  leaf: string,
  fileDev: number,
  fileIno: number,
  deadline?: number,
): Promise<boolean> {
  return host.request(
    { cmd: "unlink", dir, dev, ino, leaf, fileDev, fileIno },
    deadline === undefined ? {} : { deadline },
  ).then((result) => result.ok);
}

/**
 * Rename `from` to `to` inside the directory inode (dev, ino), only when `from`
 * is still the regular file (fileDev, fileIno). A swap or a symlink dest is
 * refused and nothing is renamed.
 */
export function anchoredRename(
  dir: string,
  dev: number,
  ino: number,
  from: string,
  to: string,
  fileDev: number,
  fileIno: number,
): Promise<boolean> {
  return host.request({ cmd: "rename", dir, dev, ino, from, to, fileDev, fileIno }).then((result) => result.ok);
}

/**
 * Create `leaf` inside the directory inode (dev, ino) and write `bytes` there.
 * The open happens only after chdir re-checks that inode. A swapped parent is
 * refused before the file is created (R22-01).
 */
export function anchoredWrite(
  dir: string,
  dev: number,
  ino: number,
  leaf: string,
  bytes: Uint8Array,
  deadline?: number,
): Promise<boolean> {
  return host.request(
    { cmd: "write", dir, dev, ino, leaf, bytes },
    deadline === undefined ? {} : { deadline },
  ).then((result) => result.ok);
}

/**
 * Write `bytes` into a new exclusive file in the directory inode (dev, ino)
 * and rename that file onto `finalLeaf`. The bytes are the ones the caller
 * already hashed. A swapped directory is refused before the file is created,
 * and a refusal does not unlink a leaf in the directory that replaced it
 * (R21-04, R22-01).
 */
export function anchoredInstall(
  dir: string,
  dev: number,
  ino: number,
  stageLeaf: string,
  finalLeaf: string,
  bytes: Uint8Array,
  options?: {
    readonly stageDir?: string;
    readonly pubDir?: string;
    readonly deadline?: number;
    readonly signal?: IoSignal;
    readonly onMkdir?: (stage?: string) => void | Promise<void>;
    readonly onStaged?: (stage?: string) => void | Promise<void>;
    readonly onVerified?: (stage?: string) => void | Promise<void>;
    readonly onPinned?: (stage?: string) => void | Promise<void>;
    readonly onSyscall?: (stage?: string) => void | Promise<void>;
    readonly onAck?: (stage?: string) => void | Promise<void>;
    readonly onPartial?: (stage?: string) => void | Promise<void>;
    /** A bare republish rotates to a new inode; an intact reuse keeps the old one. */
    readonly replaceExisting?: boolean;
    /** The verified blob root that owns the private `.pub-*` directory. */
    readonly rootDev?: number;
    readonly rootIno?: number;
  },
): Promise<boolean> {
  const stage = options?.stageDir ?? `.stg-${stageLeaf.replace(/[^A-Za-z0-9]/g, "").slice(-8)}`;
  const hooks: {
    onMkdir?: (stage?: string) => Promise<void>;
    onStaged?: (stage?: string) => Promise<void>;
    onVerified?: (stage?: string) => Promise<void>;
    onPinned?: (stage?: string) => Promise<void>;
    onSyscall?: (stage?: string) => Promise<void>;
    onAck?: (stage?: string) => Promise<void>;
    onPartial?: (stage?: string) => Promise<void>;
    deadline?: number;
    signal?: IoSignal;
  } = {};
  if (options?.onMkdir !== undefined) {
    const mkdirHook = options.onMkdir;
    hooks.onMkdir = (stage?: string) => Promise.resolve(mkdirHook(stage));
  }
  if (options?.onStaged !== undefined) {
    const stagedHook = options.onStaged;
    hooks.onStaged = (stage?: string) => Promise.resolve(stagedHook(stage));
  }
  if (options?.onVerified !== undefined) {
    const verifiedHook = options.onVerified;
    hooks.onVerified = (stage?: string) => Promise.resolve(verifiedHook(stage));
  }
  if (options?.onPinned !== undefined) {
    const pinnedHook = options.onPinned;
    hooks.onPinned = (stage?: string) => Promise.resolve(pinnedHook(stage));
  }
  if (options?.onSyscall !== undefined) {
    const syscallHook = options.onSyscall;
    hooks.onSyscall = (stage?: string) => Promise.resolve(syscallHook(stage));
  }
  if (options?.onAck !== undefined) {
    const ackHook = options.onAck;
    hooks.onAck = (stage?: string) => Promise.resolve(ackHook(stage));
  }
  if (options?.onPartial !== undefined) {
    const partialHook = options.onPartial;
    hooks.onPartial = (stage?: string) => Promise.resolve(partialHook(stage));
  }
  if (options?.deadline !== undefined) hooks.deadline = options.deadline;
  if (options?.signal !== undefined) hooks.signal = options.signal;
  const pubDir = options?.pubDir ?? `${dirname(dir)}/.pub-${Math.random().toString(16).slice(2, 10)}`;
  // Production callers pass the verified blob-root inode. Direct callers that
  // do not have one name the root once here; the child still verifies it
  // before any mutation (R30-01).
  let rootDev = options?.rootDev;
  let rootIno = options?.rootIno;
  if (rootDev === undefined || rootIno === undefined) {
    try {
      const info = lstatSync(dirname(pubDir));
      rootDev = info.dev;
      rootIno = info.ino;
    } catch {
      rootDev = undefined;
      rootIno = undefined;
    }
  }
  return host.request({
    cmd: "install",
    dir,
    dev,
    ino,
    leaf: stageLeaf,
    final: finalLeaf,
    stage,
    rootDir: dirname(pubDir),
    pubName: basename(pubDir),
    shardBase: basename(dir),
    pubDir,
    bytes,
    pauseMkdir: options?.onMkdir !== undefined,
    pauseRename: options?.onVerified !== undefined,
    pausePinned: options?.onPinned !== undefined,
    pauseSyscall: options?.onSyscall !== undefined,
    pauseAck: options?.onAck !== undefined,
    pausePartial: options?.onPartial !== undefined,
    replaceExisting: options?.replaceExisting === true,
    rootDev,
    rootIno,
  }, hooks).then((result) => result.ok);
}
