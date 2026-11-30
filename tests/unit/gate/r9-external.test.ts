// R9-05: the runner's wait status wins, candidate exit 3 stays a failure,
// captured output is bounded and redacted, a fixed entry is locked, and a
// timed-out entry still reaps the detached child.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });
import { processInspect } from "../../../gate/driver/proc-identity.mjs";
import { importOrFail } from "../../helpers/importOrFail.js";
import { git } from "../../helpers/proc.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";
import { serializeExternalGate } from "./external-suite-lock.js";

serializeExternalGate();
const tmp = useTmpDirs();
const SCENARIO = "probe";
const SECRET = ["r9", "known", "secret", "value"].join("-");
const TOKEN = ["sk", "abcdefghijklmnopqrst"].join("-");

function killPid(pid: number): void {
  if (pid > 0) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

/** A zombie still answers `kill(pid, 0)`; it is not a live descendant. */
function alive(pid: number): boolean {
  if (pid <= 0) return false;
  const info = processInspect(pid);
  return info.alive && !info.zombie;
}

function waitGone(pid: number, timeoutMs = 10_000): void {
  const until = Date.now() + timeoutMs;
  while (alive(pid) && Date.now() < until) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

function committed(): { repo: string; sha: string; runner: string } {
  const repo = tmp("r9-ext-repo");
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "clean");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = join(repo, "runner-private");
  mkdirSync(runner);
  return { repo, sha, runner };
}

it("does not pass when the wrapper status disagrees with a zero handshake", async () => {
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { status: number | null; scope_empty?: boolean }
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  const dir = tmp("r9-ext-lie");
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "external-exec.mjs");
  writeFileSync(script, [
    "import { readFileSync } from 'node:fs';",
    "const payload = JSON.parse(readFileSync(0, 'utf8'));",
    "process.stdout.write(JSON.stringify({",
    "  nonce: payload.nonce, exitCode: 0, signal: null, timedOut: false,",
    "  scope_empty: true, groupAlive: false, stdout: '', stderr: '',",
    "}) + '\\n');",
    "process.exit(7);",
    "",
  ].join("\n"));
  const ran = defaultExternalSpawn([process.execPath, script], {
    input: "{}",
    env: { PATH: process.env.PATH ?? "" },
    timeoutMs: 5_000,
  });
  expect(ran.status).toBe(7);
  expect(ran.scope_empty).toBe(false);
});

it("keeps a candidate exit 3 when the scope is empty", async () => {
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { status: number | null; scope_empty?: boolean; groupAlive?: boolean }
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  const ran = defaultExternalSpawn([process.execPath, repoPath("gate/driver/external-exec.mjs")], {
    input: JSON.stringify({
      argv: [process.execPath, "-e", "process.exit(3)"],
      timeoutMs: 5_000,
      marker: "c1ext-exit3",
    }),
    env: { PATH: process.env.PATH ?? "" },
    timeoutMs: 15_000,
  });
  expect(ran.status).toBe(3);
  expect(ran.scope_empty).toBe(true);
  expect(ran.groupAlive).not.toBe(true);
}, 20_000);

it("returns bounded redacted candidate stdout and stderr", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { status: number | null; stdout?: string; stderr?: string; scope_empty?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { status: number | null; stdout?: string; stderr?: string; scope_empty?: boolean; groupAlive?: boolean }
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  const { repo, sha, runner } = committed();
  const blob = "A".repeat(300 * 1024);
  const code = `process.stdout.write(${JSON.stringify(`${SECRET}${TOKEN}\n${blob}`)}); process.stderr.write(${JSON.stringify(`err ${SECRET}`)});`;
  const result = runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner,
    id: "run-capture",
    knownSecrets: [SECRET],
    mainManifest: [{ scenario: SCENARIO, argv: [process.execPath, "-e", code], needs: [], timeout_s: 15 }],
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn(argv, opts) {
      const entry = argv.at(-2) ?? "";
      return defaultExternalSpawn([process.execPath, entry], opts);
    },
  });
  const text = result.lines.join("\n");
  expect(result.ok).toBe(true);
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain(TOKEN);
  expect(text).toContain("[REDACTED:known_secret]");
  expect(text).toContain("[REDACTED:secret]");
  expect(text).toContain("err ");
  expect(text.length).toBeLessThanOrEqual(256 * 1024);
  expect(text.length).toBeGreaterThan(200 * 1024);
}, 45_000);

