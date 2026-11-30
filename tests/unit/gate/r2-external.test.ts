// R2: external entry, surface approval, process group, and issued-record binding.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { git } from "../../helpers/proc.js";
import { REPO_ROOT, repoPath, useTmpDirs } from "../../helpers/repo.js";
import { serializeExternalGate } from "./external-suite-lock.js";

serializeExternalGate();
const tmp = useTmpDirs();
const SHA = "e".repeat(40);
const SCENARIO = "C1-R2-01 external";

function layout(): { root: string; repo: string; runner: string } {
  const root = tmp("r2-ext");
  const repo = join(root, "repo");
  const runner = join(root, "runner");
  mkdirSync(repo, { recursive: true });
  mkdirSync(runner, { recursive: true });
  return { root, repo, runner };
}

it("ships external-exec with a shebang and an executable bit", () => {
  const path = repoPath("gate/driver/external-exec.mjs");
  expect(readFileSync(path, "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
  expect(statSync(path).mode & 0o111).not.toBe(0);
  const listed = spawnSync("git", ["ls-files", "-s", "--", "gate/driver/external-exec.mjs"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  expect(listed.stdout.startsWith("100755 ")).toBe(true);
});

it("refuses a non-hash --approve-surface token", async () => {
  const surfaceMatches = await importOrFail<
    (repo: string, sha: string, token: string | undefined) => boolean
  >("gate/driver/index.mjs", "surfaceMatches");
  const repo = tmp("r2-ext-surface");
  expect(surfaceMatches(repo, SHA, "yes")).toBe(false);
  expect(surfaceMatches(repo, SHA, "1")).toBe(false);
  expect(surfaceMatches(repo, SHA, undefined)).toBe(false);
  expect(surfaceMatches(repo, SHA, "a".repeat(64))).toBe(false);
});

it("approves only the exact gate-surface diff sha256", async () => {
  const surfaceMatches = await importOrFail<
    (repo: string, sha: string, token: string) => boolean
  >("gate/driver/index.mjs", "surfaceMatches");
  const surfaceDiff = await importOrFail<
    (repo: string, sha: string) => { hash: string }
  >("gate/driver/execute.mjs", "surfaceDiff");
  const repo = tmp("r2-ext-hash");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "README.md"), "base\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "--quiet", "-m", "base");
  writeFileSync(join(repo, "gate-note.md"), "not surface\n");
  mkdirSync(join(repo, "gate"));
  writeFileSync(join(repo, "gate/marker.txt"), "surface\n");
  git(repo, "add", "gate-note.md", "gate/marker.txt");
  git(repo, "commit", "--quiet", "-m", "surface");
  const sha = git(repo, "rev-parse", "HEAD");
  const hash = surfaceDiff(repo, sha).hash;
  expect(surfaceMatches(repo, sha, hash)).toBe(true);
  expect(surfaceMatches(repo, sha, "f".repeat(64))).toBe(false);
});

it("ignores an issued body that does not name wait as the exit source", async () => {
  const readIssuedExternal = await importOrFail<
    (runner: string) => Array<{ status: string; sha: string; scenario: string }>
  >("gate/driver/scenario.mjs", "readIssuedExternal");
  const runner = tmp("r2-ext-wait");
  const id = "run-wait";
  const body = `PASS\n${SHA}\n${SCENARIO}\n`;
  mkdirSync(join(runner, "runs"), { recursive: true });
  writeFileSync(join(runner, "runs", `${id}.external.txt`), body);
  const hash = createHash("sha256").update(body).digest("hex");
  writeFileSync(join(runner, "runs", `${id}.done`), `${id}\n${hash}\n`);
  expect(readIssuedExternal(runner)).toEqual([]);
});

it("requires record_sha256 when the committed manifest needs a recording", async () => {
  const readIssuedExternal = await importOrFail<
    (runner: string) => Array<{ status: string; sha: string; scenario: string; recordSha?: string }>
  >("gate/driver/scenario.mjs", "readIssuedExternal");
  const checkScenarioMap = await importOrFail<
    (repo: string, report: string, opts: { sha: string; issued: unknown[]; runner?: string }) => { ok: boolean; lines: string[] }
  >("gate/driver/scenario.mjs", "checkScenarioMap");
  const repo = tmp("r2-ext-record");
  git(repo, "init", "--quiet", "-b", "main");
  mkdirSync(join(repo, "docs/changes/c1/specs"), { recursive: true });
  mkdirSync(join(repo, "gate"), { recursive: true });
  writeFileSync(join(repo, "docs/changes/c1/specs/ext.md"), `#### Scenario: ${SCENARIO}\nMODE: external\n`);
  writeFileSync(join(repo, "gate/external.json"), `${JSON.stringify({
    scenarios: [{ scenario: SCENARIO, argv: ["node", "check.js"], needs: ["record"], timeout_s: 30 }],
  })}\n`);
  writeFileSync(join(repo, "report.json"), JSON.stringify({ testResults: [] }));
  git(repo, "add", "docs", "gate", "report.json");
  git(repo, "commit", "--quiet", "-m", "manifest");
  const sha = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "gate/external.json"), `${JSON.stringify({
    scenarios: [{ scenario: SCENARIO, argv: ["node", "check.js"], needs: [], timeout_s: 30 }],
  })}\n`);
  const id = "run-record";
  const without = `PASS\n${sha}\n${SCENARIO}\nsource: wait\n`;
  mkdirSync(join(repo, "runs"), { recursive: true });
  writeFileSync(join(repo, "runs", `${id}.external.txt`), without);
  writeFileSync(join(repo, "runs", `${id}.done`), `${id}\n${createHash("sha256").update(without).digest("hex")}\n`);
  const missing = checkScenarioMap(repo, join(repo, "report.json"), {
    sha,
    issued: readIssuedExternal(repo),
    runner: repo,
  });
  expect(missing.ok).toBe(false);
  expect(missing.lines).toContain(`external acceptance missing: ${SCENARIO}`);
  const digest = "ab".repeat(32);
  const withRecord = `PASS\n${sha}\n${SCENARIO}\nsource: wait\nrecord_sha256: ${digest}\n`;
  writeFileSync(join(repo, "runs", `${id}.external.txt`), withRecord);
  writeFileSync(join(repo, "runs", `${id}.done`), `${id}\n${createHash("sha256").update(withRecord).digest("hex")}\n`);
  const issued = readIssuedExternal(repo);
  expect(issued).toEqual([{ status: "PASS", sha, scenario: SCENARIO, recordSha: digest }]);
  const ok = checkScenarioMap(repo, join(repo, "report.json"), { sha, issued, runner: repo });
  expect(ok.ok).toBe(true);
  expect(ok.lines).toContain(`external: ${SCENARIO}`);
});

it("does not publish an external record through a symlink", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: () => { status: number; stdout: string; stderr: string; scope_empty?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const { root, repo, runner } = layout();
  const outside = join(root, "outside");
  mkdirSync(outside, { recursive: true });
  mkdirSync(join(repo, "reports"), { recursive: true });
  symlinkSync(outside, join(repo, "reports", "external"));
  const result = runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha: SHA,
    repo,
    runner,
    id: "run-link",
    mainManifest: [{ scenario: SCENARIO, argv: ["node", "check.js"], needs: [], timeout_s: 30 }],
    candidateManifest: [],
    surfaceApproved: false,
  }, { spawn: () => ({ status: 0, stdout: "SENTINEL env blocked\n", stderr: `${["sk", "abcdefghijklmnopqrstuvwxyz"].join("-")}\n`, scope_empty: true }) });
  expect(result.ok).toBe(false);
  expect(result.lines.join("\n")).toContain("external publish refused");
  expect(result.lines.join("\n")).toContain("SENTINEL env blocked");
  expect(result.lines.join("\n")).not.toContain(["sk", "abcdefghijklmnopqrstuvwxyz"].join("-"));
  expect(result.lines.join("\n")).toContain("[REDACTED:secret]");
  const leaked = join(outside, SHA, `${SCENARIO}.txt`);
  expect(() => lstatSync(leaked)).toThrow();
  const evidence = readFileSync(join(runner, "runs/run-link.external.txt"), "utf8");
  expect(evidence.startsWith(`PASS\n${SHA}\n${SCENARIO}\n`)).toBe(true);
  expect(readFileSync(join(runner, "runs/run-link.done"), "utf8")).toContain("run-link");
});

