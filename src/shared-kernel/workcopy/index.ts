// Directory snapshots. IO stays in this folder; the rest of shared-kernel does not import fs.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

interface LockScenario {
  id?: string;
  base_tree?: string;
  trusted_trees?: readonly string[];
}

interface LockEntry {
  scenarios?: readonly LockScenario[];
}

export interface WorkCopyResult {
  ok?: boolean;
  code?: string;
  origin?: string;
  dir?: string;
}

function mismatch(): WorkCopyResult {
  return { ok: false, code: "tree_mismatch", origin: "external" };
}

const GIT_BINS = ["/usr/bin/git", "/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"];

function resolveGit(): { bin: string; dir: string } | undefined {
  for (const bin of GIT_BINS) {
    try {
      const info = lstatSync(bin);
      if (info.isSymbolicLink() || !info.isFile() || (info.mode & 0o111) === 0) continue;
      return { bin, dir: dirname(bin) };
    } catch {
      continue;
    }
  }
  return undefined;
}

function git(args: string[], env: Record<string, string | undefined>): { status: number | null; stdout: string } {
  const bin = resolveGit()?.bin;
  if (!bin) return { status: null, stdout: "" };
  return spawnSync(bin, args, { encoding: "utf8", env });
}

function bareEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env["GIT_DIR"];
  delete env["GIT_WORK_TREE"];
  delete env["GIT_INDEX_FILE"];
  const resolved = resolveGit();
  if (resolved) env["PATH"] = resolved.dir;
  env["GIT_CONFIG_NOSYSTEM"] = "1";
  env["GIT_CONFIG_GLOBAL"] = "/dev/null";
  return env;
}

interface TreeEntry {
  name: string;
  mode: string;
  type: "blob" | "tree";
  hash: string;
  dir: boolean;
}

interface BuiltTree {
  hash: string;
  empty: boolean;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let size = 0;
  for (const part of parts) size += part.length;
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function hashStdin(args: string[], input: Uint8Array, env: Record<string, string | undefined>): string | undefined {
  const bin = resolveGit()?.bin;
  if (!bin) return undefined;
  const result = spawnSync(bin, args, { input, env });
  if (result.status !== 0 || result.stdout.length === 0) return undefined;
  let tree = "";
  for (const byte of result.stdout) {
    if (byte === 10 || byte === 13) break;
    tree += String.fromCharCode(byte);
  }
  return /^[0-9a-f]{40}$/.test(tree) ? tree : undefined;
}

function hashBytes(bytes: Uint8Array, env: Record<string, string | undefined>): string | undefined {
  return hashStdin(["-c", "core.hooksPath=/dev/null", "hash-object", "-w", "--stdin"], bytes, env);
}

function hashEntries(entries: TreeEntry[], env: Record<string, string | undefined>): string | undefined {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    parts.push(utf8(`${entry.mode} ${entry.type} ${entry.hash}\t`));
    parts.push(utf8(entry.name));
    parts.push(utf8("\n"));
  }
  return hashStdin(["-c", "core.hooksPath=/dev/null", "mktree"], concatBytes(parts), env);
}

/**
 * Raw bytes only. `git add` would apply clean filters and `.gitattributes`,
 * so a CRLF file and its LF twin could share one tree.
 */
function hashDirectory(dir: string, env: Record<string, string | undefined>, opts?: { rejectDotGit?: boolean }): BuiltTree | undefined {
  let names: string[];
  try {
    if (lstatSync(dir).isSymbolicLink()) return undefined;
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  const entries: TreeEntry[] = [];
  for (const name of names) {
    if (name === ".git") {
      if (opts?.rejectDotGit) return undefined;
      continue;
    }
    const abs = join(dir, name);
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(abs);
    } catch {
      return undefined;
    }
    // A fifo, socket, or device is neither a directory nor a regular file.
    if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) return undefined;
    if (info.isDirectory()) {
      const child = hashDirectory(abs, env, opts);
      if (!child) return undefined;
      if (child.empty) continue;
      entries.push({ name, mode: "040000", type: "tree", hash: child.hash, dir: true });
      continue;
    }
    if (!info.isFile()) return undefined;
    const hash = hashBytes(readFileSync(abs), env);
    if (!hash) return undefined;
    entries.push({ name, mode: (info.mode & 0o111) !== 0 ? "100755" : "100644", type: "blob", hash, dir: false });
  }
  entries.sort((left, right) => compareNames(left, right));
  const hash = hashEntries(entries, env);
  if (!hash) return undefined;
  return { hash, empty: entries.length === 0 };
}

