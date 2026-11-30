// Cross-process blob lock. The SQLite open runs in a child process, not on the
// Node event loop and not in a worker: a worker cannot chdir
// (ERR_WORKER_UNSUPPORTED_OPERATION), and the open has to be bound to the
// directory inode the caller captured. The child chdirs, re-checks that inode,
// and only then opens `.blob-fs.lock`. A swap between the capture and the open
// is refused before any file is created (R21-02). A round-trip that exceeds
// the caller's remaining budget kills that data root's child so its POSIX lock
// cannot outlive the timeout. Another data root keeps its own child (R22-04).
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { StoreUnavailable } from "../errors.js";
import { offloopHang, offloopStallMs } from "./offloop-stall.js";

interface AcquireResult {
  readonly ok: boolean;
  readonly busy: boolean;
}

interface Pending {
  readonly resolve: (result: AcquireResult) => void;
  readonly reject: (error: unknown) => void;
}

const LOCK_CHILD_SOURCE = [
  'const fs = require("node:fs");',
  'const { DatabaseSync } = require("node:sqlite");',
  "const held = new Map();",
  "function stall(ms) {",
  "  if (typeof ms !== \"number\" || !(ms > 0)) return;",
  "  const end = Date.now() + ms;",
  "  while (Date.now() < end) {}",
  "}",
  "function anchored(msg) {",
  "  process[\"chdir\"](msg.dir);",
  "  const here = fs.lstatSync(\".\");",
  "  return here.isDirectory() && !here.isSymbolicLink() && here.dev === msg.dev && here.ino === msg.ino;",
  "}",
  "function busyError(error) {",
  "  const errcode = error && typeof error.errcode === \"number\" ? error.errcode : -1;",
  "  const text = error && typeof error.message === \"string\" ? error.message : \"\";",
  "  return errcode === 5 || errcode === 6 || /database (is|table is) locked/i.test(text);",
  "}",
  "function vetExtra(name) {",
  "  try {",
  "    const info = fs.lstatSync(name);",
  "    if (info.isSymbolicLink()) return false;",
  "  } catch (error) {",
  "    if (!error || (error.code !== \"ENOENT\" && error.code !== \"ENOTDIR\")) return false;",
  "  }",
  "  return true;",
  "}",
  "function vetLock(msg) {",
  "  let info = null;",
  "  try { info = fs.lstatSync(\".blob-fs.lock\"); }",
  "  catch (error) {",
  "    if (error && (error.code === \"ENOENT\" || error.code === \"ENOTDIR\")) info = null;",
  "    else return false;",
  "  }",
  "  if (info) {",
  "    if (info.isSymbolicLink() || !info.isFile()) return false;",
  "    if (typeof info.nlink === \"number\" && info.nlink !== 1) return false;",
  "    if (typeof msg.lockDev === \"number\" && (info.dev !== msg.lockDev || info.ino !== msg.lockIno)) return false;",
  "  } else if (typeof msg.lockDev === \"number\") {",
  "    return false;",
  "  }",
  "  return vetExtra(\".blob-fs.lock-wal\") && vetExtra(\".blob-fs.lock-shm\");",
  "}",
  "function parentHere() {",
  "  const here = fs.lstatSync(\".\");",
  "  if (!here.isDirectory() || here.isSymbolicLink()) return undefined;",
  "  return { dev: here.dev, ino: here.ino };",
  "}",
  "function anchorState() {",
  "  try {",
  "    const info = fs.lstatSync(\".c2-lock-root\");",
  "    if (info.isSymbolicLink() || !info.isFile()) return \"bad\";",
  "    return \"set\";",
  "  } catch (error) {",
  "    if (!error || (error.code !== \"ENOENT\" && error.code !== \"ENOTDIR\")) return \"bad\";",
  "    return \"absent\";",
  "  }",
  "}",
  "function writeAnchor() {",
  "  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;",
  "  try {",
  "    const fd = fs.openSync(\".c2-lock-root\", flags, 0o600);",
  "    fs.closeSync(fd);",
  "    return true;",
  "  } catch (error) {",
  "    if (!error || error.code !== \"EEXIST\") return false;",
  "    return anchorState() === \"set\";",
  "  }",
  "}",
  "function volumeMarkerPresent() {",
  "  try {",
  "    const info = fs.lstatSync(\"../.c2-blob-initialized\");",
  "    return !info.isSymbolicLink() && info.isFile();",
  "  } catch (error) { return false; }",
  "}",
  "function writeVolumeMarker() {",
  "  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;",
  "  try {",
  "    const fd = fs.openSync(\"../.c2-blob-initialized\", flags, 0o600);",
  "    fs.closeSync(fd);",
  "    return true;",
  "  } catch (error) {",
  "    if (!error || error.code !== \"EEXIST\") return false;",
  "    return volumeMarkerPresent();",
  "  }",
  "}",
  "function crashAfter(point) {",
  "  if (process.env.NODE_ENV !== \"test\") return;",
  "  if (process.env.C2_LOCK_CRASH_AFTER === point) process.exit(70);",
  "}",
  "function clearIncompleteMarkers() {",
  "  try { fs.unlinkSync(\".c2-lock-root\"); } catch (error) {}",
  "  try { fs.unlinkSync(\"../.c2-blob-initialized\"); } catch (error) {}",
  "  try { fs.unlinkSync(\".blob-fs.lock-wal\"); } catch (error) {}",
  "  try { fs.unlinkSync(\".blob-fs.lock-shm\"); } catch (error) {}",
  "}",
  // A persistent bootstrap mutex serializes lock creation, identity init, the
  // staleness decision, and stale recovery across processes. It is NEVER
  // unlinked during recovery, so two recoverers cannot diverge onto two lock
  // inodes (R27-03).
  "function openBoot(busyMs) {",
  "  const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW;",
  "  let fd;",
  "  try { fd = fs.openSync(\".blob-fs.boot\", flags, 0o600); } catch (error) { return undefined; }",
  "  try { fs.closeSync(fd); } catch (error) {}",
  "  let bootDb;",
  "  try {",
  "    bootDb = new DatabaseSync(\".blob-fs.boot\");",
  "    bootDb.exec(\"PRAGMA busy_timeout = \" + busyMs);",
  "    bootDb.exec(\"BEGIN IMMEDIATE\");",
  "    return bootDb;",
  "  } catch (error) {",
  "    if (bootDb !== undefined) { try { bootDb.close(); } catch (e) {} }",
  "    return undefined;",
  "  }",
  "}",
  "function closeBoot(bootDb, commit) {",
  "  if (bootDb === undefined) return;",
  "  try { bootDb.exec(commit ? \"COMMIT\" : \"ROLLBACK\"); } catch (e) {}",
  "  try { bootDb.close(); } catch (e) {}",
  "}",
  "function openLock() {",
  "  const anchor = anchorState();",
  "  if (anchor === \"bad\") return undefined;",
  "  const flags = fs.constants.O_RDWR | fs.constants.O_NOFOLLOW;",
  "  try { return { fd: fs.openSync(\".blob-fs.lock\", flags), created: false }; }",
  "  catch (error) {",
  "    if (!error || error.code !== \"ENOENT\") return undefined;",
  "    if (anchor === \"set\") return undefined;",
  "    if (volumeMarkerPresent()) return undefined;",
  "  }",
  "  try { return { fd: fs.openSync(\".blob-fs.lock\", flags | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600), created: true }; }",
  "  catch (error) { return undefined; }",
  "}",
  "function sqliteFile(dev, ino, skipFd) {",
  "  let names;",
  "  try { names = fs.readdirSync(\"/dev/fd\"); } catch (error) { return undefined; }",
  "  for (const name of names) {",
  "    const fd = Number(name);",
  "    if (!Number.isInteger(fd) || fd < 0 || fd === skipFd) continue;",
  "    let info;",
  "    try { info = fs.fstatSync(fd); } catch (error) { continue; }",
  "    if (info.isFile() && !info.isSymbolicLink() && info.dev === dev && info.ino === ino) return info;",
  "  }",
  "  return undefined;",
  "}",
  "function identityOk(db, info, parent, created) {",
  "  db.exec(\"CREATE TABLE IF NOT EXISTS c2_lock_identity (id INTEGER PRIMARY KEY CHECK (id = 1), dev INTEGER NOT NULL, ino INTEGER NOT NULL, parent_dev INTEGER NOT NULL, parent_ino INTEGER NOT NULL)\");",
  "  const rows = db.prepare(\"SELECT dev, ino, parent_dev, parent_ino FROM c2_lock_identity WHERE id = 1\").all();",
  "  if (!rows || rows.length === 0) {",
  "    if (!created) return \"stale\";",
  "    db.prepare(\"INSERT INTO c2_lock_identity (id, dev, ino, parent_dev, parent_ino) VALUES (1, ?, ?, ?, ?)\").run(info.dev, info.ino, parent.dev, parent.ino);",
  "    return true;",
  "  }",
  "  const row = rows[0];",
  "  return Number(row.dev) === info.dev && Number(row.ino) === info.ino && Number(row.parent_dev) === parent.dev && Number(row.parent_ino) === parent.ino;",
  "}",
  'process.on("message", (msg) => {',
  "  if (msg.hang === true) return;",
  "  if (msg.cmd === \"acquire\") {",
  "    let db;",
  "    let boot;",
  "    const block = Number(msg.blockMs);",
  "    const busyMs = Number.isFinite(block) && block > 0 ? Math.floor(block) : 0;",
  "    const reply = (ok, busy) => {",
  "      if (db !== undefined) { try { db.close(); } catch (e) {} db = undefined; }",
  "      closeBoot(boot, false);",
  "      boot = undefined;",
  "      process.send({ id: msg.id, ok: ok === true, busy: busy === true });",
  "    };",
  "    try {",
      "      if (!anchored(msg) || !vetLock(msg)) {",
      "        reply(false, false);",
      "        return;",
      "      }",
      "      stall(msg.stallMs);",
      "      if (!vetLock(msg)) {",
      "        reply(false, false);",
      "        return;",
      "      }",
      "      boot = openBoot(busyMs);",
      "      if (boot === undefined) { reply(false, true); return; }",
      "      let opened = openLock();",
      "      if (!opened) {",
      "        reply(false, false);",
      "        return;",
      "      }",
      "      let pinned;",
      "      try { pinned = fs.fstatSync(opened.fd); }",
      "      finally { try { fs.closeSync(opened.fd); } catch (e) {} }",
      "      const links = typeof pinned.nlink === \"number\" ? pinned.nlink : 1;",
      "      if (!pinned.isFile() || pinned.isSymbolicLink() || links !== 1) {",
      "        reply(false, false);",
      "        return;",
      "      }",
      "      if (typeof msg.lockDev === \"number\" && (pinned.dev !== msg.lockDev || pinned.ino !== msg.lockIno)) {",
      "        reply(false, false);",
      "        return;",
      "      }",
      "      const parent = parentHere();",
      "      if (!parent) {",
      "        reply(false, false);",
      "        return;",
      "      }",
      "      db = new DatabaseSync(\".blob-fs.lock\");",
      "      const heldFd = sqliteFile(pinned.dev, pinned.ino, -1);",
      "      if (!heldFd) {",
      "        try { db.close(); } catch (e) {}",
      "        db = undefined;",
      "        reply(false, false);",
      "        return;",
      "      }",
      "      db.exec(\"PRAGMA busy_timeout = \" + busyMs);",
      "      db.exec(\"BEGIN IMMEDIATE\");",
      "      let bound = false;",
      "      try { bound = identityOk(db, heldFd, parent, opened.created); }",
      "      catch (error) { bound = false; }",
      "      if (bound === \"stale\") {",
      "        try { db.exec(\"ROLLBACK\"); } catch (e) {}",
      "        try { db.close(); } catch (e) {}",
      "        db = undefined;",
      "        // Only reclaim when the volume was never sealed. An anchor means the",
      "        // volume was initialized (or a holder still owns the old inode) (R23-03).",
      "        if (anchorState() === \"absent\") {",
      "          clearIncompleteMarkers();",
      "          try { fs.unlinkSync(\".blob-fs.lock\"); } catch (e) {}",
      "          const retry = openLock();",
      "          if (!retry || !retry.created) {",
      "            reply(false, false);",
      "            return;",
      "          }",
      "          opened = retry;",
      "          try { pinned = fs.fstatSync(opened.fd); } finally { try { fs.closeSync(opened.fd); } catch (e) {} }",
      "          db = new DatabaseSync(\".blob-fs.lock\");",
      "          db.exec(\"PRAGMA busy_timeout = \" + busyMs);",
      "          db.exec(\"BEGIN IMMEDIATE\");",
      "          try { bound = identityOk(db, pinned, parent, true); } catch (error) { bound = false; }",
      "        } else {",
      "          reply(false, false);",
      "          return;",
      "        }",
      "      }",
      "      if (bound !== true) {",
      "        try { db.exec(\"ROLLBACK\"); } catch (e) {}",
      "        try { db.close(); } catch (e) {}",
      "        db = undefined;",
      "        reply(false, false);",
      "        return;",
      "      }",
  "      crashAfter(\"precommit\");",
      "      // Commit identity before markers so a crash after a marker write cannot",
      "      // leave unreclaimable markers without an identity row (R26-02).",
      "      if (opened.created) {",
      "        db.exec(\"COMMIT\");",
      "        db.exec(\"BEGIN IMMEDIATE\");",
      "      }",
      "      if (!writeAnchor()) {",
      "        try { db.exec(\"ROLLBACK\"); } catch (e) {}",
      "        try { db.close(); } catch (e) {}",
      "        db = undefined;",
      "        reply(false, false);",
      "        return;",
      "      }",
      "      crashAfter(\"anchor\");",
      "      if (!writeVolumeMarker()) {",
      "        try { db.exec(\"ROLLBACK\"); } catch (e) {}",
      "        try { db.close(); } catch (e) {}",
      "        db = undefined;",
      "        reply(false, false);",
      "        return;",
      "      }",
      "      crashAfter(\"volume\");",
      "      if (!vetExtra(\".blob-fs.lock-wal\") || !vetExtra(\".blob-fs.lock-shm\")) {",
      "        try { db.exec(\"ROLLBACK\"); } catch (e) {}",
      "        try { db.close(); } catch (e) {}",
      "        db = undefined;",
      "        reply(false, false);",
      "        return;",
      "      }",
  "    } catch (error) {",
  "      reply(false, busyError(error));",
  "      return;",
  "    }",
  // Init and recovery are complete and the main lock is held; release the
  // bootstrap mutex so the next acquirer can proceed (R27-03).
  "    closeBoot(boot, true);",
  "    boot = undefined;",
  "    held.set(msg.key, db);",
  "    process.send({ id: msg.id, ok: true, busy: false });",
  "    return;",
  "  }",
  "  if (msg.cmd === \"release\") {",
  "    const db = held.get(msg.key);",
  "    held.delete(msg.key);",
  "    if (db !== undefined) {",
  "      stall(msg.stallMs);",
  "      try { db.exec(msg.commit ? \"COMMIT\" : \"ROLLBACK\"); } catch (e) {}",
  "      try { db.close(); } catch (e) {}",
  "    }",
  "    process.send({ id: msg.id, ok: true, busy: false });",
  "  }",
  "});",
  'process.on("disconnect", () => process.exit(0));',
].join("\n");

