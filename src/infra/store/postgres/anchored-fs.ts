// Anchored read and recursive sweep. node:fs has no openat/unlinkat, so the
// verified read and every recursive deletion run in a child that pins itself
// into a caller-verified directory inode. Every mutating syscall names one
// relative segment in that pinned cwd: a path swap after verification can
// change a name, never the directory the syscall lands in (R30-01, R30-02).
import { spawn } from "node:child_process";
import { Aborted, ArtifactCorrupt, scrubIoCause, StoreUnavailable } from "../errors.js";
import { offloopReadFaults, offloopReadStallMs, offloopSweepStallMs, offloopStallMs } from "./offloop-stall.js";

export interface ReadOutcome {
  readonly bytes: Uint8Array;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
}

interface RawResult {
  readonly ok?: unknown;
  readonly bytes?: unknown;
  readonly missing?: unknown;
  readonly corrupt?: unknown;
  readonly dev?: unknown;
  readonly ino?: unknown;
  readonly size?: unknown;
  readonly ioCode?: unknown;
  readonly phase?: unknown;
}

interface IoChild {
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  readonly pid?: number | undefined;
  kill(signal?: string): boolean;
  send(message: unknown): boolean;
  on(event: string, listener: (...args: unknown[]) => void): this;
  once(event: string, listener: (...args: unknown[]) => void): this;
  unref(): void;
}

/**
 * The read/sweep helper inherits only what this allowlist names. Fault switches
 * are delivered in the message, never through the environment, so a stale
 * `C2_OFFLOOP_READ_*` variable in a production host cannot change a read
 * (R30-05).
 */
function childEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  // eslint-disable-next-line no-restricted-properties
  if (process.env["NODE_ENV"] === "test") env["NODE_ENV"] = "test";
  return env;
}