/** Git tree hash of the directory's actual bytes, including ignored files and excluding `.git/`. */
export function treeHashOf(dir: string, opts?: { rejectDotGit?: boolean }): string | undefined {
  const parent = mkdtempSync(join(process.env["TMPDIR"] ?? "/tmp", "cimedic-tree-"));
  try {
    const gitDir = join(parent, "git");
    const env = { ...bareEnv(), GIT_DIR: gitDir };
    const init = git(["-c", "core.hooksPath=/dev/null", "init", "--bare", "--quiet", gitDir], bareEnv());
    if (init.status !== 0) return undefined;
    return hashDirectory(dir, env, opts)?.hash;
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

/** A directory whose whole subtree contains no file. Git cannot hash it. */
function isEmptySubtree(dir: string): boolean {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return false;
  }
  for (const name of names) {
    const abs = join(dir, name);
    const info = lstatSync(abs);
    if (info.isDirectory()) {
      if (!isEmptySubtree(abs)) return false;
      continue;
    }
    // Any regular file (or a non-directory entry) makes the subtree non-empty.
    return false;
  }
  return true;
}

/**
 * True when a subdirectory exists that the Git tree hash cannot represent.
 * The snapshot must have exactly the locked tree, so any such directory is a
 * mismatch even though it does not change the hash.
 */
function hasUnhashedEmptyDir(dir: string): boolean {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return true;
  }
  for (const name of names) {
    const abs = join(dir, name);
    const info = lstatSync(abs);
    if (!info.isDirectory()) continue;
    if (isEmptySubtree(abs)) return true;
    if (hasUnhashedEmptyDir(abs)) return true;
  }
  return false;
}

/** Drop directories that Git cannot represent, deepest first. */
function pruneEmptyDirs(dir: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const abs = join(dir, name);
    const info = lstatSync(abs);
    if (!info.isDirectory()) continue;
    pruneEmptyDirs(abs);
    if (readdirSync(abs).length === 0) rmSync(abs, { recursive: true, force: true });
  }
}

export function verifyWorkCopy(lockEntry: LockEntry, scenarioId: string, dir: string, role: string): WorkCopyResult {
  if (!dir || !existsSync(dir)) return mismatch();
  let info: { isSymbolicLink(): boolean; isDirectory(): boolean };
  try {
    info = lstatSync(dir);
  } catch {
    return mismatch();
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return mismatch();
  if (hasUnhashedEmptyDir(dir)) return mismatch();
  const scenario = lockEntry.scenarios?.find((item) => item.id === scenarioId);
  if (!scenario) return mismatch();
  const tree = treeHashOf(dir, { rejectDotGit: true });
  const expected = role === "head" ? (scenario.trusted_trees ?? []) : [scenario.base_tree];
  if (!tree || !expected.includes(tree)) return mismatch();
  return { ok: true };
}

function compareNames(left: TreeEntry, right: TreeEntry): number {
  const a = utf8(left.dir ? `${left.name}/` : left.name);
  const b = utf8(right.dir ? `${right.name}/` : right.name);
  const width = Math.min(a.length, b.length);
  for (let i = 0; i < width; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return a.length - b.length;
}

function skipGit(src: string, source: string): boolean {
  if (source === src) return true;
  const rel = source.slice(src.length).replaceAll("\\", "/");
  return !rel.split("/").includes(".git");
}

function containsSymlink(dir: string): boolean {
  try {
    if (lstatSync(dir).isSymbolicLink()) return true;
  } catch {
    return true;
  }
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    for (const name of readdirSync(current)) {
      const abs = join(current, name);
      const info = lstatSync(abs);
      if (info.isSymbolicLink()) return true;
      if (info.isDirectory()) stack.push(abs);
    }
  }
  return false;
}

/**
 * Makes the snapshot read-only, including its root.
 * Directories are 0500. Non-executable files are 0400. Executable files stay
 * 0500 so a later tree hash still sees mode 100755. Call this only after the
 * hash has been checked: chmod must not run before that hash.
 */
function freezeReadOnly(dir: string): void {
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    const info = lstatSync(current);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      chmodSync(current, 0o500);
      for (const name of readdirSync(current)) stack.push(join(current, name));
      continue;
    }
    if (info.isFile()) chmodSync(current, (info.mode & 0o111) !== 0 ? 0o500 : 0o400);
  }
}