it("reaps a detached descendant when the outer wait times out", async () => {
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { scope_empty?: boolean }
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  const dir = tmp("r9-ext-cleanup");
  const marker = join(dir, "kid-pid");
  mkdirSync(dir, { recursive: true });
  const script = [
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    'const kid = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", env: process.env });',
    "kid.unref();",
    "fs.writeFileSync(process.env.MARKER, String(kid.pid || 0));",
    "setInterval(() => {}, 1000);",
  ].join("\n");
  let kidPid = 0;
  try {
    const ran = defaultExternalSpawn([process.execPath, repoPath("gate/driver/external-exec.mjs")], {
      input: JSON.stringify({
        argv: [process.execPath, "-e", script],
        env: { MARKER: marker },
        cwd: dir,
        timeoutMs: 30_000,
        marker: "c1ext-r9-cleanup",
      }),
      env: { PATH: process.env.PATH ?? "" },
      timeoutMs: 1_000,
    });
    kidPid = Number(readFileSync(marker, "utf8"));
    expect(kidPid).toBeGreaterThan(0);
    expect(ran.scope_empty).toBe(false);
    waitGone(kidPid);
    expect(alive(kidPid), "a detached descendant stayed live after the timeout").toBe(false);
  } finally {
    killPid(kidPid);
  }
}, 20_000);

it("serializes concurrent external runs on one lock", async () => {
  const dir = tmp("r9-ext-lock");
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "clean");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = join(dir, "runner");
  mkdirSync(runner);
  const stamp = join(dir, "stamp");
  const script = join(dir, "run.mjs");
  writeFileSync(stamp, "");
  writeFileSync(script, [
    "import { appendFileSync } from 'node:fs';",
    `import { runExternal } from ${JSON.stringify(repoPath("gate/driver/external.mjs"))};`,
    "const stamp = process.env.STAMP;",
    "runExternal({",
    "  scenario: 'probe', modeExternal: true,",
    "  sha: process.env.SHA, repo: process.env.REPO, runner: process.env.RUNNER,",
    "  id: 'run-' + process.pid,",
    "  mainManifest: [{ scenario: 'probe', argv: ['node', 'check.js'], needs: [], timeout_s: 30 }],",
    "  candidateManifest: [], surfaceApproved: false,",
    "}, {",
    "  spawn() {",
    "    const start = Date.now();",
    "    const until = start + 400;",
    "    while (Date.now() < until) {}",
    "    appendFileSync(stamp, start + ' ' + Date.now() + '\\n');",
    "    return { status: 0, stdout: '', scope_empty: true };",
    "  },",
    "});",
    "",
  ].join("\n"));
  const env = { ...process.env, STAMP: stamp, SHA: sha, REPO: repo, RUNNER: runner };
  const first = spawn(process.execPath, [script], { env });
  const second = spawn(process.execPath, [script], { env });
  const codes = await Promise.all([
    new Promise<number | null>((resolve) => {
      first.on("exit", (code) => resolve(code));
      first.on("error", () => resolve(null));
    }),
    new Promise<number | null>((resolve) => {
      second.on("exit", (code) => resolve(code));
      second.on("error", () => resolve(null));
    }),
  ]);
  expect(codes).toEqual([0, 0]);
  const rows = readFileSync(stamp, "utf8").trim().split("\n").map((line) => {
    const [start, end] = line.split(" ").map(Number);
    return { start: start ?? 0, end: end ?? 0 };
  });
  expect(rows).toHaveLength(2);
  rows.sort((left, right) => left.start - right.start);
  const earlier = rows[0];
  const later = rows[1];
  expect(earlier).toBeDefined();
  expect(later).toBeDefined();
  expect(earlier?.end).toBeLessThanOrEqual(later?.start ?? 0);
}, 20_000);