it("runs the exact commit checkout and reaps a grandchild before issuing", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[], opts: { input: string }) => { status: number; stdout: string; scope_empty?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { groupAlive?: boolean; status: number | null }
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  const repo = tmp("r2-ext-checkout");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "marker.txt"), "clean\n");
  git(repo, "add", "marker.txt");
  git(repo, "commit", "--quiet", "-m", "clean");
  const sha = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "marker.txt"), "dirty\n");
  let seen = "";
  const runner = join(repo, "runner-private");
  mkdirSync(runner, { recursive: true });
  const result = runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner,
    id: "run-checkout",
    mainManifest: [{ scenario: SCENARIO, argv: ["node", "check.js"], needs: [], timeout_s: 30 }],
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn(_argv, opts) {
      const payload = JSON.parse(opts.input) as { cwd?: string };
      seen = readFileSync(join(payload.cwd ?? repo, "marker.txt"), "utf8");
      return { status: 0, stdout: "", scope_empty: true };
    },
  });
  expect(seen).toBe("clean\n");
  expect(result.ok).toBe(true);

  const marker = join(tmp("r2-ext-kid"), "kid-pid");
  const code = [
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    'const kid = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
    "fs.writeFileSync(process.env.MARKER, String(kid.pid));",
    "process.exit(0);",
  ].join("\n");
  let kidPid = 0;
  let alive = false;
  try {
    const reaped = defaultExternalSpawn([process.execPath, "-e", code], {
      input: "",
      env: { PATH: process.env.PATH ?? "", MARKER: marker },
      timeoutMs: 15_000,
    });
    expect(reaped.groupAlive).toBe(false);
    kidPid = Number(readFileSync(marker, "utf8"));
    try {
      process.kill(kidPid, 0);
      alive = true;
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  } finally {
    if (kidPid) {
      try { process.kill(kidPid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
});

