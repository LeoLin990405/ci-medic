// Exclusive lock held by this process until the parent pipe reaches EOF.
// The parent closes that pipe on the way out. SIGKILL closes it immediately,
// so a dead runner cannot keep the next runner waiting on a live flock.
// The lock file is published only after its body is written and fsynced.
// Release unlinks that inode, never a file a later holder has put at the path.
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { processBirth, sameProcess } from "./proc-identity.mjs";

const lockPath = process.argv[2] ?? "";
const readyPath = process.argv[3] ?? "";
if (!lockPath || !readyPath) process.exit(1);

let heldFd = -1;

function readMeta(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const pid = Number(parsed?.pid);
    if (!(pid > 1)) return null;
    return {
      pid,
      proc_start: typeof parsed.proc_start === "string" ? parsed.proc_start : "",
    };
  } catch {
    return null;
  }
}

function holderLive() {
  const meta = readMeta(lockPath);
  if (!meta) return false;
  return sameProcess(meta.pid, meta.proc_start);
}

function releaseName(path) {
  try { unlinkSync(path); } catch { /* already gone */ }
}

function publish(fd, stage) {
  writeSync(fd, `${JSON.stringify({
    pid: process.pid,
    proc_start: processBirth(process.pid),
    token: randomBytes(8).toString("hex"),
  })}\n`);
  fsyncSync(fd);
  try {
    linkSync(stage, lockPath);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    if (!takeStale(stage)) return false;
  }
  heldFd = fd;
  return true;
}

