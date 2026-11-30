// Start-up scenarios with exit code 78 (C5-CTX-02b, C5-SCR-02a, C5-FAC-01a [bad-script]). The host
// (`src/main.ts`) is started through `npm start`, never imported, so the start-up order is the real
// one. C1-CFG-01 accepts exactly its key table, so a fault is never injected through an invented
// configuration key: scripts come from a temporary file (CIMEDIC_SCRIPT_PATH) and a broken prompt
// resource or fixture is produced in a copy of the working tree under os.tmpdir().
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { aHostEnv, aManifest, COMMIT_A, lockExpected, someTokens, type EnvTokens } from "../builders.js";
import { copyWorkingTree } from "../gate.js";
import { sha256hex } from "../jcs.js";
import { run, type RunResult } from "../proc.js";
import { REPO_ROOT } from "../repo.js";
import { requireHost } from "./entries.js";
import { reasoningModule } from "./entries.js";
import { tmpDir } from "./harness.js";

const FIRST_FIXED_SENTENCE = "You only propose decisions; you cannot execute anything.";

/** A valid host environment (C1-CFG-01a GIVEN): scripted provider, three tokens, DATABASE_URL. */
export function hostEnv(o: { scriptPath?: string | null; provider?: string; tokens?: EnvTokens; extra?: Record<string, string> } = {}): Record<string, string> {
  const env = aHostEnv(o.scriptPath ?? "unused-script.json", o.tokens ?? someTokens("c5"), {
    CIMEDIC_LLM_PROVIDER: o.provider ?? "scripted",
    ...(o.extra ?? {}),
  }) as Record<string, string>;
  if (o.scriptPath === null || o.scriptPath === undefined) delete env.CIMEDIC_SCRIPT_PATH;
  return env;
}

function requireStartScript(cwd: string): void {
  requireHost();
  const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { scripts?: Record<string, string> };
  if (!pkg.scripts?.start) throw new Error("missing module package.json scripts.start");
}

/** `npm --silent start` in `cwd` with exactly `env` (plus a scratch HOME for npm). */
export function startHostIn(cwd: string, env: Record<string, string>, timeoutMs = 60_000): RunResult {
  requireStartScript(cwd);
  return run("npm", ["--silent", "start"], { cwd, env: { HOME: tmpDir("home"), npm_config_update_notifier: "false", ...env }, timeoutMs });
}

/** Starts the host from the repository under test; nothing in the repository is modified. */
export const startHost = (env: Record<string, string>, timeoutMs = 60_000): RunResult => startHostIn(REPO_ROOT, env, timeoutMs);

/** A copy of the working tree (no .git / node_modules / reports; node_modules linked) that a test may break. */
export function treeCopy(label = "tree"): string {
  const dir = join(tmpDir(label), "repo");
  copyWorkingTree(dir);
  return dir;
}

function walk(root: string, skip: RegExp, out: string[] = []): string[] {
  if (!existsSync(root)) return out;
  for (const name of readdirSync(root)) {
    const abs = join(root, name);
    if (skip.test(abs)) continue;
    if (statSync(abs).isDirectory()) walk(abs, skip, out);
    else out.push(abs);
  }
  return out;
}

/**
 * The prompt resource files of a tree: files outside tests/docs/node_modules that carry the first
 * fixed sentence of C5-CTX-02 (the system prompt must contain it verbatim) and a `prompt_version:` line.
 */
export function findPromptResources(tree: string): string[] {
  const files = walk(tree, /\/node_modules(\/|$)|\/\.git(\/|$)|\/tests(\/|$)|\/docs(\/|$)|\/reports(\/|$)/);
  return files.filter((abs) => {
    let text: string;
    try {
      if (statSync(abs).size > 2_000_000) return false;
      text = readFileSync(abs, "utf8");
    } catch {
      return false;
    }
    return text.includes(FIRST_FIXED_SENTENCE) && /^prompt_version:\s*p\d{1,4}\s*$/m.test(text);
  });
}

/** C5-CTX-02b: the prompt resource file is deleted, or its version reads `v1`. */
export function breakPromptResource(tree: string, mode: "missing" | "bad-version"): string[] {
  const files = findPromptResources(tree);
  for (const abs of mode === "missing" ? files : []) rmSync(abs);
  for (const abs of mode === "bad-version" ? files : []) {
    writeFileSync(abs, readFileSync(abs, "utf8").replace(/^(prompt_version:\s*)p\d{1,4}(\s*)$/m, "$1v1$2"));
  }
  return files.map((abs) => relative(tree, abs));
}

export interface FixtureSeed {
  name: string;
  scenario: string;
  /** The script.v1 value the scenario's `script` file receives. */
  script: unknown;
  /** `manifest`: write manifest bytes whose sha256 differs from the lock entry; `script`: leave the script file invalid. */
  tamper?: "manifest" | "script" | "none";
  /** Raw text of the script file (overrides `script`), for an invalid script. */
  scriptText?: string;
}

