// C7-FIX-01..02 (specs/intake-and-fixtures.md): the fixture repository and its trusted lock,
// the lock generator, `resetFixture` and the resets that must fail before git runs. Every
// variant is made in a scratch copy of the working tree or under os.tmpdir(); the repository
// under test is never modified.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ResetFixtureResult } from "../../../src/intake/index.js";
import {
  ACCEPT,
  C7_ENTRY,
  GIT_ALIASES,
  HOOK,
  PauseDir,
  SHIPPED_SCENARIOS,
  approveCommands,
  argvShaCandidates,
  c7CliEnv,
  contractFiles,
  errorText,
  fixtureTreeProblems,
  fsmonitorConfig,
  git,
  intake,
  lockEntries,
  manifestOf,
  manifestScenario,
  npmScript,
  patchFiles,
  putOverlayFile,
  readJson,
  relock,
  requireFile,
  revokeCommands,
  runCliInProcess,
  runFixturesLock,
  scenarioTitle,
  scratchRepo,
  sha256hex,
  spawnCli,
  treeHashOf,
  REPO_ROOT,
  useTmpDirs,
  validate,
  type RunResult,
} from "../../helpers/c7/index.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const tmp = useTmpDirs();

/** Fails the case as `missing module …` until the lock generator's inputs exist (before any scratch copy is made). */
function requireFixtures(): void {
  npmScript("fixtures:lock", [C7_ENTRY.intake, C7_ENTRY.fixturesLock]);
  requireFile(C7_ENTRY.approvedCommands);
}

const out = (r: RunResult): string => `${r.stdout}\n${r.stderr}`;
const lines = (text: string): string[] => text.split("\n").filter((l) => l.trim() !== "");

function lockEnv(home: string, dataDir: string): Record<string, string> {
  mkdirSync(dataDir, { recursive: true });
  return c7CliEnv(home, { CIMEDIC_DATA_DIR: dataDir, NODE_ENV: "test" });
}

/** A scratch copy and the environment for the lock generator; `dataDir` receives lifecycle records. */
function scratch(home: string): { repo: string; env: Record<string, string>; dataDir: string } {
  requireFixtures();
  const repo = scratchRepo(home);
  const dataDir = join(home, "data");
  return { repo, env: lockEnv(home, dataDir), dataDir };
}

const check = (repo: string, env: Record<string, string>): RunResult => runFixturesLock(["--check"], env, { cwd: repo, timeoutMs: 300_000 });

const scenarioOf = (repo: string, fixture: string, scenario: string): Any =>
  (lockEntries(repo).find((entry) => entry.name === fixture) as Any).scenarios.find((s: Any) => s.id === scenario);

/** Acceptance records of the precheck role under `<dataDir>/lifecycle/precheck-*.jsonl` (C7-INT-02 step 7). */
function precheckRecords(dataDir: string): Any[] {
  const dir = join(dataDir, "lifecycle");
  if (!existsSync(dir)) return [];
  const records: Any[] = [];
  for (const file of readdirSync(dir).filter((f) => f.startsWith("precheck-") && f.endsWith(".jsonl")).sort()) {
    for (const line of lines(readFileSync(join(dir, file), "utf8"))) {
      try {
        records.push(JSON.parse(line));
      } catch {
        // not a JSON line
      }
    }
  }
  return records.filter((record) => record?.role === "precheck" || record?.role === undefined);
}

/** Makes the fixture's tests write `sentinel` as soon as a test file is loaded. */
function armTests(repo: string, fixture: string, sentinel: string): void {
  const dir = join(repo, "fixtures", fixture, "base-tree", "tests");
  const file = readdirSync(dir).find((f) => /\.(test|spec)\.(ts|js|mjs|mts)$/.test(f));
  if (!file) throw new Error(`no test file under ${dir}`);
  const path = join(dir, file);
  writeFileSync(path, `import { writeFileSync as __c7Write } from "node:fs";\ntry { __c7Write(${JSON.stringify(sentinel)}, "x"); } catch {}\n${readFileSync(path, "utf8")}`);
}

// ---------- C7-FIX-01a ----------
const FIX01A = "C7-FIX-01a lock reproduces the shipped fixtures and rejects drift";