const READ_CHILD_SOURCE = String.raw`
const fs = require("node:fs");
const DIR = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const READ = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
function oneSegment(name) {
  return typeof name === "string" && name.length > 0 && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\u0000");
}
function missing(error) {
  return error !== null && typeof error === "object" && (error.code === "ENOENT" || error.code === "ENOTDIR");
}
function stall(ms) {
  if (typeof ms !== "number" || !(ms > 0)) return;
  const end = Date.now() + Math.min(ms, 10000);
  while (Date.now() < end) {}
}
// Chdir is a name lookup, so it is only a probe. The syscalls that follow run
// on a one-segment name in this pinned cwd after lstat(".") confirms the inode.
function enter(path, dev, ino) {
  try { process["chdir"](path); } catch (error) { return false; }
  let here;
  try { here = fs.lstatSync("."); } catch (error) { return false; }
  return here.isDirectory() && !here.isSymbolicLink() && here.dev === dev && here.ino === ino;
}
function openNamedDir(name) {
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
function writeAll(fd, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const wrote = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
    if (!Number.isInteger(wrote) || wrote <= 0) return false;
    offset += wrote;
  }
  return offset === bytes.length;
}
function readAll(fd, size) {
  const out = Buffer.alloc(size);
  let offset = 0;
  while (offset < out.length) {
    const count = fs.readSync(fd, out, offset, out.length - offset, offset);
    if (!Number.isInteger(count) || count <= 0) return undefined;
    offset += count;
  }
  return offset === size ? out : undefined;
}
function cleanupRead(msg, rdDev, rdIno, rdLeaf) {
  // Only objects this call created and still holds are removed. A name that no
  // longer matches is left for the 24h sweep.
  try {
    if (!enter(msg.rootDir, msg.rootDev, msg.rootIno)) return;
    let named;
    try { named = fs.lstatSync(msg.rdName); } catch (error) { return; }
    if (named.isSymbolicLink() || !named.isDirectory() || named.dev !== rdDev || named.ino !== rdIno) return;
    const inside = msg.rootDir + "/" + msg.rdName;
    if (!enter(inside, rdDev, rdIno)) return;
    try {
      const leaf = fs.lstatSync(msg.leaf);
      if (!leaf.isSymbolicLink() && leaf.isFile() && leaf.dev === rdLeaf.dev && leaf.ino === rdLeaf.ino) {
        fs.unlinkSync(msg.leaf);
      }
    } catch (error) {}
    if (!enter(msg.rootDir, msg.rootDev, msg.rootIno)) return;
    let again;
    try { again = fs.lstatSync(msg.rdName); } catch (error) { return; }
    if (again.isSymbolicLink() || !again.isDirectory() || again.dev !== rdDev || again.ino !== rdIno) return;
    if (!enter(inside, rdDev, rdIno)) return;
    if (fs.readdirSync(".").length === 0) {
      if (!enter(msg.rootDir, msg.rootDev, msg.rootIno)) return;
      const finalName = fs.lstatSync(msg.rdName);
      if (!finalName.isSymbolicLink() && finalName.isDirectory() && finalName.dev === rdDev && finalName.ino === rdIno) {
        fs.rmdirSync(msg.rdName);
      }
    }
  } catch (error) {}
}
async function readLeaf(msg) {
  if (!oneSegment(msg.leaf) || !oneSegment(msg.rdName)) return { ok: false };
  if (!enter(msg.dir, msg.dev, msg.ino)) return { ok: false };
  stall(msg.stallMs);
  let leaf;
  try { leaf = fs.lstatSync(msg.leaf); } catch (error) { return { ok: false, missing: missing(error) }; }
  if (leaf.isSymbolicLink() || !leaf.isFile()) return { ok: false, corrupt: true };
  let src = -1;
  let bytes;
  try {
    src = fs.openSync(msg.leaf, READ);
    const held = fs.fstatSync(src);
    if (!held.isFile() || held.isSymbolicLink() || held.dev !== leaf.dev || held.ino !== leaf.ino) return { ok: false, corrupt: true };
    if (!(held.size >= 0 && held.size <= msg.maxBytes)) return { ok: false, tooLarge: true };
    bytes = readAll(src, held.size);
    if (bytes === undefined) return { ok: false };
  } catch (error) {
    if (missing(error)) return { ok: false, missing: true };
    if (error !== null && typeof error === "object" && error.code === "ELOOP") return { ok: false, corrupt: true };
    return { ok: false };
  } finally {
    if (src >= 0) { try { fs.closeSync(src); } catch (error) {} }
  }
  // The private read directory is created only in the verified blob root. A
  // collision is refused and its entry is never removed by this call.
  if (!enter(msg.rootDir, msg.rootDev, msg.rootIno)) return { ok: false };
  try {
    fs.mkdirSync(msg.rdName, 0o700);
  } catch (error) {
    return { ok: false };
  }
  let rdFd = -1;
  let rdInfo;
  try {
    rdFd = fs.openSync(msg.rdName, DIR);
    rdInfo = fs.fstatSync(rdFd);
    const named = fs.lstatSync(msg.rdName);
    if (!rdInfo.isDirectory() || rdInfo.isSymbolicLink() || named.isSymbolicLink() || !named.isDirectory()) return { ok: false };
    if (named.dev !== rdInfo.dev || named.ino !== rdInfo.ino) return { ok: false };
    fs.fchmodSync(rdFd, 0o700);
  } catch (error) {
    if (rdFd >= 0) { try { fs.closeSync(rdFd); } catch (closeError) {} }
    return { ok: false };
  }
  const rdDev = rdInfo.dev;
  const rdIno = rdInfo.ino;
  const rdPath = msg.rootDir + "/" + msg.rdName;
  let rdLeaf;
  try {
    if (!enter(rdPath, rdDev, rdIno)) return { ok: false };
    let shortWritten = false;
    const writeFd = fs.openSync(msg.leaf, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o400);
    try {
      if (!writeAll(writeFd, bytes)) shortWritten = true;
      if (!shortWritten) {
        fs.fchmodSync(writeFd, 0o400);
        fs.fsyncSync(writeFd);
      }
      rdLeaf = fs.fstatSync(writeFd);
    } finally {
      try { fs.closeSync(writeFd); } catch (error) {}
    }
    if (shortWritten || rdLeaf === undefined || !rdLeaf.isFile() || rdLeaf.size !== bytes.length) {
      if (rdLeaf !== undefined) cleanupRead(msg, rdDev, rdIno, rdLeaf);
      return { ok: false };
    }
    if (msg.pauseRead === true) {
      process.send({ id: msg.id, phase: "read-open" });
      await new Promise((resolve) => { decisions.set(msg.id, resolve); });
      decisions.delete(msg.id);
      // Re-resolve the directory name: a hook may have replaced .rd-*.
      if (!enter(msg.rootDir, msg.rootDev, msg.rootIno)) {
        cleanupRead(msg, rdDev, rdIno, rdLeaf);
        return { ok: false, corrupt: true };
      }
      let again;
      try { again = fs.lstatSync(msg.rdName); } catch (error) { again = undefined; }
      if (again === undefined || again.isSymbolicLink() || !again.isDirectory() || again.dev !== rdDev || again.ino !== rdIno) {
        cleanupRead(msg, rdDev, rdIno, rdLeaf);
        return { ok: false, corrupt: true };
      }
      if (!enter(rdPath, rdDev, rdIno)) {
        cleanupRead(msg, rdDev, rdIno, rdLeaf);
        return { ok: false, corrupt: true };
      }
    }
    if (msg.failOpen) {
      cleanupRead(msg, rdDev, rdIno, rdLeaf);
      return { ok: false, missing: msg.failOpen === "ENOENT" || msg.failOpen === "ENOTDIR", ioCode: msg.failOpen };
    }
    let fd = -1;
    try {
      fd = fs.openSync(msg.leaf, READ);
      const info = fs.fstatSync(fd);
      if (!info.isFile() || info.isSymbolicLink() || info.dev !== rdLeaf.dev || info.ino !== rdLeaf.ino) {
        return { ok: false, corrupt: true };
      }
      if (msg.asDir === true) return { ok: false, corrupt: true };
      if (msg.fstatFail === true) return { ok: false, ioCode: "EIO" };
      if (msg.lstatFail === true) return { ok: false, ioCode: "injected" };
      if (msg.failRead) return { ok: false, ioCode: msg.failRead };
      if (msg.short === true) return { ok: false };
      if (!(info.size >= 0 && info.size <= msg.maxBytes)) return { ok: false, tooLarge: true };
      const out = readAll(fd, info.size);
      if (out === undefined) return { ok: false };
      stall(msg.readStallMs);
      return { ok: true, bytes: out, dev: info.dev, ino: info.ino, size: info.size };
    } catch (error) {
      if (missing(error)) return { ok: false, missing: true };
      if (error !== null && typeof error === "object" && error.code === "ELOOP") return { ok: false, corrupt: true };
      return { ok: false };
    } finally {
      if (fd >= 0) { try { fs.closeSync(fd); } catch (error) {} }
      cleanupRead(msg, rdDev, rdIno, rdLeaf);
    }
  } finally {
    if (rdFd >= 0) { try { fs.closeSync(rdFd); } catch (error) {} }
  }
}
// The sweep checks the age of the directory on the very descriptor it then
// descends. Every child directory is reopened with O_NOFOLLOW and matched to
// its named entry before a one-segment unlink/rmdir runs in its pinned cwd.
function removeChildren(path, dev, ino) {
  if (!enter(path, dev, ino)) return false;
  let names;
  try { names = fs.readdirSync("."); } catch (error) { return false; }
  for (const name of names) {
    let info;
    try { info = fs.lstatSync(name); } catch (error) { return false; }
    if (info.isSymbolicLink()) return false;
    if (info.isDirectory()) {
      let fd = -1;
      let opened;
      try {
        fd = fs.openSync(name, DIR);
        opened = fs.fstatSync(fd);
      } catch (error) {
        return false;
      } finally {
        if (fd >= 0) { try { fs.closeSync(fd); } catch (error) {} }
      }
      const named = fs.lstatSync(name);
      if (named.isSymbolicLink() || !named.isDirectory() || named.dev !== opened.dev || named.ino !== opened.ino) return false;
      if (!removeChildren(path + "/" + name, opened.dev, opened.ino)) return false;
      if (!enter(path, dev, ino)) return false;
      const after = fs.lstatSync(name);
      if (after.isSymbolicLink() || !after.isDirectory() || after.dev !== opened.dev || after.ino !== opened.ino) return false;
      fs.rmdirSync(name);
    } else {
      fs.unlinkSync(name);
    }
  }
  return true;
}
function sweepTree(msg) {
  if (!oneSegment(msg.rel)) return { ok: false };
  if (!enter(msg.rootDir, msg.rootDev, msg.rootIno)) return { ok: false };
  let named;
  try { named = fs.lstatSync(msg.rel); } catch (error) { return { ok: missing(error) }; }
  if (named.isSymbolicLink() || !named.isDirectory()) return { ok: false };
  let fd = -1;
  let opened;
  try {
    fd = fs.openSync(msg.rel, DIR);
    opened = fs.fstatSync(fd);
    if (!opened.isDirectory() || opened.isSymbolicLink()) return { ok: false };
    const current = fs.lstatSync(msg.rel);
    if (current.isSymbolicLink() || !current.isDirectory()) return { ok: false };
    if (current.dev !== opened.dev || current.ino !== opened.ino) return { ok: false };
    if (typeof msg.cutoff === "number" && typeof opened.mtimeMs === "number" && opened.mtimeMs >= msg.cutoff) return { ok: false };
  } catch (error) {
    return { ok: false };
  } finally {
    if (fd >= 0) { try { fs.closeSync(fd); } catch (error) {} }
  }
  stall(msg.sweepStallMs);
  if (!removeChildren(msg.rootDir + "/" + msg.rel, opened.dev, opened.ino)) return { ok: false };
  if (!enter(msg.rootDir, msg.rootDev, msg.rootIno)) return { ok: false };
  const after = fs.lstatSync(msg.rel);
  if (after.isSymbolicLink() || !after.isDirectory() || after.dev !== opened.dev || after.ino !== opened.ino) return { ok: false };
  fs.rmdirSync(msg.rel);
  try {
    const rootFd = fs.openSync(".", DIR);
    try { fs.fsyncSync(rootFd); } finally { fs.closeSync(rootFd); }
  } catch (error) {}
  return { ok: true };
}
const decisions = new Map();
process.on("message", (msg) => {
  if (msg.cmd === "read-go") {
    const decide = decisions.get(msg.id);
    if (decide) decide(msg.cmd);
    return;
  }
  void (async () => {
    let result = { ok: false };
    try {
      if (msg.cmd === "read") result = await readLeaf(msg);
      else if (msg.cmd === "sweep") result = sweepTree(msg);
    } catch (error) { result = { ok: false }; }
    process.send({ id: msg.id, ...result });
  })();
});
process.on("disconnect", () => process.exit(0));
`;