/** Lock entries as C1-CON-15 names them (C1's builder `aLockEntry` for the fields). */
export interface LockEntryShape {
  name: string;
  manifest_sha256: string;
  scenarios: Array<Record<string, unknown>>;
}

/** Reads `fixtures/TRUSTED.lock` and returns `{ text, entries }`; `entries` is the array to append to. */
export function readLock(tree: string): { path: string; text: string; entries: LockEntryShape[]; doc: unknown } {
  const path = join(tree, "fixtures", "TRUSTED.lock");
  const text = existsSync(path) ? readFileSync(path, "utf8") : '{"entries":[]}';
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    doc = [];
  }
  const entries = Array.isArray(doc)
    ? (doc as LockEntryShape[])
    : Object.values((doc as Record<string, unknown>) ?? {}).find(Array.isArray) as LockEntryShape[] | undefined;
  return { path, text, entries: entries ?? [], doc };
}

function writeLock(lock: ReturnType<typeof readLock>, entries: LockEntryShape[]): void {
  const doc = Array.isArray(lock.doc) ? entries : { ...((lock.doc as Record<string, unknown>) ?? {}), entries };
  mkdirSync(join(lock.path, ".."), { recursive: true });
  writeFileSync(lock.path, `${JSON.stringify(doc, null, 2)}\n`);
}

/**
 * Adds fixture `name` with scenario `scenario` to the tree's `fixtures/` and to `TRUSTED.lock`
 * (manifest sha256 bound), optionally tampering one of the two (C5-SCR-02a [lock-mismatch],
 * [lock-bad-script]). Returns the scenario id and the relative script path.
 */
export function seedFixture(tree: string, seed: FixtureSeed): { scenario: string; scriptRel: string; manifestPath: string; scriptPath: string } {
  const scriptRel = `scripts/${seed.scenario}.json`;
  const manifest = aManifest(seed.name);
  manifest.scenarios[0] = { ...manifest.scenarios[0], id: seed.scenario, script: scriptRel, mock: `mocks/${seed.scenario}.json` };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestPath = join(tree, "fixtures", seed.name, "cimedic.json");
  const scriptPath = join(tree, "fixtures", seed.name, scriptRel);
  mkdirSync(join(manifestPath, ".."), { recursive: true });
  mkdirSync(join(scriptPath, ".."), { recursive: true });
  const lock = readLock(tree);
  const entry: LockEntryShape = {
    name: seed.name,
    manifest_sha256: sha256hex(Buffer.from(manifestText, "utf8")),
    scenarios: [{
      id: seed.scenario,
      base_commit: COMMIT_A,
      base_tree: "d".repeat(40),
      trusted_trees: [],
      expected: lockExpected("d".repeat(40), []),
    }],
  };
  const existing = lock.entries.findIndex((e) => e?.name === seed.name);
  if (existing >= 0) lock.entries[existing] = entry;
  else lock.entries.push(entry);
  writeLock(lock, lock.entries);
  if (seed.tamper === "manifest") {
    const other = { ...manifest, description: "tampered after locking" };
    writeFileSync(manifestPath, `${JSON.stringify(other, null, 2)}\n`);
  } else writeFileSync(manifestPath, manifestText);
  writeFileSync(scriptPath, seed.scriptText ?? `${JSON.stringify(seed.script, null, 2)}\n`);
  mkdirSync(join(tree, "fixtures", seed.name, "mocks"), { recursive: true });
  writeFileSync(join(tree, "fixtures", seed.name, `mocks/${seed.scenario}.json`), `${JSON.stringify({ mode: "noop" })}\n`);
  return { scenario: seed.scenario, scriptRel, manifestPath, scriptPath };
}

/** A file-backed trusted-lock reader bound to an isolated test fixture repository. */
export async function trustedLockForTree(tree: string): Promise<unknown> {
  const mod = await reasoningModule();
  const createReader = mod["createFileTrustedLockReader"];
  if (typeof createReader !== "function") throw new Error("missing export createFileTrustedLockReader");
  return (createReader as (fixturesRoot: string, repoRoot: string) => unknown)(join(tree, "fixtures"), tree);
}

/**
 * True when `text` contains an absolute file-system path (start-up output shows real paths as
 * `<path>`). JSON paths such as `/phases/classify/0/steps` are not file paths and are allowed.
 */
export const hasAbsoluteFilePath = (text: string): boolean =>
  /(^|[\s"'(=:])\/(Users|private|tmp|var|home|etc|opt|usr|Volumes)\//.test(text) || /[A-Z]:\\/.test(text);
export const hasStack = (text: string): boolean => /\n\s+at\s+\S+/.test(text) || /\.(ts|js|mjs):\d+:\d+/.test(text);
/** The scratch tree's own paths must not leak into start-up output either. */
export function leaksPath(text: string, tree: string): boolean {
  return text.includes(tree) || text.includes(REPO_ROOT);
}
