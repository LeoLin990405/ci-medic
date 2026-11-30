// R12-02: a pending quarantine record is durable before spawn, across CLI processes.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { git } from "../../helpers/proc.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";
import { gateStateRoot, serializeExternalGate } from "./external-suite-lock.js";

serializeExternalGate();
const tmp = useTmpDirs();
const SCENARIO = "probe";

function gateRoot(): string {
  return gateStateRoot();
}

function quarantinePath(): string {
  return join(gateRoot(), "external.quarantine");
}

function clearQuarantine(): void {
  rmSync(quarantinePath(), { recursive: true, force: true });
}

function committed(): { repo: string; sha: string; runner: string } {
  const repo = tmp("r12-scope-repo");
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "clean");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = join(repo, "runner-private");
  mkdirSync(runner);
  return { repo, sha, runner };
}

function externalInput(repo: string, sha: string, runner: string): Record<string, unknown> {
  return {
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner,
    mainManifest: [{ scenario: SCENARIO, argv: ["node", "check.js"], needs: [], timeout_s: 30 }],
    candidateManifest: [],
    surfaceApproved: false,
  };
}

function waitExit(child: ChildProcess, ms: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, ms);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

it("recovers a pending quarantine once the interrupted scope is proven empty", async () => {
  clearQuarantine();
  const { repo, sha, runner } = committed();
  const dir = tmp("r12-scope-kill");
  const inputPath = join(dir, "input.json");
  const alive = join(dir, "alive");
  const secondResult = join(dir, "second.json");
  const script = join(dir, "roles.mjs");
  writeFileSync(inputPath, JSON.stringify(externalInput(repo, sha, runner)));
  const driverHref = pathToFileURL(repoPath("gate/driver/external.mjs")).href;
  writeFileSync(script, [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "const [role, driverHref, inputPath, alivePath, resultPath] = process.argv.slice(2);",
    "const { runExternal } = await import(driverHref);",
    "const input = JSON.parse(readFileSync(inputPath, 'utf8'));",
    "try {",
    "  if (role === 'victim') {",
    "    runExternal({ ...input, id: 'victim' }, {",
    "      spawn() {",
    "        writeFileSync(alivePath, 'alive\\n');",
    "        const deadline = Date.now() + 20000;",
    "        while (Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);",
    "        return { status: 0, stdout: '', scope_empty: false, groupAlive: true };",
    "      },",
    "    });",
    "  } else {",
    "    let spawns = 0;",
    "    const result = runExternal({ ...input, id: 'next' }, {",
    "      spawn() {",
    "        spawns += 1;",
    "        return { status: 0, stdout: '', scope_empty: true };",
    "      },",
    "    });",
    "    writeFileSync(resultPath, JSON.stringify({ ok: result.ok, lines: result.lines, spawns }));",
    "  }",
    "} catch (error) {",
    "  writeFileSync(resultPath, JSON.stringify({ ok: false, lines: [String(error)], spawns: -1, thrown: true }));",
    "}",
    "",
  ].join("\n"));
  const errFd = openSync(join(dir, "victim.err"), "w");
  const victim = spawn(process.execPath, [script, "victim", driverHref, inputPath, alive, secondResult], {
    stdio: ["ignore", "ignore", errFd],
  });
  try {
    const aliveDeadline = Date.now() + 10_000;
    while (!existsSync(alive) && Date.now() < aliveDeadline) spawnSync("/bin/sleep", ["0.02"]);
    expect(existsSync(alive)).toBe(true);
    spawnSync("/bin/sleep", ["0.2"]);
    expect(existsSync(quarantinePath())).toBe(true);
    const pending = JSON.parse(readFileSync(quarantinePath(), "utf8")) as { pending?: boolean };
    expect(pending.pending).toBe(true);
    victim.kill("SIGKILL");
    await waitExit(victim, 5_000);
    const ran = spawnSync(process.execPath, [script, "next", driverHref, inputPath, alive, secondResult], { encoding: "utf8" });
    const body = JSON.parse(readFileSync(secondResult, "utf8")) as { ok: boolean; spawns: number; lines: string[] };
    expect(ran.status, ran.stderr).toBe(0);
    expect(body.spawns).toBe(1);
    expect(body.ok).toBe(true);
    expect(existsSync(quarantinePath())).toBe(false);
  } finally {
    try { victim.kill("SIGKILL"); } catch { /* already gone */ }
    await waitExit(victim, 2_000);
    closeSync(errFd);
    clearQuarantine();
  }
}, 20_000);

it("refuses a fresh cli when the pending quarantine record cannot be written", () => {
  clearQuarantine();
  const { repo, sha, runner } = committed();
  const dir = tmp("r12-scope-write");
  const inputPath = join(dir, "input.json");
  const script = join(dir, "write-fail.mjs");
  writeFileSync(inputPath, JSON.stringify(externalInput(repo, sha, runner)));
  const driverHref = pathToFileURL(repoPath("gate/driver/external.mjs")).href;
  writeFileSync(script, [
    "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { dirname } from 'node:path';",
    "const [driverHref, inputPath, resultPath, quarantinePath] = process.argv.slice(2);",
    "const { runExternal } = await import(driverHref);",
    "const input = JSON.parse(readFileSync(inputPath, 'utf8'));",
    "mkdirSync(dirname(quarantinePath), { recursive: true });",
    "try { mkdirSync(quarantinePath); } catch (error) { if (!error || error.code !== 'EEXIST') throw error; }",
    "let spawns = 0;",
    "try {",
    "  const result = runExternal({ ...input, id: 'write-fail' }, {",
    "    spawn() {",
    "      spawns += 1;",
    "      return { status: 0, stdout: '', scope_empty: false };",
    "    },",
    "  });",
    "  writeFileSync(resultPath, JSON.stringify({ ok: result.ok, lines: result.lines, spawns }));",
    "} catch (error) {",
    "  writeFileSync(resultPath, JSON.stringify({ ok: false, lines: [String(error)], spawns, thrown: true }));",
    "}",
    "",
  ].join("\n"));
  const runOnce = (name: string) => {
    const resultPath = join(dir, `${name}.json`);
    const ran = spawnSync(process.execPath, [script, driverHref, inputPath, resultPath, quarantinePath()], { encoding: "utf8" });
    const body = JSON.parse(readFileSync(resultPath, "utf8")) as { ok: boolean; lines: string[]; spawns: number };
    expect(ran.status, ran.stderr).toBe(0);
    expect(body.lines).toEqual(["quarantine record failed"]);
    expect(body.spawns).toBe(0);
    expect(body.ok).toBe(false);
  };
  try {
    runOnce("current");
    runOnce("fresh");
  } finally {
    clearQuarantine();
  }
});