/**
 * Copies `src` into a fresh directory and accepts it only when the copy's tree hash matches the lock.
 * `.git/` is not copied. A symlink is `tree_mismatch`. After a match the snapshot, including its
 * root, is read-only (0500 / 0400). The check that counts is `verifyWorkCopy` in the
 * launcher's pre-exec child, with no pause, wait, or persistence between that return and
 * `execve`. A local-ci mismatch at that check or at the post-exec check exits 4
 * (`localCiSnapshotExit`). C6 places the call. C1 does not close the window where the
 * shim is killed after it has written the confirm byte and before `execve`.
 */
export interface LocalCiSnapshotExit {
  exitCode: 4;
  phrase: "container sandbox required";
}

/** Local-ci snapshot mismatch before exec and after exec. Both are exit 4, never 2. */
export function localCiSnapshotExit(_when: "pre" | "post"): LocalCiSnapshotExit {
  return { exitCode: 4, phrase: "container sandbox required" };
}

/**
 * Copies src into destRoot/cimedic-snap-<hex>/copy when destRoot is set
 * (callers pass dataDir/snapshots), otherwise into a fresh TMPDIR slot.
 * Tamper checks stay here: symlink rejection, .git skip, verifyWorkCopy, then read-only freeze.
 */
export function snapshotWorkCopy(
  src: string,
  lockEntry: LockEntry,
  scenarioId: string,
  role: string,
  destRoot?: string,
): WorkCopyResult {
  if (containsSymlink(src)) return mismatch();
  const configuredRoot = typeof destRoot === "string" && destRoot.length > 0 ? destRoot : undefined;
  let parent: string;
  try {
    if (configuredRoot) {
      parent = join(configuredRoot, `cimedic-snap-${randomBytes(8).toString("hex")}`);
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      chmodSync(parent, 0o700);
    } else {
      parent = mkdtempSync(join(process.env["TMPDIR"] ?? "/tmp", "cimedic-snap-"));
    }
  } catch {
    return mismatch();
  }
  const dir = join(parent, "copy");
  const materialize = (): void => {
    mkdirSync(dir);
    chmodSync(dir, 0o700);
    cpSync(src, dir, { recursive: true, filter: (source) => skipGit(src, source) });
    chmodSync(dir, 0o700);
  };
  if (configuredRoot) {
    try {
      materialize();
    } catch {
      return { ...mismatch(), dir };
    }
  } else {
    materialize();
  }
  if (containsSymlink(dir)) return { ...mismatch(), dir };
  // The snapshot handed to execution must be exactly the Git tree. Empty
  // directories are not part of any Git tree, so they never reach the run.
  pruneEmptyDirs(dir);
  const checked = verifyWorkCopy(lockEntry, scenarioId, dir, role);
  if (checked.ok) freezeReadOnly(dir);
  return { ...checked, dir };
}