class AnchoredFsHost {
  private nextId = 1;

  private spawn(): IoChild {
    const ioOptions: { stdio: Array<"ignore" | "pipe" | "inherit" | "ipc">; serialization: "advanced"; env: Record<string, string> } = {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      serialization: "advanced",
      env: childEnvironment(),
    };
    const child = spawn(process.execPath, ["-e", READ_CHILD_SOURCE], ioOptions) as unknown as IoChild;
    child.unref();
    return child;
  }

  request(
    payload: Record<string, unknown>,
    deadline: number,
    onBeforeOpen?: () => void | Promise<void>,
    signal?: { readonly aborted: boolean; addEventListener?(type: "abort", listener: () => void): void; removeEventListener?(type: "abort", listener: () => void): void },
  ): Promise<RawResult> {
    const budget = deadline - Date.now();
    if (!(budget > 0)) return Promise.reject(new StoreUnavailable());
    let child: IoChild;
    try {
      child = this.spawn();
    } catch {
      return Promise.reject(new StoreUnavailable());
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<RawResult>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let exiting = false;
      let delivering = false;
      const onAbort = (): void => reap(true, new Aborted());
      const finish = (failed: boolean, value: unknown): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
        if (failed) reject(value);
        else resolve(value as RawResult);
      };
      // A killed helper resolves only after the kernel confirms the process is
      // gone. The old fixed fallback could release a queue slot while the child
      // still held a directory fd (R30-04).
      const reap = (failed: boolean, value: unknown): void => {
        if (exiting) return;
        exiting = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
        const settleOnExit = (): void => finish(failed, value);
        if (child.exitCode !== null || child.signalCode !== null) {
          settleOnExit();
          return;
        }
        child.once("exit", settleOnExit);
        const poll = (): void => {
          if (settled) return;
          if (typeof child.pid !== "number" || child.exitCode !== null || child.signalCode !== null) {
            settleOnExit();
            return;
          }
          const kill = (process as unknown as { kill?: (pid: number, signal: number) => void }).kill;
          if (kill !== undefined) {
            try {
              kill(child.pid, 0);
            } catch (error) {
              if ((error as { code?: string }).code === "ESRCH") {
                settleOnExit();
                return;
              }
            }
          }
          setTimeout(poll, 20);
        };
        poll();
      };
      timer = setTimeout(() => reap(true, new StoreUnavailable()), budget);
      if (signal?.aborted === true) {
        reap(true, new Aborted());
        return;
      }
      signal?.addEventListener?.("abort", onAbort);
      child.on("message", (raw: unknown) => {
        const message = raw as RawResult & { id?: unknown };
        if (message.id !== id) return;
        if (message.phase === "read-open") {
          void Promise.resolve(onBeforeOpen?.()).then(() => {
            if (!settled) {
              try { child.send({ cmd: "read-go", id }); } catch { reap(true, new StoreUnavailable()); }
            }
          }, () => {
            reap(true, new StoreUnavailable());
          });
          return;
        }
        if (settled) return;
        // Resolve only after the helper's fds are gone, so a caller that counts
        // descriptors after the read sees the baseline. Attach the exit waiter
        // before signalling: an exit that lands between kill and once must not
        // be mistaken for an unexpected child death. SIGKILL after a grace
        // period; never resolve on a timer alone.
        delivering = true;
        let resolved = false;
        const done = (): void => {
          if (resolved) return;
          resolved = true;
          finish(false, message);
        };
        child.once("exit", done);
        if (child.exitCode !== null || child.signalCode !== null) {
          done();
          return;
        }
        try {
          child.kill("SIGTERM");
        } catch {
          // Already gone.
        }
        const escalate = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* already gone */ }
        }, 500);
        child.once("exit", () => clearTimeout(escalate));
      });
      child.on("error", () => reap(true, new StoreUnavailable()));
      child.on("exit", () => {
        // A reap path owns its own error (Aborted or StoreUnavailable), and a
        // delivered reply owns the successful settle while it waits for exit.
        if (!settled && !exiting && !delivering) finish(true, new StoreUnavailable());
      });
      try {
        child.send({ ...payload, id });
      } catch {
        reap(true, new StoreUnavailable());
      }
    });
  }
}

