// Identity-checked directory operations. The caller chdirs into the directory first. A fixed
// process.execPath child inherits that directory, checks (dev, ino), and performs one leaf op.
// There is no compiler invocation and no native addon load.
import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HELPER = join(dirname(fileURLToPath(import.meta.url)), "dirfd-helper.mjs");
const LEAF_RE = /^[A-Za-z0-9._-]{1,80}$/;

export interface DirIdentity {
  readonly dev: number;
  readonly ino: number;
}

export function assertDirfdLeaf(name: string): void {
  if (!LEAF_RE.test(name) || name === "." || name === "..") {
    throw Object.assign(new Error(`refusing unsafe directory entry: ${name}`), { code: "EINVAL" });
  }
}

interface HelperOk {
  readonly ok: true;
  readonly dev?: number;
  readonly ino?: number;
}

type DirfdInodeStat = {
  dev: number;
  ino: number;
  isSymbolicLink(): boolean;
  isFile(): boolean;
};

function dirfdInodeStat(path: string): DirfdInodeStat {
  return lstatSync(path) as unknown as DirfdInodeStat;
}

function rememberSourceInode(req: Record<string, unknown>): void {
  const op = req["op"];
  if (op !== "rename" && op !== "renameToParent" && op !== "linkToParent") return;
  const fromName = String(op === "rename" ? req["fromName"] : req["name"] ?? "");
  if (!fromName) return;
  try {
    const src = dirfdInodeStat(`./${fromName}`);
    req["sourceDev"] = src.dev;
    req["sourceIno"] = src.ino;
  } catch {
    // A missing source fails closed in reconcileCompletedRename.
  }
}

function reconcileCompletedLink(req: Record<string, unknown>): HelperOk | null {
  if (req["op"] !== "linkToParent") return null;
  const name = String(req["name"] ?? "");
  const destName = String(req["destName"] ?? "");
  if (!name || !destName) return null;
  try {
    const src = dirfdInodeStat(`./${name}`);
    const dest = dirfdInodeStat(`../${destName}`);
    if (dest.isSymbolicLink() || !dest.isFile()) return null;
    if (dest.dev !== src.dev || dest.ino !== src.ino) {
      throw Object.assign(new Error("directory identity mismatch: destination inode is not the staged source"), {
        code: "ESTALE",
      });
    }
    return { ok: true };
  } catch (err) {
    if ((err as { code?: string }).code === "ESTALE") throw err;
    return null;
  }
}

function reconcileCompletedRename(req: Record<string, unknown>): HelperOk | null {
  const op = req["op"];
  if (op !== "rename" && op !== "renameToParent") return null;
  const fromName = String(op === "rename" ? req["fromName"] : req["name"] ?? "");
  const toName = String(op === "rename" ? req["toName"] : req["destName"] ?? "");
  if (!fromName || !toName) return null;
  const sourceDev = req["sourceDev"];
  const sourceIno = req["sourceIno"];
  if (typeof sourceDev !== "number" || typeof sourceIno !== "number") return null;
  const srcPath = `./${fromName}`;
  const destPath = op === "renameToParent" ? `../${toName}` : `./${toName}`;
  try {
    lstatSync(srcPath);
    return null;
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") return null;
  }
  try {
    const dest = dirfdInodeStat(destPath);
    if (dest.isSymbolicLink()) return null;
    if (dest.dev !== sourceDev || dest.ino !== sourceIno) {
      throw Object.assign(
        new Error("directory identity mismatch: destination inode is not the staged source"),
        { code: "ESTALE" },
      );
    }
    return { ok: true };
  } catch (err) {
    if ((err as { code?: string }).code === "ESTALE") throw err;
    return null;
  }
}

function runHelper(req: Record<string, unknown>): HelperOk {
  rememberSourceInode(req);
  const timeout =
    typeof req["helperTimeoutMs"] === "number" && req["helperTimeoutMs"] > 0 ? req["helperTimeoutMs"] : 5_000;
  const execPath = (process as unknown as { execPath: string }).execPath;
  const ran = spawnSync(execPath, [HELPER], {
    input: JSON.stringify(req),
    encoding: "utf8",
    env: {},
    timeout,
  });
  const failure = ran.error as (Error & { code?: string }) | undefined;
  if (failure) {
    const timedOut = failure.code === "ETIMEDOUT" || ran.signal === "SIGTERM";
    if (timedOut && (req["op"] === "rename" || req["op"] === "renameToParent" || req["op"] === "linkToParent")) {
      const reconciled = reconcileCompletedLink(req) ?? reconcileCompletedRename(req);
      if (reconciled) return reconciled;
      throw Object.assign(new Error("directory identity mismatch after helper timeout"), { code: "ESTALE" });
    }
    throw Object.assign(new Error(`directory helper failed to start: ${failure.message}`), { code: "EIO" });
  }
  if (ran.stdout.trim() === "") {
    const reconciled = reconcileCompletedLink(req) ?? reconcileCompletedRename(req);
    if (reconciled) return reconciled;
  }
  let parsed: { ok?: boolean; code?: string; error?: string; dev?: number; ino?: number };
  try {
    parsed = JSON.parse(ran.stdout || "") as typeof parsed;
  } catch {
    const reconciled = reconcileCompletedLink(req) ?? reconcileCompletedRename(req);
    if (reconciled) return reconciled;
    throw Object.assign(new Error(`directory helper returned no result (${ran.stderr || "empty"})`), { code: "EIO" });
  }
  if (parsed.ok !== true) {
    throw Object.assign(new Error(parsed.error || "directory helper failed"), { code: parsed.code || "EIO" });
  }
  return parsed as HelperOk;
}

