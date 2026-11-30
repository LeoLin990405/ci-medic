// Fixtures for the intake cases: scratch copies of the repository where shipped fixtures,
// manifests and the lock may be changed (never the repository under test itself), helpers to
// edit and re-lock a manifest, the Git management-name equivalence rule of
// specs/intake-and-fixtures.md as an independent implementation, and the acceptance-command
// stand-ins under scripts/.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { copyWorkingTree } from "../gate.js";
import { jcs } from "../jcs.js";
import { sha256hex } from "./harness.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export const SCRIPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "scripts");

/** The acceptance-command stand-ins (each documents its arguments in its header). */
export const ACCEPT = {
  pass: "pass.mjs",
  failTap: "fail-tap.mjs",
  hang: "hang.mjs",
  printEnv: "print-env.mjs",
  writeSentinel: "write-sentinel.mjs",
  writeHost: "write-host.mjs",
  holdUntil: "hold-until.mjs",
  flaky: "flaky.mjs",
} as const;

/** A scratch copy of the working tree (C1 helper: no `.git`, `node_modules` linked). */
export function scratchRepo(dir: string): string {
  return copyWorkingTree(join(dir, "repo"));
}

/** `node <script> <args…>` as the argv of a manifest's acceptance command (absolute path: the command runs with the snapshot as cwd). */
export const nodeArgv = (repo: string, name: string, args: readonly string[] = []): string[] => ["node", join(repo, "tests/helpers/c7/scripts", name), ...args];

// ---------- manifest and lock editing (scratch copies only) ----------
export const manifestOf = (repo: string, fixture: string): string => join(repo, "fixtures", fixture, "cimedic.json");
export const lockOf = (repo: string): string => join(repo, "fixtures", "TRUSTED.lock");

export function readJson(path: string): Any {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function editManifest(repo: string, fixture: string, mutate: (manifest: Any) => void): void {
  const manifest = readJson(manifestOf(repo, fixture));
  mutate(manifest);
  writeJson(manifestOf(repo, fixture), manifest);
}

/** The lock entries of a scratch copy (the lock is JSON: an array, or an object with `fixtures`). */
export function lockEntries(repo: string): Any[] {
  const lock = readJson(lockOf(repo));
  const entries = Array.isArray(lock) ? lock : lock.fixtures ?? lock.entries;
  if (!Array.isArray(entries)) throw new Error("fixtures/TRUSTED.lock is not JSON with entries");
  return entries;
}

/** Rewrites `manifest_sha256` of `fixture` in the scratch lock, so a changed manifest is trusted again. */
export function relock(repo: string, fixture: string): void {
  const lockPath = lockOf(repo);
  const lock = readJson(lockPath);
  const entries = lockEntries(repo);
  const entry = entries.find((e) => e.name === fixture);
  if (!entry) throw new Error(`no lock entry for ${fixture}`);
  entry.manifest_sha256 = sha256hex(readFileSync(manifestOf(repo, fixture), "utf8"));
  writeJson(lockPath, lock);
}

/** Points the fixture's acceptance command at `argv` and re-locks the manifest. */
export function setAcceptanceArgv(repo: string, fixture: string, argv: string[]): void {
  editManifest(repo, fixture, (manifest) => {
    manifest.acceptance.argv = argv;
  });
  relock(repo, fixture);
}

/** Every `*.diff` file of a scenario's directory, relative to the fixture directory. */
export function patchFiles(repo: string, fixture: string, scenario: string): string[] {
  const root = join(repo, "fixtures", fixture, "scenarios", scenario);
  return listTree(root)
    .filter((entry) => entry.kind === "file" && entry.rel.endsWith(".diff"))
    .map((entry) => join(root, entry.rel))
    .sort();
}

export const approvedCommandsPath = (repo: string): string => join(repo, "fixtures", "APPROVED-COMMANDS.json");

/**
 * Adds approved acceptance commands for `fixture` to `fixtures/APPROVED-COMMANDS.json` of a
 * scratch copy, keeping the file's shape (an array, or an object holding the array). One entry
 * is written per candidate encoding of `argv_sha256` (the C7 text does not fix the encoding).
 */
export function approveCommands(repo: string, fixture: string, commandId: string, argv: string[], approval: string, shas: string[]): void {
  const path = approvedCommandsPath(repo);
  const entries = shas.map((sha) => ({ fixture, command_id: commandId, argv_sha256: sha, approval }));
  if (!existsSync(path)) {
    writeJson(path, entries);
    return;
  }
  const existing = readJson(path);
  if (Array.isArray(existing)) writeJson(path, [...existing, ...entries]);
  else {
    const key = Object.keys(existing).find((k) => Array.isArray(existing[k]));
    if (key) writeJson(path, { ...existing, [key]: [...existing[key], ...entries] });
    else writeJson(path, { ...existing, approved: entries });
  }
}

/** Removes every approval of `fixture` from the file (shape preserved). */
export function revokeCommands(repo: string, fixture: string, approval?: string): void {
  const path = approvedCommandsPath(repo);
  const existing = readJson(path);
  const strip = (list: Any[]): Any[] =>
    list.map((entry: Any) => (entry.fixture === fixture && approval ? { ...entry, approval } : entry)).filter((entry: Any) => entry.fixture !== fixture || Boolean(approval));
  if (Array.isArray(existing)) writeJson(path, strip(existing));
  else {
    const out = { ...existing };
    for (const key of Object.keys(out)) if (Array.isArray(out[key])) out[key] = strip(out[key]);
    writeJson(path, out);
  }
}

/** Candidate encodings of `argv_sha256` (C7 text: "sha256 of the argv"; the encoding is not fixed). */
export const argvShaCandidates = (argv: readonly string[]): string[] =>
  [...new Set([sha256hex(jcs([...argv])), sha256hex(JSON.stringify(argv)), sha256hex(argv.join("\n")), sha256hex(argv.join(" ")), sha256hex(argv.join("\0"))])];

/** Precheck lifecycle records: JSON lines of `<dataDir>/lifecycle/precheck-*.jsonl` (C7-INT-02 step 7). */
export function precheckRecords(dataDir: string): Any[] {
  const dir = join(dataDir, "lifecycle");
  if (!existsSync(dir)) return [];
  const records: Any[] = [];
  for (const file of readdirSync(dir).filter((name) => name.startsWith("precheck-") && name.endsWith(".jsonl")).sort()) {
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        // not a JSON line
      }
    }
  }
  return records;
}

