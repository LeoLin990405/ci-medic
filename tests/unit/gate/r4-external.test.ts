// R4-05 / R4-06: formal baseline, keys, delivery needs, supervisor, symlink specs.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { git } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { serializeExternalGate } from "./external-suite-lock.js";

serializeExternalGate();
const tmp = useTmpDirs();
const SCENARIO = "probe";

function row() {
  return { scenario: SCENARIO, argv: ["node", "check.js"], needs: [] as string[], timeout_s: 30 };
}

it("refuses a non-git formal external run even when a manifest was injected", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: () => { status: number; stdout: string } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const repo = tmp("r4-ext-nongit");
  let spawned = false;
  const result = runExternal({
    formal: true,
    scenario: SCENARIO,
    modeExternal: true,
    sha: "e".repeat(40),
    repo,
    runner: repo,
    id: "run-nongit",
    mainManifest: [row()],
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn() {
      spawned = true;
      return { status: 0, stdout: "" };
    },
  });
  expect(spawned).toBe(false);
  expect(result.ok).toBe(false);
  expect(result.lines.join("\n")).toMatch(/external baseline|external sha unresolved|not a git/);
});

it("loads the formal manifest from the runner main and fails closed when that read fails", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[], opts: { input: string }) => { status: number; stdout: string; scope_empty?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const runner = tmp("r4-ext-runner");
  git(runner, "init", "--quiet", "-b", "main");
  mkdirSync(join(runner, "gate"), { recursive: true });
  writeFileSync(join(runner, "gate/external.json"), `${JSON.stringify({ scenarios: [row()] })}\n`);
  writeFileSync(join(runner, "docs.md"), "#### Scenario: probe\n\nMODE: external\n");
  git(runner, "add", "-A");
  git(runner, "commit", "--quiet", "-m", "runner");
  const sha = git(runner, "rev-parse", "HEAD");
  let spawned = false;
  const ok = runExternal({
    formal: true,
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo: runner,
    runner,
    id: "run-formal",
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn() {
      spawned = true;
      return { status: 0, stdout: "", scope_empty: true, scope: true };
    },
  });
  expect(ok.ok, ok.lines.join("\n")).toBe(true);
  expect(spawned).toBe(true);

  const broken = tmp("r4-ext-broken");
  git(broken, "init", "--quiet", "-b", "side");
  writeFileSync(join(broken, "keep.txt"), "x\n");
  git(broken, "add", "-A");
  git(broken, "commit", "--quiet", "-m", "side");
  const side = git(broken, "rev-parse", "HEAD");
  let brokenSpawn = false;
  const failed = runExternal({
    formal: true,
    scenario: SCENARIO,
    modeExternal: true,
    sha: side,
    repo: broken,
    runner: broken,
    id: "run-broken",
    mainManifest: [row()],
    candidateManifest: [],
    surfaceApproved: true,
  }, {
    spawn() {
      brokenSpawn = true;
      return { status: 0, stdout: "" };
    },
  });
  expect(brokenSpawn).toBe(false);
  expect(failed.ok).toBe(false);
  expect(failed.lines.join("\n")).toMatch(/external baseline|external diff failed/);
});

it("redacts key values and rejects a need outside the frozen vocabulary", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[], opts: { input: string }) => { status: number; stdout: string; stderr?: string; scope_empty?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const repo = tmp("r4-ext-key");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "marker.txt"), "clean\n");
  git(repo, "add", "marker.txt");
  git(repo, "commit", "--quiet", "-m", "clean");
  const sha = git(repo, "rev-parse", "HEAD");
  const secret = "SUPERSECRETVALUE99";
  const runner = join(repo, "runner-private");
  mkdirSync(runner);
  const keyed = runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner,
    id: "run-key",
    keys: { TOKEN: secret },
    mainManifest: [{ scenario: SCENARIO, argv: ["node", "check.js"], needs: ["key:TOKEN"], timeout_s: 30 }],
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn() {
      return { status: 0, stdout: `see ${secret}\n`, stderr: secret, scope_empty: true };
    },
  });
  const text = keyed.lines.join("\n");
  expect(text).not.toContain(secret);
  expect(text).toContain("[REDACTED:known_secret]");

  let spawned = false;
  const unknown = runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner,
    id: "run-need",
    mainManifest: [{ scenario: SCENARIO, argv: ["node", "check.js"], needs: ["delivery"], timeout_s: 30 }],
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn() {
      spawned = true;
      return { status: 0, stdout: "" };
    },
  });
  expect(spawned).toBe(false);
  expect(unknown.ok).toBe(false);
  expect(unknown.lines.join("\n")).toMatch(/external need/);
});