type LockChild = ReturnType<typeof spawn>;

class BlobLockHost {
  private child: LockChild | null = null;
  private nextId = 1;
  private readonly ledgers = new Map<LockChild, Map<number, Pending>>();

  private ledger(child: LockChild): Map<number, Pending> {
    const existing = this.ledgers.get(child);
    if (existing !== undefined) return existing;
    const created = new Map<number, Pending>();
    this.ledgers.set(child, created);
    return created;
  }

  private ensure(): LockChild {
    const existing = this.child;
    if (existing !== null) return existing;
    const child = spawn(process.execPath, ["-e", LOCK_CHILD_SOURCE], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const pending = this.ledger(child);
    child.unref();
    child.on("message", (raw: unknown) => {
      const message = raw as { id?: unknown; ok?: unknown; busy?: unknown };
      const id = message.id;
      if (typeof id !== "number") return;
      const entry = pending.get(id);
      if (entry === undefined) return;
      pending.delete(id);
      entry.resolve({ ok: message.ok === true, busy: message.busy === true });
    });
    const fail = (): void => {
      const waiting = [...pending.values()];
      pending.clear();
      this.ledgers.delete(child);
      if (this.child === child) this.child = null;
      for (const entry of waiting) entry.reject(new StoreUnavailable());
    };
    child.on("error", fail);
    child.on("exit", fail);
    this.child = child;
    return child;
  }

  /** Drop the helper. Process exit releases any SQLite lock it still holds. */
  reap(): void {
    const child = this.child;
    if (child === null) return;
    this.drop(child);
  }

  private request(payload: Record<string, unknown>, budgetMs: number): Promise<AcquireResult> {
    if (!(budgetMs > 0)) {
      this.reap();
      return Promise.reject(new StoreUnavailable());
    }
    let child: LockChild;
    try {
      child = this.ensure();
    } catch {
      return Promise.reject(new StoreUnavailable());
    }
    const pending = this.ledger(child);
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<AcquireResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = pending.get(id);
        if (entry === undefined) return;
        pending.delete(id);
        this.drop(child);
        entry.reject(new StoreUnavailable());
      }, budgetMs);
      const finish = (failed: boolean, value: unknown): void => {
        clearTimeout(timer);
        if (failed) reject(value);
        else resolve(value as AcquireResult);
      };
      pending.set(id, {
        resolve: (result) => { finish(false, result); },
        reject: (error: unknown) => { finish(true, error); },
      });
      try {
        child.send({
          ...payload,
          id,
          stallMs: offloopStallMs(),
          hang: offloopHang(),
        });
      } catch {
        const entry = pending.get(id);
        if (entry === undefined) return;
        pending.delete(id);
        clearTimeout(timer);
        entry.reject(new StoreUnavailable());
      }
    });
  }

  private drop(child: LockChild): void {
    if (this.child === child) this.child = null;
    try {
      child.kill();
    } catch {
      // The helper is already gone.
    }
  }

  acquire(dir: string, dev: number, ino: number, blockMs: number, budgetMs: number, lock?: { dev: number; ino: number }): Promise<AcquireResult> {
    const payload: Record<string, unknown> = { cmd: "acquire", dir, dev, ino, key: dir, blockMs };
    if (lock !== undefined) {
      payload["lockDev"] = lock.dev;
      payload["lockIno"] = lock.ino;
    }
    return this.request(payload, budgetMs);
  }

  release(dir: string, commit: boolean, budgetMs: number): Promise<void> {
    if (this.child === null) return Promise.resolve();
    return this.request({ cmd: "release", dir, key: dir, commit }, budgetMs).then(() => undefined);
  }
}

const hosts = new Map<string, BlobLockHost>();

function hostFor(dir: string): BlobLockHost {
  const key = resolve(dir);
  const existing = hosts.get(key);
  if (existing !== undefined) return existing;
  const created = new BlobLockHost();
  hosts.set(key, created);
  return created;
}

/**
 * Take the cross-process blob lock off the event loop, bound to the directory
 * inode `(dev, ino)`. `busy` means another holder owns it. `budgetMs` is the
 * time left in the caller's artifact budget; exceeding it reaps this data
 * root's helper and leaves every other root's helper alone (R22-04).
 */
export function acquireBlobLock(
  dir: string,
  dev: number,
  ino: number,
  blockMs: number,
  budgetMs: number,
  lock?: { dev: number; ino: number },
): Promise<AcquireResult> {
  return hostFor(dir).acquire(dir, dev, ino, blockMs, budgetMs, lock);
}

/** Release the lock (COMMIT on success, ROLLBACK on failure) off the event loop. */
export function releaseBlobLock(dir: string, commit: boolean, budgetMs: number): Promise<void> {
  const host = hosts.get(resolve(dir));
  if (host === undefined) return Promise.resolve();
  return host.release(dir, commit, budgetMs);
}