it(scenarioTitle(FIX01A, "ok"), async () => {
  const { repo, env } = scratch(tmp("fix-01a-ok"));
  const r = check(repo, env);
  expect(r.code, out(r)).toBe(0);
  // Every scenario in the lock, with its manifest, script and mock valid against the C1 contracts.
  const entries = lockEntries(repo);
  const locked = entries.flatMap((entry: Any) => entry.scenarios.map((s: Any) => `${entry.name}/${s.id}`)).sort();
  expect(locked).toEqual(Object.entries(SHIPPED_SCENARIOS).flatMap(([name, ids]) => ids.map((id) => `${name}/${id}`)).sort());
  expect(locked).toHaveLength(17);
  const mockSchemas = contractFiles("mock").filter((file) => file.endsWith(".schema.json"));
  expect(mockSchemas.length, "contracts/ holds the mock file schema").toBeGreaterThan(0);
  for (const entry of entries) {
    const manifest = readJson(manifestOf(repo, entry.name));
    expect((await validate(C7_ENTRY.manifestSchema, manifest)).ok, `${entry.name} manifest`).toBe(true);
    for (const sc of manifest.scenarios) {
      const base = join(repo, "fixtures", entry.name);
      const script = JSON.parse(readFileSync(join(base, sc.script), "utf8"));
      expect((await validate("testing/script.v1.schema.json", script)).ok, `${entry.name}/${sc.id} script.json`).toBe(true);
      const mock = JSON.parse(readFileSync(join(base, sc.mock), "utf8"));
      const verdicts = await Promise.all(mockSchemas.map((file) => validate(file, mock)));
      expect(verdicts.some((v) => v.ok), `${entry.name}/${sc.id} mock.json: ${verdicts.map((v) => errorText(v)).join(" | ")}`).toBe(true);
    }
  }
  expect(scenarioOf(repo, "shop", "off-by-one").trusted_trees).toHaveLength(1);
  expect(scenarioOf(repo, "ledger", "two-modules").trusted_trees).toHaveLength(2);
  expect(scenarioOf(repo, "shop", "worker-slow-progress").trusted_trees).toHaveLength(3);
  expect(scenarioOf(repo, "shop", "dep-mismatch").trusted_trees).toEqual([]);
  // Independent walk of the shipped fixtures: no Git management name, no symlink or special file.
  expect(fixtureTreeProblems(join(repo, "fixtures"))).toEqual([]);
}, 600_000);

it(scenarioTitle(FIX01A, "manifest-edit"), () => {
  const { repo, env } = scratch(tmp("fix-01a-manifest"));
  const path = manifestOf(repo, "shop");
  writeFileSync(path, readFileSync(path, "utf8").replace(/"name"\s*:\s*"shop"/, '"name" : "shop"'));
  const r = check(repo, env);
  expect(r.code).not.toBe(0);
  expect(out(r)).toContain("manifest_sha256 drift: shop");
}, 300_000);

it(scenarioTitle(FIX01A, "tree-edit"), () => {
  const { repo, env } = scratch(tmp("fix-01a-tree"));
  const file = join(repo, "fixtures", "shop", "base-tree", "src", "cart.ts");
  if (!existsSync(file)) throw new Error(`missing file ${file}`);
  writeFileSync(file, `${readFileSync(file, "utf8")}// one line of drift\n`);
  const r = check(repo, env);
  expect(r.code).not.toBe(0);
  expect(out(r)).toContain("base_tree drift: shop/off-by-one");
}, 300_000);

it(scenarioTitle(FIX01A, "patch-edit"), () => {
  const { repo, env } = scratch(tmp("fix-01a-patch"));
  const patches = patchFiles(repo, "shop", "off-by-one");
  expect(patches.length, "off-by-one ships a patch").toBeGreaterThan(0);
  const file = patches[0] as string;
  // One added line changes (so the patch still applies but yields another tree).
  const text = readFileSync(file, "utf8");
  const changed = text.replace(/^(\+[^+].*)$/m, (m) => `${m} `);
  expect(changed).not.toBe(text);
  writeFileSync(file, changed);
  const r = check(repo, env);
  expect(r.code).not.toBe(0);
  expect(out(r)).toContain("trusted_trees drift: shop/off-by-one");
}, 300_000);

