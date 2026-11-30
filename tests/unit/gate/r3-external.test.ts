// R3-GATE-04: resolvable SHA, traversable checkout, known-secret redaction, delivery stop-wait.
import { existsSync, mkdirSync, writeFileSync, statSync, readFileSync, symlinkSync } from "node:fs";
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

it("refuses an unresolved commit instead of the dirty worktree", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: () => { status: number; stdout: string } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const repo = tmp("r3-ext-sha");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "marker.txt"), "dirty\n");
  git(repo, "add", "marker.txt");
  git(repo, "commit", "--quiet", "-m", "clean");
  writeFileSync(join(repo, "marker.txt"), "dirty\n");
  let spawned = false;
  const result = runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha: "ab".repeat(20),
    repo,
    runner: join(repo, "runner"),
    id: "run-unresolved",
    mainManifest: [{ scenario: SCENARIO, argv: ["node", "check.js"], needs: [], timeout_s: 30 }],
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
  expect(result.lines.join("\n")).toContain("external sha unresolved");
});

it("makes the checkout traversable and redacts known secrets", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[], opts: { input: string }) => { status: number; stdout: string; scope_empty?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const repo = tmp("r3-ext-mode");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "marker.txt"), "clean\n");
  git(repo, "add", "marker.txt");
  git(repo, "commit", "--quiet", "-m", "clean");
  const sha = git(repo, "rev-parse", "HEAD");
  const secret = "SUPERSECRETVALUE99";
  let mode = 0;
  const runner = join(repo, "runner-private");
  mkdirSync(runner);
  const result = runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner,
    id: "run-mode",
    knownSecrets: [secret],
    mainManifest: [{ scenario: SCENARIO, argv: ["node", "check.js"], needs: [], timeout_s: 30 }],
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn(_argv, opts) {
      const payload = JSON.parse(opts.input) as { cwd?: string };
      mode = statSync(payload.cwd ?? repo).mode & 0o777;
      return { status: 0, stdout: `token=${secret}\n`, scope_empty: true };
    },
  });
  expect(mode & 0o005).toBe(0o005);
  expect(result.lines.join("\n")).not.toContain(secret);
  expect(result.lines.join("\n")).toContain("[REDACTED:known_secret]");
});

it("issues from the wait status without a candidate-writable out directory", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[], opts: { input: string }) => { status: number; stdout: string; scope_empty?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const repo = tmp("r3-ext-hold");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "marker.txt"), "clean\n");
  git(repo, "add", "marker.txt");
  git(repo, "commit", "--quiet", "-m", "clean");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = join(repo, "runner-private");
  mkdirSync(runner);
  let payload: { env?: Record<string, string>; marker?: string } = {};
  const result = runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner,
    id: "run-hold",
    mainManifest: [{ scenario: SCENARIO, argv: ["node", "check.js"], needs: [], timeout_s: 30 }],
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn(_argv, opts) {
      payload = JSON.parse(opts.input) as { env?: Record<string, string>; marker?: string };
      return { status: 0, stdout: "", scope_empty: true };
    },
  });
  expect(payload.env?.CIMEDIC_EXTERNAL_OUT).toBeUndefined();
  expect(payload.marker).toMatch(/^c1ext-/);
  expect(existsSync(join(`${repo}.gate-external`, "run-hold", "out"))).toBe(false);
  expect(result.ok).toBe(true);
  expect(result.lines.join("\n")).not.toContain("external stop-wait");
  const record = readFileSync(join(repo, "reports/external", sha, `${SCENARIO}.txt`), "utf8");
  expect(record.startsWith(`PASS\n${sha}\n${SCENARIO}\n`)).toBe(true);
  expect(readFileSync(join(runner, "runs/run-hold.done"), "utf8")).toContain("run-hold");
});

it("refuses a symlinked receipt", async () => {
  const verifyReceipt = await importOrFail<
    (repo: string, sha: string, opts: { runner: string }) => { ok: boolean; lines: string[] }
  >("gate/driver/verify.mjs", "verifyReceipt");
  const repo = tmp("r3-verify");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "keep.txt"), "x\n");
  git(repo, "add", "keep.txt");
  git(repo, "commit", "--quiet", "-m", "keep");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = join(repo, "runner");
  const runId = "run-link";
  mkdirSync(join(runner, "runs"), { recursive: true });
  const realTxt = join(repo, "real.txt");
  const realSbom = join(repo, "real.sbom");
  const txt = `GATE PASS ${sha} complete\n`;
  const sbom = "{}\n";
  writeFileSync(realTxt, txt);
  writeFileSync(realSbom, sbom);
  const { createHash } = await import("node:crypto");
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  writeFileSync(join(runner, "runs", `${runId}.txt`), txt);
  writeFileSync(join(runner, "runs", `${runId}.sbom.json`), sbom);
  writeFileSync(join(runner, "runs", `${runId}.done`), `txt=${digest(txt)} sbom=${digest(sbom)}\n`);
  const dir = join(repo, "reports", "gate", sha);
  mkdirSync(dir, { recursive: true });
  symlinkSync(realTxt, join(dir, `${runId}.txt`));
  symlinkSync(realSbom, join(dir, `${runId}.sbom.json`));
  const result = verifyReceipt(repo, sha, { runner });
  expect(result.ok).toBe(false);
});
