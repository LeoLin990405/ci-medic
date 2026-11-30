// R6-04: the runner must prove the external scope is empty, and an unverified
// scanner must not publish raw candidate output.
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { git } from "../../helpers/proc.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";
import { gateStateRoot, serializeExternalGate } from "./external-suite-lock.js";

serializeExternalGate();
const tmp = useTmpDirs();
const SCENARIO = "probe";

function row(timeoutS = 30) {
  return { scenario: SCENARIO, argv: ["node", "check.js"], needs: [] as string[], timeout_s: timeoutS };
}

function committed(): { repo: string; sha: string; runner: string } {
  const repo = tmp("r6-ext-repo");
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "clean");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = join(repo, "runner-private");
  mkdirSync(runner);
  return { repo, sha, runner };
}

it("retains the checkout when the runner omits scope_empty", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[], opts: { input: string }) => { status: number; stdout: string } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const { repo, sha, runner } = committed();
  let cwd = "";
  const result = runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner,
    id: "run-missing-scope",
    mainManifest: [row()],
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn(_argv, opts) {
      cwd = (JSON.parse(opts.input) as { cwd?: string }).cwd ?? "";
      return { status: 0, stdout: "" };
    },
  });
  try {
    expect(result.ok).toBe(false);
    expect(result.lines).toContain("external scope unproven");
    expect(() => readFileSync(join(runner, "runs/run-missing-scope.done"), "utf8")).toThrow();
    expect(cwd.length).toBeGreaterThan(0);
    const { statSync } = await import("node:fs");
    expect(statSync(cwd).isDirectory()).toBe(true);
  } finally {
    const mod = await import(pathToFileURL(repoPath("gate/driver/external.mjs")).href) as {
      confirmExternalScopeEmpty?: () => boolean;
    };
    if (typeof mod.confirmExternalScopeEmpty === "function") mod.confirmExternalScopeEmpty();
  }
});

it("waits 30s longer than the inner command so the entry can reap", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[], opts: { input: string; timeoutMs: number }) => { status: number; stdout: string; scope_empty?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const { repo, sha, runner } = committed();
  let inner = 0;
  let outer = 0;
  runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner,
    id: "run-grace",
    mainManifest: [row(2)],
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn(_argv, opts) {
      inner = (JSON.parse(opts.input) as { timeoutMs?: number }).timeoutMs ?? 0;
      outer = opts.timeoutMs;
      return { status: 0, stdout: "", scope_empty: true };
    },
  });
  expect(inner).toBe(2_000);
  expect(outer).toBe(inner + 30_000);
});

it("stages one fixed entry and replaces it when the bytes differ", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[]) => { status: number; stdout: string; scope_empty?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const { repo, sha, runner } = committed();
  const paths: string[] = [];
  const once = () => runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner,
    id: `run-entry-${paths.length}`,
    mainManifest: [row()],
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn(argv) {
      paths.push(argv.at(-2) ?? "");
      return { status: 0, stdout: "", scope_empty: true };
    },
  });
  once();
  const first = paths[0] ?? "";
  const bytes = readFileSync(first);
  once();
  expect(paths[1]).toBe(first);
  expect(first).toBe(join(gateStateRoot(), "bin", "external-exec.mjs"));
  expect(readFileSync(first).equals(bytes)).toBe(true);
  writeFileSync(first, "tampered\n");
  once();
  expect(paths[2]).toBe(first);
  expect(readFileSync(first).equals(bytes)).toBe(true);
  expect(statSync(first).mode & 0o755).toBe(0o755);
});

