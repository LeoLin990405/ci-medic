// R10-04: a per-run scope survives setsid, a clean environment, and chdir("/").
// An unproven scope keeps the external identity blocked until it is confirmed empty.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { git } from "../../helpers/proc.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";
import { serializeExternalGate } from "./external-suite-lock.js";

serializeExternalGate();
const tmp = useTmpDirs();
const SCENARIO = "probe";

function committed(): { repo: string; sha: string; runner: string } {
  const repo = tmp("r10-scope-repo");
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "clean");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = join(repo, "runner-private");
  mkdirSync(runner);
  return { repo, sha, runner };
}

async function releaseIdentity(): Promise<void> {
  const mod = await import(pathToFileURL(repoPath("gate/driver/external.mjs")).href) as {
    confirmExternalScopeEmpty?: () => boolean;
  };
  if (typeof mod.confirmExternalScopeEmpty === "function") mod.confirmExternalScopeEmpty();
}

it("recovers a provably empty scope before the next external run", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: () => { status: number; stdout: string; scope_empty: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const { repo, sha, runner } = committed();
  const input = {
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner,
    mainManifest: [{ scenario: SCENARIO, argv: ["node", "check.js"], needs: [], timeout_s: 30 }],
    candidateManifest: [],
    surfaceApproved: false,
  };
  let calls = 0;
  try {
    const first = runExternal({ ...input, id: "run-quarantine-a" }, {
      spawn() {
        calls += 1;
        return { status: 0, stdout: "", scope_empty: false };
      },
    });
    expect(first.ok).toBe(false);
    expect(first.lines).toContain("external scope unproven");
    const second = runExternal({ ...input, id: "run-quarantine-b" }, {
      spawn() {
        calls += 1;
        return { status: 0, stdout: "", scope_empty: true };
      },
    });
    // R20-01: a pending record whose scope inode and ledger are provably
    // empty is recoverable under the same clean-scope proof as a timeout.
    expect(calls).toBe(2);
    expect(second.ok).toBe(true);
    expect(second.lines.join("\n")).not.toContain("external lock refused");
  } finally {
    await releaseIdentity();
  }
});

it("cleans up when the entry exits without a handshake", async () => {
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { scope_empty?: boolean }
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  const dir = tmp("r10-scope-cleanup");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "log");
  const script = join(dir, "external-exec.mjs");
  writeFileSync(log, "");
  writeFileSync(script, [
    "import { appendFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(log)}, process.argv.join(" ") + "\\n");`,
    "if (process.argv.includes('--cleanup')) process.exit(1);",
    "process.exit(0);",
    "",
  ].join("\n"));
  const ran = defaultExternalSpawn([process.execPath, script], {
    input: "{}",
    env: { PATH: process.env.PATH ?? "" },
    timeoutMs: 5_000,
  });
  expect(readFileSync(log, "utf8")).toContain("--cleanup");
  expect(ran.scope_empty).toBe(false);
});

it("sees a detached clean-env child that left the candidate cwd", async () => {
  const defaultExternalSpawn = await importOrFail<
    (argv: string[], opts: { input: string; env: Record<string, string>; timeoutMs: number }) => { scope_empty?: boolean }
  >("gate/driver/external.mjs", "defaultExternalSpawn");
  const dir = tmp("r10-scope-survivor");
  const marker = join(dir, "kid-pid");
  mkdirSync(dir, { recursive: true });
  const code = [
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    'const kid = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: ["ignore", "ignore", "ignore", "ignore", 4], env: {}, cwd: "/" });',
    "kid.unref();",
    "fs.writeFileSync(process.env.MARKER, String(kid.pid || 0));",
    "process.exit(0);",
  ].join("\n");
  let kidPid = 0;
  try {
    const ran = defaultExternalSpawn([process.execPath, repoPath("gate/driver/external-exec.mjs")], {
      input: JSON.stringify({
        argv: [process.execPath, "-e", code],
        env: { MARKER: marker },
        timeoutMs: 5_000,
        marker: "c1ext-r10-survivor",
      }),
      env: { PATH: process.env.PATH ?? "" },
      timeoutMs: 15_000,
    });
    kidPid = Number(readFileSync(marker, "utf8"));
    expect(kidPid).toBeGreaterThan(0);
    expect(ran.scope_empty).toBe(false);
  } finally {
    if (kidPid > 0) {
      try { process.kill(-kidPid, "SIGKILL"); } catch { /* already gone */ }
      try { process.kill(kidPid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
}, 20_000);
