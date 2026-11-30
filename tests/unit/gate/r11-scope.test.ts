// R11-03: quarantine is decided under the external lock, and the scope file exists before spawn.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { git } from "../../helpers/proc.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";
import { gateStateRoot, serializeExternalGate } from "./external-suite-lock.js";

serializeExternalGate();
const tmp = useTmpDirs();
const SCENARIO = "probe";

interface ExternalResult {
  ok: boolean;
  lines: string[];
}

function gateRoot(): string {
  return gateStateRoot();
}

function quarantinePath(): string {
  return join(gateRoot(), "external.quarantine");
}

function clearQuarantine(): void {
  rmSync(quarantinePath(), { recursive: true, force: true });
  const lock = join(gateRoot(), "external.lock.d");
  try {
    const info = lstatSync(lock);
    if (!info.isDirectory()) {
      rmSync(lock, { recursive: true, force: true });
      return;
    }
    const holder = Number(String(readFileSync(join(lock, "holder"), "utf8")).split(" ")[0]);
    if (!(holder > 0)) {
      rmSync(lock, { recursive: true, force: true });
      return;
    }
    try {
      process.kill(holder, 0);
    } catch {
      rmSync(lock, { recursive: true, force: true });
    }
  } catch {
    // The lock is already gone.
  }
}

function committed(): { repo: string; sha: string; runner: string } {
  const repo = tmp("r11-scope-repo");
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

it("blocks a waiter that is already inside the lock when the holder records quarantine", async () => {
  clearQuarantine();
  const runReady = repoPath("gate/driver/external.mjs");
  const { repo, sha, runner } = committed();
  const dir = tmp("r11-scope-race");
  const ready = join(dir, "ready");
  const go = join(dir, "go");
  const entered = join(dir, "entered");
  const holderResult = join(dir, "holder.json");
  const waiterResult = join(dir, "waiter.json");
  const inputPath = join(dir, "input.json");
  const script = join(dir, "roles.mjs");
  writeFileSync(inputPath, JSON.stringify(externalInput(repo, sha, runner)));
  writeFileSync(script, [
    "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { spawnSync } from 'node:child_process';",
    "const [role, driverHref, inputPath, readyPath, goPath, resultPath, enteredPath] = process.argv.slice(2);",
    "const { runExternal } = await import(driverHref);",
    "const input = JSON.parse(readFileSync(inputPath, 'utf8'));",
    "try {",
    "  if (role === 'holder') {",
    "    const result = runExternal({ ...input, id: 'holder' }, {",
    "      spawn() {",
    "        writeFileSync(readyPath, 'ready\\n');",
    "        const deadline = Date.now() + 15000;",
    "        while (!existsSync(goPath) && Date.now() < deadline) spawnSync('/bin/sleep', ['0.02']);",
    "        return { status: 0, stdout: '', scope_empty: false };",
    "      },",
    "    });",
    "    writeFileSync(resultPath, JSON.stringify({ ok: result.ok, lines: result.lines }));",
    "  } else {",
    "    let spawns = 0;",
    "    writeFileSync(enteredPath, 'entered\\n');",
    "    const result = runExternal({ ...input, id: 'waiter' }, {",
    "      spawn() {",
    "        spawns += 1;",
    "        return { status: 0, stdout: '', scope_empty: true };",
    "      },",
    "    });",
    "    writeFileSync(resultPath, JSON.stringify({ ok: result.ok, lines: result.lines, spawns }));",
    "  }",
    "} catch (error) {",
    "  writeFileSync(resultPath, JSON.stringify({ ok: false, lines: [String(error)], spawns: 0, thrown: true }));",
    "}",
    "",
  ].join("\n"));
  const driverHref = pathToFileURL(runReady).href;
  const args = [script, "holder", driverHref, inputPath, ready, go, holderResult, entered];
  const holderErr = openSync(join(dir, "holder.err"), "w");
  const waiterErr = openSync(join(dir, "waiter.err"), "w");
  const holder = spawn(process.execPath, args, { stdio: ["ignore", "ignore", holderErr] });
  let waiter: ChildProcess | undefined;
  try {
    const readyDeadline = Date.now() + 10_000;
    while (!existsSync(ready) && Date.now() < readyDeadline) spawnSync("/bin/sleep", ["0.02"]);
    expect(existsSync(ready)).toBe(true);
    waiter = spawn(process.execPath, [script, "waiter", driverHref, inputPath, ready, go, waiterResult, entered], {
      stdio: ["ignore", "ignore", waiterErr],
    });
    const enteredDeadline = Date.now() + 10_000;
    while (!existsSync(entered) && Date.now() < enteredDeadline) spawnSync("/bin/sleep", ["0.02"]);
    expect(existsSync(entered)).toBe(true);
    // runExternal takes the lock before checkout. This wait is inside that loop,
    // after the pre-loop quarantine check the holder has not written yet.
    spawnSync("/bin/sleep", ["0.4"]);
    expect(existsSync(waiterResult)).toBe(false);
    writeFileSync(go, "go\n");
    await waitExit(holder, 10_000);
    await waitExit(waiter, 10_000);
    const body = JSON.parse(readFileSync(waiterResult, "utf8")) as { spawns?: number; lines?: string[] };
    // The waiter re-checks the quarantine after taking the lock. The recorded
    // scope is empty, so R20-01 recovers it instead of refusing forever.
    expect(body.spawns).toBe(1);
    expect(body.lines?.join("\n") ?? "").not.toContain("external lock refused");
  } finally {
    try { writeFileSync(go, "go\n"); } catch { /* the directory is already gone */ }
    await waitExit(holder, 2_000);
    if (waiter) await waitExit(waiter, 2_000);
    closeSync(holderErr);
    closeSync(waiterErr);
    clearQuarantine();
  }
}, 20_000);

it("rejects the next run when recording quarantine fails", () => {
  clearQuarantine();
  const { repo, sha, runner } = committed();
  const dir = tmp("r11-scope-write-fail");
  const inputPath = join(dir, "input.json");
  const resultPath = join(dir, "result.json");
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
    "mkdirSync(quarantinePath);",
    "let calls = 0;",
    "const spawn = () => { calls += 1; return { status: 0, stdout: '', scope_empty: false }; };",
    "try {",
    "  const first = runExternal({ ...input, id: 'write-fail' }, { spawn });",
    "  const second = runExternal({ ...input, id: 'write-fail-next' }, { spawn });",
    "  writeFileSync(resultPath, JSON.stringify({ calls, first: first.lines, second: second.lines }));",
    "} catch (error) {",
    "  writeFileSync(resultPath, JSON.stringify({ calls, first: [String(error)], second: [], thrown: true }));",
    "}",
    "",
  ].join("\n"));
  try {
    const ran = spawnSync(process.execPath, [script, driverHref, inputPath, resultPath, quarantinePath()], { encoding: "utf8" });
    const body = JSON.parse(readFileSync(resultPath, "utf8")) as { calls: number; first: string[] };
    expect(ran.status, ran.stderr).toBe(0);
    expect(body.first).toContain("quarantine record failed");
    expect(body.calls).toBe(0);
  } finally {
    clearQuarantine();
  }
});

