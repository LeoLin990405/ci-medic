// Anchored directory creation. The shard and prefix directories under `blobs`
// must be created relative to a parent directory the caller has already
// verified by inode, not by name: a concurrent same-UID swap of the parent path
// between verification and creation would otherwise land the new directory
// outside the verified data root (R20-02).
//
// node:fs has no mkdirat, and a worker thread cannot chdir
// (ERR_WORKER_UNSUPPORTED_OPERATION), so the create runs in a child process
// that chdirs into the verified parent. It re-checks that inode, creates the
// leaf, opens it with O_DIRECTORY|O_NOFOLLOW, and fchmods and fsyncs before it
// replies. A parent swap after the helper returns cannot redirect fchmod, and
// a swapped parent is refused before any directory is created (R20-02, R21-03).
import { spawn } from "node:child_process";
import { StoreUnavailable } from "../errors.js";

interface MkdirResult {
  readonly ok: boolean;
  readonly created: boolean;
  /** The leaf exists but is not a directory we may chmod (symlink or non-directory). */
  readonly corrupt: boolean;
}

interface Pending {
  readonly resolve: (result: MkdirResult) => void;
  readonly reject: (error: unknown) => void;
}

// Runs inside the child process. The cwd is private to it, so nothing else in
// this process can move it between the identity check and the create.
const MKDIR_CHILD_SOURCE = [
  'const fs = require("node:fs");',
  "const extra = typeof fs.constants.O_NONBLOCK === \"number\" ? fs.constants.O_NONBLOCK : 0;",
  "const DIR = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | extra;",
  "function oneSegment(name) {",
  "  return typeof name === \"string\" && name.length > 0 && name !== \".\" && name !== \"..\" && !name.includes(\"/\") && !name.includes(\"\\u0000\");",
  "}",
  "function anchored(msg) {",
  "  const here = fs.lstatSync(\".\");",
  "  return here.isDirectory() && !here.isSymbolicLink() && here.dev === msg.dev && here.ino === msg.ino;",
  "}",
  "function chmodMode(msg) {",
  "  const mode = Number(msg.mode);",
  "  return Number.isInteger(mode) && mode >= 0 && mode <= 0o777 ? mode : 0o700;",
  "}",
  'process.on("message", (msg) => {',
  "  if (msg.cmd === \"ready\") { process.send({ ready: true }); return; }",
  "  let ok = false;",
  "  let created = false;",
  "  let corrupt = false;",
  "  try {",
  "    if (oneSegment(msg.leaf)) {",
  "      const mode = chmodMode(msg);",
  "      process[\"chdir\"](msg.path);",
  "      if (anchored(msg)) {",
  "        try {",
  "          fs.mkdirSync(msg.leaf, { mode: mode });",
  "          created = true;",
  "        } catch (error) {",
  "          if (!(error !== null && typeof error === \"object\" && error.code === \"EEXIST\")) throw error;",
  "        }",
  "        if (anchored(msg)) {",
  "          let childFd = -1;",
  "          try {",
  "            childFd = fs.openSync(msg.leaf, DIR);",
  "          } catch (error) {",
  "            const code = error !== null && typeof error === \"object\" ? error.code : \"\";",
  "            if (code === \"ELOOP\" || code === \"ENOTDIR\") corrupt = true;",
  "            childFd = -1;",
  "          }",
  "          if (childFd >= 0) {",
  "            try {",
  "              const child = fs.fstatSync(childFd);",
  "              const named = fs.lstatSync(msg.leaf);",
  "              const uid = typeof process.getuid === \"function\" ? process.getuid() : undefined;",
  "              const ownerOk = uid === undefined || typeof child.uid !== \"number\" || child.uid === uid;",
  "              const same = named.isDirectory() && !named.isSymbolicLink() && named.dev === child.dev && named.ino === child.ino;",
  "              if (!child.isDirectory() || child.isSymbolicLink()) corrupt = true;",
  "              else if (same && ownerOk) {",
  "                fs.fchmodSync(childFd, mode);",
  "                fs.fsyncSync(childFd);",
  "                if (created) {",
  "                  const parentFd = fs.openSync(\".\", DIR);",
  "                  try { fs.fsyncSync(parentFd); } finally { fs.closeSync(parentFd); }",
  "                }",
  "                ok = anchored(msg);",
  "              }",
  "            } finally {",
  "              fs.closeSync(childFd);",
  "            }",
  "          }",
  "        }",
  "      }",
  "    }",
  "  } catch (error) {",
  "    ok = false;",
  "  }",
  "  process.send({ id: msg.id, ok: ok, created: created, corrupt: corrupt });",
  "});",
  '// The host is gone: nothing is left to create directories for.',
  'process.on("disconnect", () => process.exit(0));',
].join("\n");