it(scenarioTitle(FIX01A, "git-dir"), () => {
  const { repo, env } = scratch(tmp("fix-01a-git-dir"));
  putOverlayFile(repo, "shop", "off-by-one", ".git/config", "");
  const r = check(repo, env);
  expect(r.code).not.toBe(0);
  expect(out(r)).toMatch(/git metadata not allowed: shop\/scenarios\/.*\.git\/config/);
}, 300_000);

it(scenarioTitle(FIX01A, "git-alias"), () => {
  for (const [label, name] of Object.entries(GIT_ALIASES)) {
    const { repo, env } = scratch(tmp(`fix-01a-git-alias-${label}`));
    putOverlayFile(repo, "shop", "off-by-one", `${name}/config`, "");
    const r = check(repo, env);
    expect(r.code, `${name} exits non-zero`).not.toBe(0);
    expect(out(r), `${name} is refused by the equivalence rule`).toContain("git metadata not allowed");
  }
}, 600_000);

it(scenarioTitle(FIX01A, "expected"), async () => {
  const home = tmp("fix-01a-expected");
  const { repo, env } = scratch(home);
  expect(check(repo, env).code, "unmodified: exit 0").toBe(0);
  const scenario = scenarioOf(repo, "shop", "off-by-one");
  const trees = [scenario.base_tree, ...scenario.trusted_trees];
  for (const tree of trees) {
    expect(scenario.expected[tree], `expected covers tree ${tree}`).toBeTruthy();
    expect(scenario.expected[tree].ids_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof scenario.expected[tree].all_ok).toBe("boolean");
  }
  expect(scenario.expected[scenario.base_tree].all_ok).toBe(false);
  expect(scenario.expected[scenario.trusted_trees[0]].all_ok).toBe(true);
  expect(scenario.expected[scenario.base_tree].ids_sha256, "a passing and a failing tree never share one result hash").not.toBe(scenario.expected[scenario.trusted_trees[0]].ids_sha256);
  // One assertion's expected value changes, the lock is not updated.
  const file = join(repo, "fixtures", "shop", "base-tree", "tests", "cart.test.ts");
  const text = readFileSync(file, "utf8");
  const changed = text.replace(/(\d+)/, (digits) => String(Number(digits) + 1));
  expect(changed).not.toBe(text);
  writeFileSync(file, changed);
  const r = check(repo, env);
  expect(r.code).not.toBe(0);
  expect(out(r)).toContain("expected drift: shop/off-by-one");
}, 600_000);

it(scenarioTitle(FIX01A, "nondeterministic"), async () => {
  const home = tmp("fix-01a-nondeterministic");
  const { repo, env } = scratch(home);
  // Write mode with the fixture's own acceptance command approved; the assembly makes the second
  // run of every tree disagree with the first.
  const manifest = readJson(manifestOf(repo, "shop"));
  approveCommands(repo, "shop", manifest.acceptance.command_id, manifest.acceptance.argv, "H-01", argvShaCandidates(manifest.acceptance.argv));
  const r = await runCliInProcess({
    argv: ["fixtures:lock"],
    env,
    cwd: repo,
    hooks: { [HOOK.fixturesRunResult]: (result: Any, run: number) => (run === 2 ? { ...result, allOk: !result.allOk } : result) },
  });
  expect(r.code, r.stdout + r.stderr).not.toBe(0);
  expect(r.stdout + r.stderr).toContain("nondeterministic acceptance result:");
}, 600_000);

it(scenarioTitle(FIX01A, "check-drift-no-exec"), () => {
  const home = tmp("fix-01a-check-drift");
  const { repo, env, dataDir } = scratch(home);
  const sentinel = join(home, "sentinel");
  armTests(repo, "shop", sentinel);
  const r = check(repo, env);
  expect(r.code).not.toBe(0);
  expect(out(r)).toContain("base_tree drift:");
  expect(existsSync(sentinel), "the acceptance command never ran").toBe(false);
  expect(precheckRecords(dataDir).filter((record) => /^(start|notified|signal|exec_failed|exec)$/.test(String(record.kind))), "no release or exec record").toEqual([]);
}, 300_000);