it("sweeps an escaped process group before it reports an empty scope", async () => {
  const executePayload = await importOrFail<
    (payload: {
      argv: string[];
      timeoutMs?: number;
      marker?: string;
      list?: () => Array<{ pid: number; marker?: string }>;
    }, spawn?: (cmd: string, args: string[], opts: { detached?: boolean; timeout?: number }) => { status: number | null; pid?: number; error?: { code?: string } }) => {
      status: number | null;
      scope_empty?: boolean;
      groupAlive?: boolean;
    }
  >("gate/driver/external-exec.mjs", "executePayload");
  let detached = false;
  let killed = false;
  const ok = executePayload({
    argv: ["true"],
    timeoutMs: 1000,
    marker: "c1-ext-marker",
    list: () => [],
  }, (_cmd, _args, opts) => {
    detached = opts.detached === true;
    return { status: 0, pid: 4242 };
  });
  expect(detached).toBe(true);
  expect(ok.scope_empty).toBe(true);

  const leaked = executePayload({
    argv: ["sleep"],
    timeoutMs: 1,
    marker: "c1-ext-marker",
    list: () => [{ pid: 99, marker: "c1-ext-marker" }],
  }, () => {
    killed = true;
    return { status: null, pid: 50, error: { code: "ETIMEDOUT" } };
  });
  expect(killed).toBe(true);
  expect(leaked.scope_empty).toBe(false);
  expect(leaked.groupAlive).toBe(true);
});

it("fails scenario-map when a committed spec path is a symlink", async () => {
  const checkScenarioMap = await importOrFail<
    (repo: string, report: string, opts?: { sha?: string }) => { ok: boolean; lines: string[] }
  >("gate/driver/scenario.mjs", "checkScenarioMap");
  const repo = tmp("r4-spec-link");
  git(repo, "init", "--quiet", "-b", "main");
  mkdirSync(join(repo, "docs/changes/demo/specs"), { recursive: true });
  writeFileSync(join(repo, "docs/changes/demo/specs/target.md"), "#### Scenario: Hidden\n\nMODE: local\n");
  symlinkSync("target.md", join(repo, "docs/changes/demo/specs/spec.md"));
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "link");
  const sha = git(repo, "rev-parse", "HEAD");
  const report = join(repo, "report.json");
  writeFileSync(report, JSON.stringify({ testResults: [] }));
  const result = checkScenarioMap(repo, report, { sha });
  expect(result.ok).toBe(false);
  expect(result.lines.join("\n")).toContain("spec unreadable");
});

it("fails the worktree secret scan when a symlink or an unreadable path is present", async () => {
  const checkSecrets = await importOrFail<
    (repo: string) => { ok: boolean; lines: string[] }
  >("gate/driver/secrets.mjs", "checkSecrets");
  const outside = tmp("r4-secret-outside");
  writeFileSync(join(outside, "secret.txt"), `password=${"abcdefghijklmnopqrst"}\n`);
  const repo = tmp("r4-secret-link");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "keep.txt"), "clean\n");
  git(repo, "add", "keep.txt");
  git(repo, "commit", "--quiet", "-m", "clean");
  symlinkSync(join(outside, "secret.txt"), join(repo, "link.txt"));
  const linked = checkSecrets(repo);
  expect(linked.ok).toBe(false);
  expect(linked.lines.join("\n")).toContain("secret scan failed");
  expect(linked.lines.join("\n")).not.toContain("password=");
});