/**
 * The exec count of C7-INT-02a: records whose kind is the one C6-TR-12 defines as "the leader
 * actually executed" (C6's name for it is `start`; a kind that only records the exec
 * notification is not counted).
 */
export const execCount = (records: Any[]): number => records.filter((record) => record?.kind === "start").length;

/** Records that state a release of the launcher (C6's `notified`, or a `signal`/`go` record). */
export const releaseCount = (records: Any[]): number => records.filter((record) => /^(notified|signal|go)$/.test(String(record?.kind))).length;

/** Writes a file under a scenario's overlay, creating directories as needed. */
export function putOverlayFile(repo: string, fixture: string, scenario: string, rel: string, content = ""): string {
  const path = join(repo, "fixtures", fixture, "scenarios", scenario, "overlay", ...rel.split("/"));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

// ---------- the Git management-name equivalence rule (independent implementation) ----------
const IGNORED = /[\u200C-\u200F\u202A-\u202E\u206A-\u206F\uFEFF]/g;

/** True when a single path component is the Git management directory under the equivalence rule. */
export function isGitManagementName(component: string): boolean {
  const folded = component.normalize("NFC").replace(IGNORED, "").replace(/[. ]+$/, "").toLowerCase();
  return folded === ".git" || component === "GIT~1";
}

/** Names the rule maps to `.git` (besides `.git` itself). */
export const GIT_ALIASES: Readonly<Record<string, string>> = {
  upper: ".GIT",
  mixed: ".Git",
  hfs: ".g\u200Cit",
  trailingDot: ".git.",
  ntfsShort: "GIT~1",
};

export interface TreeEntry {
  rel: string;
  kind: "file" | "dir" | "symlink" | "other";
}

/** Every entry under `root` (not following symlinks), with its kind. */
export function listTree(root: string, base = root, out: TreeEntry[] = []): TreeEntry[] {
  for (const name of readdirSync(root).sort()) {
    const abs = join(root, name);
    const rel = relative(base, abs).split("\\").join("/");
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) out.push({ rel, kind: "symlink" });
    else if (st.isDirectory()) {
      out.push({ rel, kind: "dir" });
      listTree(abs, base, out);
    } else if (st.isFile()) out.push({ rel, kind: "file" });
    else out.push({ rel, kind: "other" });
  }
  return out;
}

/** Independent check of a fixtures tree: no entry maps to `.git`, none is a symlink or special file. */
export function fixtureTreeProblems(fixturesRoot: string): string[] {
  const problems: string[] = [];
  for (const entry of listTree(fixturesRoot)) {
    for (const component of entry.rel.split("/")) {
      if (isGitManagementName(component)) problems.push(`git metadata not allowed: ${entry.rel}`);
    }
    if (entry.kind === "symlink") problems.push(`symlink not allowed: ${entry.rel}`);
    if (entry.kind === "other") problems.push(`special file not allowed: ${entry.rel}`);
  }
  return problems;
}

/** Realpaths of every entry of a directory tree (to check that nothing points outside it). */
export function realpathsOutside(root: string): string[] {
  const realRoot = realpathSync(root);
  return listTree(root)
    .map((entry) => realpathSync(join(root, entry.rel)))
    .filter((real) => real !== realRoot && !real.startsWith(`${realRoot}/`));
}

/** A `.git/config` whose `core.fsmonitor` runs a command writing `sentinel` (the fixture-borne hook of C7-FIX-02b). */
export const fsmonitorConfig = (sentinel: string, script: string): string =>
  ["[core]", `\tfsmonitor = "${process.execPath.replace(/"/g, '\\"')} "${script}" "${sentinel}"`, ""].join("\n");