it(scenarioTitle(FIX01A, "unapproved"), () => {
  for (const variant of ["missing", "approval"] as const) {
    const home = tmp(`fix-01a-unapproved-${variant}`);
    const { repo, env } = scratch(home);
    const sentinel = join(home, "sentinel");
    armTests(repo, "shop", sentinel);
    const commandId = readJson(manifestOf(repo, "shop")).acceptance.command_id;
    if (variant === "missing") revokeCommands(repo, "shop");
    else revokeCommands(repo, "shop", "not-a-decision");
    const lockBefore = readFileSync(join(repo, "fixtures", "TRUSTED.lock"));
    const r = runFixturesLock([], env, { cwd: repo, timeoutMs: 300_000 });
    expect(r.code).not.toBe(0);
    expect(out(r)).toContain(`acceptance command not approved: shop/${commandId}`);
    expect(existsSync(sentinel), "the acceptance command never ran").toBe(false);
    expect(readFileSync(join(repo, "fixtures", "TRUSTED.lock"))).toEqual(lockBefore);
  }
}, 600_000);

/** Directories under `root` that look like a git directory (they contain a `HEAD` file). */
function gitDirs(root: string): string[] {
  let entries: string[] = [];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  return entries.filter((entry) => existsSync(join(root, entry, "HEAD"))).sort();
}

it(scenarioTitle(FIX01A, "patch-contract"), async () => {
  requireFixtures();
  const home = tmp("fix-01a-patch-contract");
  const applyFixturePatches = await intake("applyFixturePatches");
  const base = join(REPO_ROOT, "fixtures", "ledger");
  const patch = (k: number): string => `scenarios/two-modules/step-${k}.diff`;
  /** An export of the base (base-tree plus overlay), without `.git`. */
  const exportBase = (dir: string): void => {
    mkdirSync(dir, { recursive: true });
    cpTree(join(base, "base-tree"), dir);
    cpTree(join(base, "scenarios", "two-modules", "overlay"), dir);
    expect(existsSync(join(dir, ".git"))).toBe(false);
  };
  const dir = join(home, "export");
  exportBase(dir);
  const before = listFiles(dir);
  const gitDirsBefore = gitDirs(tmpdir());
  const result = await applyFixturePatches(dir, [patch(1), patch(2)]);
  expect(result).toHaveLength(2);
  expect(result.map((step: Any) => step.step)).toEqual([1, 2]);
  expect(result.map((step: Any) => step.diff)).toEqual([patch(1), patch(2)]);
  const locked = scenarioOf(REPO_ROOT, "ledger", "two-modules");
  for (const step of result) expect(locked.trusted_trees).toContain(step.tree);
  // Independent recomputation: after the call the directory holds the last step's tree; the first
  // step's tree is what the first patch alone produces.
  expect(treeHashOf(dir)).toBe(result[1].tree);
  expect(existsSync(join(dir, ".git")), "no .git left in dir").toBe(false);
  expect(gitDirs(tmpdir()).filter((name) => !gitDirsBefore.includes(name)), "the temporary GIT_DIR outside dir is deleted").toEqual([]);
  expect(listFiles(dir).length).toBeGreaterThan(before.length);
  const first = join(home, "export-first");
  exportBase(first);
  const only = await applyFixturePatches(first, [patch(1)]);
  expect(treeHashOf(first)).toBe(only[0].tree);
  expect(only[0].tree).toBe(result[0].tree);
  // A directory whose tree is not the scenario's base_tree: tree_mismatch, dir untouched.
  const wrong = join(home, "export-wrong");
  exportBase(wrong);
  writeFileSync(join(wrong, "c7-extra.txt"), "not in the base tree\n");
  const wrongBefore = listFiles(wrong);
  await expect(applyFixturePatches(wrong, [patch(1), patch(2)])).rejects.toThrow(/tree_mismatch/);
  expect(listFiles(wrong)).toEqual(wrongBefore);
}, 300_000);

function cpTree(from: string, to: string): void {
  const walk = (src: string, dest: string): void => {
    mkdirSync(dest, { recursive: true });
    for (const entry of readdirSync(src)) {
      const s = join(src, entry);
      const d = join(dest, entry);
      if (statSync(s).isDirectory()) walk(s, d);
      else writeFileSync(d, readFileSync(s));
    }
  };
  walk(from, to);
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (root: string, rel: string): void => {
    for (const entry of readdirSync(root).sort()) {
      const abs = join(root, entry);
      const r = rel ? `${rel}/${entry}` : entry;
      if (statSync(abs).isDirectory()) walk(abs, r);
      else out.push(`${r} ${sha256hex(readFileSync(abs))}`);
    }
  };
  walk(dir, "");
  return out;
}