const host = new AnchoredFsHost();

/** The exact environment the read/sweep helper inherits (R30-05). */
export function anchoredFsChildEnvironment(): readonly string[] {
  return Object.keys(childEnvironment());
}

/**
 * Read a leaf bound to the verified shard inode. The helper creates a private
 * `.rd-*` in the verified blob root, writes the verified bytes into it, reopens
 * it with O_NOFOLLOW, and removes only objects this call created. A missing leaf
 * answers null; a swapped parent or non-regular leaf throws ArtifactCorrupt.
 */
export async function anchoredRead(
  rootDir: string,
  rootDev: number,
  rootIno: number,
  dir: string,
  dev: number,
  ino: number,
  leaf: string,
  rdName: string,
  maxBytes: number,
  deadline: number,
  onBeforeOpen?: () => void | Promise<void>,
  signal?: { readonly aborted: boolean; addEventListener?(type: "abort", listener: () => void): void; removeEventListener?(type: "abort", listener: () => void): void },
): Promise<ReadOutcome | null> {
  const faults = offloopReadFaults();
  const result = await host.request({
    cmd: "read",
    rootDir,
    rootDev,
    rootIno,
    dir,
    dev,
    ino,
    leaf,
    rdName,
    shardBase: dir.split("/").pop(),
    maxBytes,
    stallMs: offloopStallMs(),
    readStallMs: offloopReadStallMs(),
    pauseRead: onBeforeOpen !== undefined,
    ...faultFields(faults),
  }, deadline, onBeforeOpen, signal);
  if (result.ok !== true) {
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
  if (!(result.bytes instanceof Uint8Array) || typeof result.dev !== "number" || typeof result.ino !== "number" || typeof result.size !== "number") {
    throw new StoreUnavailable();
  }
  return { bytes: new Uint8Array(result.bytes), dev: result.dev, ino: result.ino, size: result.size };
}

function faultFields(faults: { asDir: boolean; failOpen?: string | undefined; failRead?: string | undefined; fstatFail: boolean; lstatFail: boolean; short: boolean }): Record<string, unknown> {
  return {
    asDir: faults.asDir,
    failOpen: faults.failOpen,
    failRead: faults.failRead,
    fstatFail: faults.fstatFail,
    lstatFail: faults.lstatFail,
    short: faults.short,
  };
}

/** Recursively remove one staged directory under the verified blob root, off the host loop. */
export async function anchoredRemoveTree(
  rootDir: string,
  rootDev: number,
  rootIno: number,
  rel: string,
  cutoff: number,
  deadline: number,
  signal?: { readonly aborted: boolean; addEventListener?(type: "abort", listener: () => void): void; removeEventListener?(type: "abort", listener: () => void): void },
): Promise<boolean> {
  const result = await host.request({
    cmd: "sweep",
    rootDir,
    rootDev,
    rootIno,
    rel,
    cutoff,
    sweepStallMs: offloopSweepStallMs(),
  }, deadline, undefined, signal);
  return result.ok === true;
}