export interface DirfdOpOptions {
  readonly swapAt?: "after-mkdir" | "after-parent-check" | "before-open" | "before-link" | "after-check" | "after-link";
  readonly swapWith?: string;
  readonly dropReply?: boolean;
  readonly replaceDest?: boolean;
  readonly stallAfterRenameMs?: number;
  readonly helperTimeoutMs?: number;
  /** R34-05: written immediately after a successful install/rename so a test can prove the helper
   *  timed out AFTER the mutation rather than during process startup. */
  readonly renameDoneMarker?: string;
}

export function dirfdMkdir(expect: DirIdentity, name: string, options?: DirfdOpOptions): DirIdentity {
  assertDirfdLeaf(name);
  const res = runHelper({ op: "mkdir", expect, name, ...(options ?? {}) });
  if (typeof res.dev !== "number" || typeof res.ino !== "number") {
    throw Object.assign(new Error("mkdir did not return a directory identity"), { code: "EIO" });
  }
  return { dev: res.dev, ino: res.ino };
}

export function dirfdAssertIdentity(expect: DirIdentity): void {
  runHelper({ op: "assertIdentity", expect });
}

export function dirfdWriteFile(expect: DirIdentity, name: string, content: Buffer, mode: number): void {
  assertDirfdLeaf(name);
  runHelper({
    op: "writeFile",
    expect,
    name,
    mode,
    content_b64: content.toString("base64"),
  });
}

export function dirfdRename(expect: DirIdentity, fromName: string, toName: string): void {
  assertDirfdLeaf(fromName);
  assertDirfdLeaf(toName);
  runHelper({ op: "rename", expect, fromName, toName });
}

/** Caller cwd is the staging directory. Installs `name` as `destName` in the verified parent. */
export function dirfdRenameToParent(
  stage: DirIdentity,
  parent: DirIdentity,
  name: string,
  destName: string,
  options?: DirfdOpOptions,
): void {
  assertDirfdLeaf(name);
  assertDirfdLeaf(destName);
  runHelper({ op: "renameToParent", expect: stage, parent, name, destName, ...(options ?? {}) });
}

export function dirfdUnlink(expect: DirIdentity, name: string): void {
  assertDirfdLeaf(name);
  runHelper({ op: "unlink", expect, name });
}

/** R33-04 / R34-05: unlink only when the MOVED on-disk inode is the exact staged inode owned by
 *  this publish. The helper quarantines the name first, so a swap between the check and the unlink
 *  is preserved instead of deleted. */
export function dirfdUnlinkIfInodeMatches(
  expect: DirIdentity,
  name: string,
  expected: DirIdentity,
  options?: DirfdOpOptions,
): void {
  assertDirfdLeaf(name);
  runHelper({ op: "unlinkIfInode", expect, name, expected, ...(options ?? {}) });
}

/** R34-05: atomic non-overwriting first install (link(2) + EEXIST). Caller cwd is the stage. */
export function dirfdLinkToParent(
  stage: DirIdentity,
  parent: DirIdentity,
  name: string,
  destName: string,
  expected: DirIdentity,
  options?: DirfdOpOptions,
): void {
  assertDirfdLeaf(name);
  assertDirfdLeaf(destName);
  runHelper({ op: "linkToParent", expect: stage, parent, name, destName, expected, ...(options ?? {}) });
}

/** R34-05: move an existing target to its backup with a hardlink (no overwrite) plus a
 *  quarantine-verified removal of the target name. */
export function dirfdMoveToBackup(
  expect: DirIdentity,
  name: string,
  bak: string,
  expected: DirIdentity,
  options?: DirfdOpOptions,
): void {
  assertDirfdLeaf(name);
  assertDirfdLeaf(bak);
  runHelper({ op: "moveToBackup", expect, name, bak, expected, ...(options ?? {}) });
}

/** R34-05: restore a backup through a non-overwriting hardlink and then quarantine-remove the
 *  backup name. A concurrent target is never replaced. */
export function dirfdRestoreBackup(
  expect: DirIdentity,
  bak: string,
  name: string,
  expected: DirIdentity,
  options?: DirfdOpOptions,
): void {
  assertDirfdLeaf(bak);
  assertDirfdLeaf(name);
  runHelper({ op: "restoreBackup", expect, bak, name, expected, ...(options ?? {}) });
}