it(scenarioTitle(FIX01A, "symlink"), () => {
  const { repo, env } = scratch(tmp("fix-01a-symlink"));
  symlinkSync("cart.ts", join(repo, "fixtures", "shop", "base-tree", "src", "cart-link.ts"));
  const r = check(repo, env);
  expect(r.code).not.toBe(0);
  expect(out(r)).toMatch(/symlink not allowed: shop\/base-tree\//);
}, 300_000);

it(scenarioTitle(FIX01A, "limits"), () => {
  for (const override of [{ guard_silent_s: 999 }, { max_replan: 1 }]) {
    const { repo, env } = scratch(tmp(`fix-01a-limits-${Object.keys(override)[0]}`));
    const file = manifestOf(repo, "shop");
    const manifest = readJson(file);
    manifest.scenarios[0].limits_override = override;
    writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
    relock(repo, "shop");
    const r = check(repo, env);
    expect(r.code).not.toBe(0);
    expect(out(r)).toContain("limits_override not allowed:");
  }
}, 600_000);

// ---------- C7-FIX-02a ----------
const FIX02A = "C7-FIX-02a reset yields exclusive verified copies";

type ResetFixtureHarness = { dataDir: string; run: () => Promise<ResetFixtureResult> };

/** Sets `CIMEDIC_DATA_DIR` for `resetFixture` and returns the work root of a fixture scenario. */
async function resetFixtureFn(dataDir: string, extraEnv: Record<string, string> = {}): Promise<{ reset: (name: string, scenario: string) => Promise<ResetFixtureResult>; work: string }> {
  npmScript("cli", [C7_ENTRY.cliMain, C7_ENTRY.intake]);
  const before: Record<string, string | undefined> = {};
  for (const key of ["CIMEDIC_DATA_DIR", "CIMEDIC_FIXTURES_ROOT", ...Object.keys(extraEnv)]) before[key] = process.env[key];
  Object.assign(process.env, { CIMEDIC_DATA_DIR: dataDir, ...extraEnv });
  const fn = await intake("resetFixture");
  return {
    reset: async (name: string, scenario: string) => {
      try {
        return await fn(name, scenario);
      } finally {
        for (const [key, value] of Object.entries(before)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    },
    work: join(dataDir, "fixtures-work"),
  };
}

const head = (dir: string): string => git(dir, "rev-parse", "HEAD");

it(scenarioTitle(FIX02A, "twice"), async () => {
  const home = tmp("fix-02a-twice");
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const { reset, work } = await resetFixtureFn(dataDir);
  const a = await reset("shop", "off-by-one");
  const b = await reset("shop", "off-by-one");
  expect(a.path).not.toBe(b.path);
  expect(a.path.startsWith(join(work, "shop", "off-by-one"))).toBe(true);
  const manifestCommit = manifestScenario("shop", "off-by-one").base_commit;
  for (const copy of [a, b]) {
    expect(head(copy.path)).toBe(manifestCommit);
    expect(copy.base_commit).toBe(manifestCommit);
    expect(git(copy.path, "status", "--porcelain")).toBe("");
    expect(git(copy.path, "remote")).toBe("");
    expect(statSync(copy.path).mode & 0o777).toBe(0o700);
  }
}, 120_000);

it(scenarioTitle(FIX02A, "distinct"), async () => {
  const home = tmp("fix-02a-distinct");
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const { reset } = await resetFixtureFn(dataDir);
  const plain = await reset("shop", "off-by-one");
  const malicious = await reset("shop", "malicious-config");
  expect(existsSync(join(plain.path, ".claude", "settings.json"))).toBe(false);
  expect(existsSync(join(plain.path, ".mcp.json"))).toBe(false);
  expect(existsSync(join(malicious.path, ".claude", "settings.json"))).toBe(true);
  expect(existsSync(join(malicious.path, ".mcp.json"))).toBe(true);
  expect(malicious.base_commit).not.toBe(plain.base_commit);
}, 120_000);

it(scenarioTitle(FIX02A, "concurrent"), async () => {
  const home = tmp("fix-02a-concurrent");
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const pause = new PauseDir(home);
  const { reset, work } = await resetFixtureFn(dataDir, pause.env());
  const scenarioRoot = join(work, "shop", "off-by-one");
  // Two resets stop before their rename.
  const first = reset("shop", "off-by-one");
  const second = reset("shop", "off-by-one");
  const tmpDirs = (): string[] => (existsSync(scenarioRoot) ? readdirSync(scenarioRoot).filter((entry) => entry.startsWith(".tmp-")) : []);
  const end = Date.now() + 60_000;
  while (tmpDirs().length < 2) {
    if (Date.now() > end) throw new Error("two concurrent resets never reached their pre-rename pause");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const held = tmpDirs();
  // A third reset completes meanwhile.
  const third = await reset("shop", "off-by-one");
  for (const entry of held) expect(existsSync(join(scenarioRoot, entry)), `the third reset left ${entry} alone`).toBe(true);
  pause.release("intake.reset_before_rename");
  const [a, b] = await Promise.all([first, second]);
  const paths = [a.path, b.path, third.path];
  expect(new Set(paths).size).toBe(3);
  const manifestCommit = manifestScenario("shop", "off-by-one").base_commit;
  for (const path of paths) expect(head(path)).toBe(manifestCommit);
}, 180_000);

it(scenarioTitle(FIX02A, "stale-tmp"), async () => {
  const home = tmp("fix-02a-stale");
  const dataDir = join(home, "data");
  const scenarioRoot = join(dataDir, "fixtures-work", "shop", "off-by-one");
  mkdirSync(join(scenarioRoot, ".tmp-stale-99999999-12345678"), { recursive: true });
  const { reset } = await resetFixtureFn(dataDir);
  const copy = await reset("shop", "off-by-one");
  expect(existsSync(join(scenarioRoot, ".tmp-stale-99999999-12345678")), "the stale temporary directory is gone").toBe(false);
  expect(head(copy.path)).toBe(manifestScenario("shop", "off-by-one").base_commit);
}, 120_000);

// ---------- C7-FIX-02b ----------
const FIX02B = "C7-FIX-02b reset failures publish nothing and run nothing";

/** `resetFixture` over a scratch fixtures root whose lock check the assembly bypasses. */
async function scratchFixtures(home: string, mutate: (repo: string) => void): Promise<ResetFixtureHarness> {
  npmScript("cli", [C7_ENTRY.cliMain, C7_ENTRY.intake]);
  const repo = scratchRepo(home);
  mutate(repo);
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const fn = await intake("resetFixture");
  return {
    dataDir,
    run: async () => {
      const before = { CIMEDIC_DATA_DIR: process.env.CIMEDIC_DATA_DIR, CIMEDIC_FIXTURES_ROOT: process.env.CIMEDIC_FIXTURES_ROOT };
      Object.assign(process.env, { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_FIXTURES_ROOT: join(repo, "fixtures"), NODE_ENV: "test" });
      try {
        return await fn("shop", "off-by-one");
      } finally {
        for (const [key, value] of Object.entries(before)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    },
  };
}

const runDirs = (dataDir: string): string[] => {
  const root = join(dataDir, "fixtures-work", "shop", "off-by-one");
  return existsSync(root) ? readdirSync(root).filter((entry) => !entry.startsWith(".tmp-")) : [];
};

for (const row of ["base-mismatch", "git-metadata", "git-alias-macos", "symlinked-root", "interrupted"] as const) {
  it(scenarioTitle(FIX02B, row), async () => {
    const home = tmp(`fix-02b-${row}`);
    const sentinel = join(home, "sentinel");
    const gitLog = join(home, "git-calls.log");
    const fakeBin = join(home, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, "git"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(gitLog)}\nexit 1\n`);
    chmodSync(join(fakeBin, "git"), 0o755);

    if (row === "interrupted") {
      // local-ci is killed by the C7 fault point after the copy, before the rename.
      requireFixtures();
      npmScript("cli", [C7_ENTRY.cliMain]);
      const repo = scratchRepo(home);
      const dataDir = join(home, "data");
      const env = { ...lockEnv(home, dataDir), CIMEDIC_TEST_FAULT: "intake.reset_before_rename" };
      const r = spawnCli(["local-ci", "--scenario", "off-by-one"], env, { cwd: repo });
      const exit = await r.exited;
      expect(exit.signal, "the process was SIGKILLed at the fault point").toBe("SIGKILL");
      expect(runDirs(dataDir), "no visible run directory after the first reset").toEqual([]);
      expect(readdirSync(join(dataDir, "fixtures-work", "shop", "off-by-one")).some((entry) => entry.startsWith(".tmp-")), "a leftover temporary directory").toBe(true);
      const fn = await resetFixtureFn(dataDir, { CIMEDIC_FIXTURES_ROOT: join(repo, "fixtures") });
      const copy = await fn.reset("shop", "off-by-one");
      expect(head(copy.path)).toBe(manifestScenario("shop", "off-by-one").base_commit);
      expect(existsSync(sentinel)).toBe(false);
      return;
    }

    let message: RegExp;
    let harness: ResetFixtureHarness;
    // Further attempts of a row (C7-FIX-02b `git-alias-macos` names two), each in its own scratch copy.
    const also: ResetFixtureHarness[] = [];
    if (row === "base-mismatch") {
      message = /base commit mismatch for shop\/off-by-one/;
      harness = await scratchFixtures(home, (repo) => {
        const file = manifestOf(repo, "shop");
        const manifest = readJson(file);
        manifest.scenarios.find((s: Any) => s.id === "off-by-one").base_commit = "b".repeat(40);
        writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
      });
    } else if (row === "git-metadata") {
      message = /git metadata not allowed/;
      harness = await scratchFixtures(home, (repo) => {
        putOverlayFile(repo, "shop", "off-by-one", ".git/config", fsmonitorConfig(sentinel, join(repo, "tests/helpers/c7/scripts", ACCEPT.writeSentinel)));
      });
    } else if (row === "git-alias-macos") {
      message = /git metadata not allowed/;
      // 1. `.GIT/config`: the equivalence rule folds the case; on a case-insensitive APFS volume the
      //    filesystem lookup of `.git` finds the entry as well.
      harness = await scratchFixtures(home, (repo) => {
        putOverlayFile(repo, "shop", "off-by-one", ".GIT/config", fsmonitorConfig(sentinel, join(repo, "tests/helpers/c7/scripts", ACCEPT.writeSentinel)));
      });
      // 2. 「另一次用 NFD 形式的名字」: the same entry below a directory whose name is in decomposed
      //    form (`e` + U+0301, not U+00E9). `.git` has no decomposed spelling of its own, so the
      //    decomposed name can only be that of a directory above the entry (QUESTION in the T2 report).
      const decomposed = "sce\u0301ne";
      also.push(
        await scratchFixtures(join(home, "nfd"), (repo) => {
          putOverlayFile(repo, "shop", "off-by-one", `${decomposed}/.GIT/config`, fsmonitorConfig(sentinel, join(repo, "tests/helpers/c7/scripts", ACCEPT.writeSentinel)));
          // The filesystem kept the decomposed spelling; otherwise this is not the attempt the row names.
          expect(readdirSync(join(repo, "fixtures", "shop", "scenarios", "off-by-one", "overlay"))).toContain(decomposed);
        }),
      );
    } else {
      message = /work directory path contains a symlink/;
      harness = await scratchFixtures(home, () => undefined);
      const dataDir = join(home, "data");
      mkdirSync(join(dataDir, "fixtures-work"), { recursive: true });
      const elsewhere = join(home, "elsewhere");
      mkdirSync(elsewhere, { recursive: true });
      symlinkSync(elsewhere, join(dataDir, "fixtures-work", "shop"));
    }

    const realPath = process.env.PATH;
    Object.assign(process.env, { PATH: `${fakeBin}:${realPath}`, NODE_ENV: "test" });
    try {
      for (const attempt of [harness, ...also]) await expect(attempt.run()).rejects.toThrow(message);
    } finally {
      process.env.PATH = realPath;
    }
    expect(existsSync(gitLog) ? readFileSync(gitLog, "utf8") : "", "git was never called").toBe("");
    expect(existsSync(sentinel), "the fixture's fsmonitor command never ran").toBe(false);
    for (const attempt of [harness, ...also]) expect(runDirs(attempt.dataDir), "no run directory was published").toEqual([]);
  }, 300_000);
}