it("keeps quarantine when the recorded scope file is missing", async () => {
  clearQuarantine();
  const confirmExternalScopeEmpty = await importOrFail<() => boolean>(
    "gate/driver/external.mjs",
    "confirmExternalScopeEmpty",
  );
  const missing = join(tmp("r11-scope-missing"), "absent.scope");
  mkdirSync(gateRoot(), { recursive: true });
  writeFileSync(quarantinePath(), `${JSON.stringify({ marker: "c1ext-r11-missing", scopePath: missing })}\n`);
  try {
    expect(confirmExternalScopeEmpty()).toBe(false);
    expect(existsSync(quarantinePath())).toBe(true);
  } finally {
    clearQuarantine();
  }
});

it("creates a cross-uid scope file before the external command starts", async () => {
  clearQuarantine();
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[], opts: { input: string }) => { status: number; stdout: string; scope_empty: boolean } }) => ExternalResult
  >("gate/driver/external.mjs", "runExternal");
  const { repo, sha, runner } = committed();
  const seen = { exists: false, mode: 0, dirMode: 0 };
  try {
    runExternal(externalInput(repo, sha, runner), {
      spawn(_argv, opts) {
        const payload = JSON.parse(opts.input) as { scopePath?: string };
        const scopePath = typeof payload.scopePath === "string" ? payload.scopePath : "";
        seen.exists = scopePath.length > 0 && existsSync(scopePath);
        if (seen.exists) seen.mode = lstatSync(scopePath).mode & 0o777;
        const dir = dirname(scopePath);
        if (scopePath.length > 0 && existsSync(dir)) seen.dirMode = lstatSync(dir).mode & 0o777;
        return { status: 0, stdout: "", scope_empty: true };
      },
    });
    expect(seen.exists).toBe(true);
    expect(seen.mode & 0o002).toBe(0o002);
    expect(seen.dirMode & 0o002).toBe(0o002);
  } finally {
    clearQuarantine();
  }
});