function yieldPoint(name) {
  if (process.env.GATE_LOCK_YIELD !== name) return;
  try { writeFileSync(`${lockPath}.yield`, name); } catch { return; }
  const cont = `${lockPath}.continue`;
  const until = Date.now() + 5_000;
  while (!existsSync(cont) && Date.now() < until) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

/**
 * A private file holding the complete recovery identity. It is fsynced before
 * it is linked, so `.recover` is never visible empty.
 */
function stageRecover(recover) {
  const tmp = `${recover}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    writeSync(fd, `${JSON.stringify({
      pid: process.pid,
      proc_start: processBirth(process.pid),
      token: randomBytes(8).toString("hex"),
    })}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const dirFd = openSync(dirname(recover), constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  return tmp;
}

/** Publish the complete record with `link`, which is atomic and never clobbers. */
function tryPublishRecover(recover) {
  let tmp = "";
  try {
    tmp = stageRecover(recover);
    linkSync(tmp, recover);
    return true;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    return false;
  } finally {
    if (tmp) {
      try { unlinkSync(tmp); } catch { /* linked or best-effort temp */ }
    }
  }
}

function openRecoverFd(recover) {
  try {
    const fd = openSync(recover, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    return st.isFile() ? { fd, dev: st.dev, ino: st.ino } : null;
  } catch {
    return null;
  }
}

/** Release only the inode this helper published, never a later holder's file. */
function releaseRecover(recover, held) {
  if (held && held.fd >= 0) {
    try {
      const mine = fstatSync(held.fd);
      const cur = lstatSync(recover);
      if (!cur.isSymbolicLink() && cur.isFile() && cur.dev === mine.dev && cur.ino === mine.ino) unlinkSync(recover);
    } catch { /* the path already belongs to someone else */ }
    try { closeSync(held.fd); } catch { /* already closed */ }
  }
}

function claimRecover(recover) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (tryPublishRecover(recover)) {
      const held = openRecoverFd(recover);
      if (!held) return null;
      yieldPoint("after-recover");
      // Another recoverer may have replaced the name while this one paused.
      // It must not proceed on a record it no longer owns.
      try {
        const cur = lstatSync(recover);
        if (cur.isSymbolicLink() || !cur.isFile() || cur.dev !== held.dev || cur.ino !== held.ino) {
          try { closeSync(held.fd); } catch { /* already closed */ }
          return null;
        }
      } catch {
        try { closeSync(held.fd); } catch { /* already closed */ }
        return null;
      }
      return held;
    }
    const meta = readMeta(recover);
    if (meta && sameProcess(meta.pid, meta.proc_start)) return null;
    let before;
    try { before = lstatSync(recover); } catch { continue; }
    if (before.isSymbolicLink() || !before.isFile()) return null;
    // A complete file written by another recoverer after the first read is
    // never reclaimed: re-read and verify the inode immediately before moving.
    const again = readMeta(recover);
    if (again && sameProcess(again.pid, again.proc_start)) return null;
    let after;
    try { after = lstatSync(recover); } catch { continue; }
    if (before.dev !== after.dev || before.ino !== after.ino) continue;
    const moved = `${recover}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
    try { renameSync(recover, moved); } catch { continue; }
    let movedStat;
    try { movedStat = lstatSync(moved); } catch { continue; }
    if (movedStat.dev !== before.dev || movedStat.ino !== before.ino) {
      // A newer record was renamed by mistake. Put it back when the name is free.
      try { linkSync(moved, recover); } catch { /* a newer holder owns the name */ }
      try { unlinkSync(moved); } catch { /* best effort */ }
      continue;
    }
    try { unlinkSync(moved); } catch { /* best effort */ }
  }
  return null;
}

/**
 * A real kernel mutex over the whole recovery section. `flock` is not exposed
 * by Node, so a tiny Python child holds an exclusive lock on an anchor file
 * until this helper closes its stdin. The kernel drops the lock if the child
 * dies, and concurrent recoverers queue in the kernel instead of racing
 * between an lstat and a rename. The mutex is mandatory: when Python/flock is
 * unavailable, recovery is refused rather than falling back to the unlocked
 * lstat+rename race.
 */
const FLOCK_SCRIPT = [
  "import fcntl, os, sys",
  "fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)",
  "fcntl.flock(fd, fcntl.LOCK_EX)",
  "open(sys.argv[2], 'w').close()",
  "try:",
  "    while os.read(0, 1):",
  "        pass",
  "finally:",
  "    os.close(fd)",
].join("\n");

let flockAvailable;
let flockProbed = false;

function withRecoverMutex(fn) {
  if (process.env.CIMEDIC_FORCE_NO_FLOCK === "1") {
    flockProbed = true;
    flockAvailable = false;
  }
  if (!flockProbed) {
    flockProbed = true;
    const probe = spawnSync("python3", ["--version"], { encoding: "utf8", timeout: 5_000 });
    flockAvailable = !probe.error && probe.status === 0;
  }
  // Fail closed: never reclaim under the unlocked two-step race.
  if (!flockAvailable) return false;
  const anchor = `${lockPath}.recover.anchor`;
  const ready = `${anchor}.${process.pid}.${randomBytes(4).toString("hex")}.ready`;
  const child = spawn("python3", ["-c", FLOCK_SCRIPT, anchor, ready], { stdio: ["pipe", "ignore", "ignore"] });
  const until = Date.now() + 60_000;
  try {
    while (!existsSync(ready)) {
      if (Date.now() > until) return false;
      try { process.kill(child.pid ?? 0, 0); } catch { return false; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    return fn();
  } finally {
    try { child.stdin?.destroy(); } catch { /* already closed */ }
    const released = Date.now() + 2_000;
    while (Date.now() < released) {
      try { process.kill(child.pid ?? 0, 0); } catch { break; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    try { unlinkSync(ready); } catch { /* signal file only */ }
  }
}

function takeStale(stage) {
  // A live holder needs no recovery, and spawning the kernel-mutex helper just
  // to discover that would serialize every contender behind a wasted process.
  if (holderLive()) return false;
  return withRecoverMutex(() => takeStaleLocked(stage));
}

function takeStaleLocked(stage) {
  const recover = `${lockPath}.recover`;
  const recoverHeld = claimRecover(recover);
  if (!recoverHeld) return false;
  try {
    if (holderLive()) return false;
    let before;
    try { before = lstatSync(lockPath); } catch { before = null; }
    if (before && (before.isSymbolicLink() || !before.isFile())) return false;
    if (holderLive()) return false;
    yieldPoint("before-unlink");
    if (holderLive()) return false;
    let after;
    try { after = lstatSync(lockPath); } catch { after = null; }
    if (before && (!after || before.dev !== after.dev || before.ino !== after.ino)) return false;
    if (!before && after) {
      try { linkSync(stage, lockPath); } catch { return false; }
      return true;
    }
    if (after) {
      let now;
      try { now = lstatSync(lockPath); } catch { now = null; }
      if (!now || now.dev !== after.dev || now.ino !== after.ino || holderLive()) return false;
      unlinkSync(lockPath);
    }
    linkSync(stage, lockPath);
    return true;
  } catch {
    return false;
  } finally {
    releaseRecover(recover, recoverHeld);
  }
}

function tryCreate() {
  const stage = `${lockPath}.${process.pid}.${randomBytes(4).toString("hex")}.stage`;
  let fd = -1;
  try {
    fd = openSync(stage, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
    const published = publish(fd, stage);
    if (!published && fd >= 0) closeSync(fd);
    if (!published) fd = -1;
    return published;
  } catch {
    if (fd >= 0) closeSync(fd);
    return false;
  } finally {
    releaseName(stage);
  }
}

const deadline = Date.now() + 60_000;
let held = false;
while (Date.now() < deadline) {
  if (tryCreate()) {
    held = true;
    break;
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
}
if (!held) process.exit(1);

let readyFd;
try {
  readyFd = openSync(readyPath, constants.O_CREAT | constants.O_WRONLY, 0o600);
  writeSync(readyFd, "");
} catch {
  releaseHeld();
  process.exit(1);
} finally {
  if (readyFd !== undefined) {
    try { closeSync(readyFd); } catch { /* already closed */ }
  }
}

const buf = Buffer.alloc(1);
try {
  while (readSync(0, buf, 0, 1, null) > 0) { /* the parent is still inside the critical section */ }
} catch { /* EOF and EIO both mean the parent is gone */ }
releaseHeld();

function releaseHeld() {
  if (heldFd < 0) return;
  try {
    const mine = fstatSync(heldFd);
    const cur = lstatSync(lockPath);
    if (!cur.isSymbolicLink() && cur.isFile() && mine.dev === cur.dev && mine.ino === cur.ino) unlinkSync(lockPath);
  } catch { /* the path already belongs to someone else, or it is already gone */ }
  try { closeSync(heldFd); } catch { /* already closed */ }
  heldFd = -1;
}