type MkdirChild = ReturnType<typeof spawn>;

class MkdirHost {
  private child: MkdirChild | null = null;
  private nextId = 1;
  private readonly ledgers = new Map<MkdirChild, Map<number, Pending>>();

  private ledger(child: MkdirChild): Map<number, Pending> {
    const existing = this.ledgers.get(child);
    if (existing !== undefined) return existing;
    const created = new Map<number, Pending>();
    this.ledgers.set(child, created);
    return created;
  }

  private ensure(): MkdirChild {
    const existing = this.child;
    if (existing !== null) return existing;
    const child = spawn(process.execPath, ["-e", MKDIR_CHILD_SOURCE], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const pending = this.ledger(child);
    // Do not keep the host alive for the helper: it exits on its own once the
    // channel closes, and an in-flight create holds its own message port.
    child.unref();
    child.on("message", (raw: unknown) => {
      const message = raw as { id?: unknown; ok?: unknown; created?: unknown; corrupt?: unknown };
      const id = message.id;
      if (typeof id !== "number") return;
      const entry = pending.get(id);
      if (entry === undefined) return;
      pending.delete(id);
      entry.resolve({
        ok: message.ok === true,
        created: message.created === true,
        corrupt: message.corrupt === true,
      });
    });
    const fail = (): void => {
      const waiting = [...pending.values()];
      pending.clear();
      this.ledgers.delete(child);
      // Only drop the reference this helper owned: a respawned helper must
      // survive the late exit report of the one it replaced.
      if (this.child === child) this.child = null;
      // The helper exits release nothing it created; a later call respawns.
      for (const entry of waiting) entry.reject(new StoreUnavailable());
    };
    child.on("error", fail);
    child.on("exit", fail);
    this.child = child;
    return child;
  }

  warm(): Promise<void> {
    let child: MkdirChild;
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
      child.on("message", (raw: unknown) => {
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

  mkdir(parentPath: string, dev: number, ino: number, leaf: string, mode: number): Promise<MkdirResult> {
    let child: MkdirChild;
    try {
      child = this.ensure();
    } catch {
      return Promise.reject(new StoreUnavailable());
    }
    const pending = this.ledger(child);
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<MkdirResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = pending.get(id);
        if (entry === undefined) return;
        pending.delete(id);
        // A helper that stopped answering cannot be trusted to have refused
        // before creating; drop it so the next call respawns.
        this.drop(child);
        entry.reject(new StoreUnavailable());
      }, 10_000);
      const settle = (result: MkdirResult): void => {
        clearTimeout(timer);
        resolve(result);
      };
      pending.set(id, {
        resolve: settle,
        reject: (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        child.send({ id, path: parentPath, dev, ino, leaf, mode });
      } catch {
        const entry = pending.get(id);
        if (entry === undefined) return;
        pending.delete(id);
        clearTimeout(timer);
        entry.reject(new StoreUnavailable());
      }
    });
  }

  private drop(child: MkdirChild): void {
    if (this.child === child) this.child = null;
    try {
      child.kill();
    } catch {
      // The helper is already gone.
    }
  }
}

const host = new MkdirHost();

let warmPromise: Promise<void> | undefined;

/** Start the shared mkdir helper and wait for it once per process. */
export function warmAnchoredMkdirAsync(): Promise<void> {
  if (warmPromise === undefined) warmPromise = host.warm();
  return warmPromise;
}

/**
 * Create `leaf` inside `parentPath`, bound to the parent inode the caller
 * verified (dev, ino). A swapped parent is refused before any directory is
 * created. `created` is false when the directory already existed.
 */
export function anchoredMkdir(parentPath: string, dev: number, ino: number, leaf: string, mode: number): Promise<MkdirResult> {
  return host.mkdir(parentPath, dev, ino, leaf, mode);
}
