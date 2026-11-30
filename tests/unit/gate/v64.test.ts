// v6.4 external issuance. No sudo, no account, no Docker.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { serializeExternalGate } from "./external-suite-lock.js";

serializeExternalGate();
const SHA = "d".repeat(40);
const SCENARIO = "C9-X-01a external demo";

interface SpawnCall {
  argv: string[];
  input: string;
  env: Record<string, string | undefined>;
}

interface SpawnResult {
  status: number | null;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
  scope_empty?: boolean;
}

function layout(files: Record<string, string> = {}): { repo: string; runner: string } {
  const root = mkdtempSync(join(tmpdir(), "c1-v64-ext-"));
  const repo = join(root, "repo");
  const runner = join(root, "runner");
  mkdirSync(repo, { recursive: true });
  mkdirSync(runner, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(repo, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, text);
  }
  return { repo, runner };
}

it("issues FAIL from the runner wait status when the drop directory claims PASS", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[], opts: { input: string; env: Record<string, string> }) => SpawnResult }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const { repo, runner } = layout();
  const drop = join(repo, "drop");
  mkdirSync(drop, { recursive: true });
  writeFileSync(join(drop, "result.txt"), "PASS\nexit_code: 0\n");
  const calls: SpawnCall[] = [];
  const result = runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha: SHA,
    repo,
    runner,
    id: "run1",
    dropDir: drop,
    hostEnv: { SENTINEL_TOKEN: "sentinel-secret", HOME: "/pm/home" },
    mainManifest: [{ scenario: SCENARIO, argv: ["/usr/bin/node", "-e", "process.exit(1)"], needs: [], timeout_s: 60 }],
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn(argv, opts) {
      calls.push({ argv, input: opts.input, env: opts.env });
      return { status: 1, stdout: "SENTINEL env blocked\n", stderr: "", scope_empty: true };
    },
  });
  expect(result.ok).toBe(false);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.argv.slice(0, 5)).toEqual(["sudo", "-n", "-u", "cimedic-external", "--"]);
  expect(calls[0]?.argv.at(-1)).toBe(SCENARIO);
  expect(calls[0]?.argv.at(-2)).toMatch(/external-exec\.mjs$/);
  const payload = JSON.parse(calls[0]?.input ?? "{}") as { env?: Record<string, string>; argv?: string[] };
  expect(payload.env?.SENTINEL_TOKEN).toBeUndefined();
  expect(payload.env?.HOME).toBeUndefined();
  expect(payload.argv).toEqual(["/usr/bin/node", "-e", "process.exit(1)"]);
  const record = readFileSync(join(repo, "reports/external", SHA, `${SCENARIO}.txt`), "utf8");
  expect(record.startsWith(`FAIL\n${SHA}\n${SCENARIO}\n`)).toBe(true);
  expect(record).toContain("source: wait");
  expect(record).not.toContain("PASS");
  expect(record).not.toContain("sentinel-secret");
  expect(readFileSync(join(runner, "runs/run1.external.txt"), "utf8")).toBe(record);
  expect(readFileSync(join(runner, "runs/run1.done"), "utf8")).toContain("run1");
  expect(result.lines.join("\n")).toContain("SENTINEL env blocked");
});

it("refuses a needs:record scenario without --record and does not spawn", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: () => SpawnResult }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const { repo } = layout();
  let spawned = false;
  const result = runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha: SHA,
    repo,
    mainManifest: [{ scenario: SCENARIO, argv: ["/usr/bin/node", "check.js"], needs: ["record"], timeout_s: 30 }],
    candidateManifest: [],
    surfaceApproved: false,
  }, { spawn() { spawned = true; return { status: 0 }; } });
  expect(result.ok).toBe(false);
  expect(result.lines).toContain("record required");
  expect(spawned).toBe(false);
});

it("copies --record read-only and puts its sha256 in the wait record", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[], opts: { input: string }) => SpawnResult }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const { repo, runner } = layout();
  const video = join(repo, "video.bin");
  writeFileSync(video, "frame-bytes");
  let recordEnv = "";
  let readOnly = false;
  const result = runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha: SHA,
    repo,
    runner,
    id: "run2",
    recordPath: video,
    mainManifest: [{ scenario: SCENARIO, argv: ["/usr/bin/node", "check.js"], needs: ["record"], timeout_s: 30 }],
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn(_argv, opts) {
      const payload = JSON.parse(opts.input) as { env?: Record<string, string> };
      recordEnv = payload.env?.CIMEDIC_EXTERNAL_RECORD ?? "";
      readOnly = (statSync(recordEnv).mode & 0o777) === 0o444;
      try { writeFileSync(recordEnv, "rewritten"); } catch { /* expected: read-only */ }
      return { status: 0, stdout: "", scope_empty: true };
    },
  });
  expect(result.ok).toBe(true);
  expect(recordEnv).toMatch(/\.gate-external\/run2\/in\/video\.bin$/);
  expect(readOnly).toBe(true);
  expect(existsSync(recordEnv), "the recording copy outlived the run").toBe(false);
  const { createHash } = await import("node:crypto");
  const digest = createHash("sha256").update("frame-bytes").digest("hex");
  const record = readFileSync(join(repo, "reports/external", SHA, `${SCENARIO}.txt`), "utf8");
  expect(record.startsWith(`PASS\n${SHA}\n${SCENARIO}\n`)).toBe(true);
  expect(record).toContain(`record_sha256: ${digest}`);
  expect(record).toContain("source: wait");
});

it("treats a hand-written EXTERNAL PASS file as not issued by the runner", async () => {
  const checkScenarioMap = await importOrFail<
    (repo: string, report: string, opts: { sha: string; issued: unknown[] }) => { ok: boolean; lines: string[] }
  >("gate/driver/scenario.mjs", "checkScenarioMap");
  const { repo } = layout({
    "docs/changes/c9/specs/ext.md": `#### Scenario: ${SCENARIO}\nMODE: external\n`,
    "report.json": JSON.stringify({ testResults: [] }),
    [`reports/external/${SHA}/${SCENARIO}.txt`]: `external sha=${SHA} scenario=${SCENARIO} run=${"0".repeat(26)}\nEXTERNAL PASS ${SHA} complete\n`,
  });
  const got = checkScenarioMap(repo, join(repo, "report.json"), { sha: SHA, issued: [] });
  expect(got.ok).toBe(false);
  expect(got.lines).toContain("external record not issued by runner");
});