it("proves scope emptiness from an inherited custody pipe", async () => {
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { status: number | null; scope_empty?: boolean; groupAlive?: boolean }
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  const clean = defaultExternalSpawn([process.execPath, "-e", "process.exit(0)"], {
    input: "",
    env: { PATH: process.env.PATH ?? "" },
    timeoutMs: 15_000,
  });
  expect(clean.scope_empty).toBe(true);
  expect(clean.groupAlive).not.toBe(true);

  const marker = join(tmp("r6-ext-holder"), "kid-pid");
  const code = [
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    'const kid = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: ["ignore", "ignore", "ignore", 3] });',
    "kid.unref();",
    "fs.writeFileSync(process.env.MARKER, String(kid.pid));",
    "process.exit(0);",
  ].join("\n");
  let kidPid = 0;
  try {
    const leaked = defaultExternalSpawn([process.execPath, "-e", code], {
      input: "",
      env: { PATH: process.env.PATH ?? "", MARKER: marker },
      timeoutMs: 15_000,
    });
    expect(leaked.scope_empty).toBe(false);
    expect(leaked.groupAlive).toBe(true);
    kidPid = Number(readFileSync(marker, "utf8"));
    expect(kidPid).toBeGreaterThan(0);
  } finally {
    if (kidPid > 0) {
      try { process.kill(-kidPid, "SIGKILL"); } catch { /* already gone */ }
      try { process.kill(kidPid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
}, 20_000);

it("passes the custody pipe through the fixed entry to the worker", async () => {
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { status: number | null; scope_empty?: boolean; groupAlive?: boolean }
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  const marker = join(tmp("r6-ext-fifo"), "saw");
  const script = [
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    'const kid = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: ["ignore", "ignore", "ignore", 3] });',
    "kid.unref();",
    "fs.writeFileSync(process.env.MARKER, String(kid.pid || 0));",
    "process.exit(0);",
  ].join("\n");
  const payload = JSON.stringify({
    argv: [process.execPath, "-e", script],
    env: { MARKER: marker },
    timeoutMs: 5_000,
    marker: "c1ext-fifo",
  });
  let kidPid = 0;
  try {
    const ran = defaultExternalSpawn([process.execPath, repoPath("gate/driver/external-exec.mjs")], {
      input: payload,
      env: { PATH: process.env.PATH ?? "" },
      timeoutMs: 15_000,
    });
    kidPid = Number(readFileSync(marker, "utf8"));
    expect(kidPid).toBeGreaterThan(0);
    expect(ran.scope_empty).toBe(false);
    expect(ran.groupAlive).toBe(true);
  } finally {
    if (kidPid > 0) {
      try { process.kill(-kidPid, "SIGKILL"); } catch { /* already gone */ }
      try { process.kill(kidPid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
}, 20_000);

function killPid(pid: number): void {
  if (pid > 0) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

it("does not prove a detached env -i survivor that closed fd 3", async () => {
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { status: number | null; scope_empty?: boolean; groupAlive?: boolean; timedOut?: boolean }
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  const dir = tmp("r7-ext-survivor");
  const marker = join(dir, "kid-pid");
  mkdirSync(dir, { recursive: true });
  const script = [
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    'const kid = spawn("/usr/bin/env", ["-i", process.execPath, "-e", "try{require(\\"fs\\").closeSync(3)}catch(e){}; setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", cwd: process.env.CWD });',
    "kid.unref();",
    "fs.writeFileSync(process.env.MARKER, String(kid.pid || 0));",
    "process.exit(0);",
  ].join("\n");
  const payload = JSON.stringify({
    argv: [process.execPath, "-e", script],
    env: { MARKER: marker, CWD: dir },
    cwd: dir,
    timeoutMs: 5_000,
    marker: "c1ext-survivor",
  });
  let kidPid = 0;
  try {
    const ran = defaultExternalSpawn([process.execPath, repoPath("gate/driver/external-exec.mjs")], {
      input: payload,
      env: { PATH: process.env.PATH ?? "" },
      timeoutMs: 15_000,
    });
    kidPid = Number(readFileSync(marker, "utf8"));
    expect(kidPid).toBeGreaterThan(0);
    expect(ran.scope_empty).toBe(false);
    expect(ran.groupAlive).toBe(true);
  } finally {
    killPid(kidPid);
  }
}, 40_000);

it("reports an inner timeout after the entry has killed the command", async () => {
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { timedOut?: boolean; scope_empty?: boolean; groupAlive?: boolean }
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  const dir = tmp("r7-ext-inner");
  mkdirSync(dir, { recursive: true });
  const payload = JSON.stringify({
    argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
    cwd: dir,
    timeoutMs: 400,
    marker: "c1ext-inner",
  });
  const ran = defaultExternalSpawn([process.execPath, repoPath("gate/driver/external-exec.mjs")], {
    input: payload,
    env: { PATH: process.env.PATH ?? "" },
    timeoutMs: 15_000,
  });
  expect(ran.timedOut).toBe(true);
  expect(ran.scope_empty).toBe(true);
  expect(ran.groupAlive).not.toBe(true);
}, 40_000);

it("refuses the scope when the entry is killed before its handshake", async () => {
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { scope_empty?: boolean; groupAlive?: boolean }
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  const dir = tmp("r7-ext-outer");
  const marker = join(dir, "kid-pid");
  mkdirSync(dir, { recursive: true });
  writeFileSync(marker, "0\n");
  const payload = JSON.stringify({
    argv: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, String(process.pid)); try{require("fs").closeSync(3)}catch(e){}; setInterval(() => {}, 1000)`],
    cwd: dir,
    timeoutMs: 30_000,
    marker: "c1ext-outer",
  });
  let kidPid = 0;
  try {
    const ran = defaultExternalSpawn([process.execPath, repoPath("gate/driver/external-exec.mjs")], {
      input: payload,
      env: { PATH: process.env.PATH ?? "" },
      timeoutMs: 400,
    });
    kidPid = Number(readFileSync(marker, "utf8"));
    expect(ran.scope_empty).toBe(false);
    expect(ran.groupAlive).toBe(true);
  } finally {
    killPid(kidPid);
  }
}, 20_000);
