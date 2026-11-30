// R13-04: external scope custody is proven by an inode and a startup handoff,
// the test suite runs on an isolated state root, and an explicit self-check
// refuses a formal runner before it writes anything.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { confirmExternalScopeEmpty, runExternal } from "../../../gate/driver/external.mjs";
import { git } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { gateStateRoot, serializeExternalGate } from "./external-suite-lock.js";
import { plantLiveDriver } from "./plant-driver.js";

serializeExternalGate();
const tmp = useTmpDirs();
const SCENARIO = "probe";
const SHARED_ROOT = join(tmpdir(), "cimedic-gate");

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function fixtureRepo(): { repo: string; sha: string; runner: string } {
  const repo = tmp("r13-custody-repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "--quiet", "-b", "main");
  plantLiveDriver(repo);
  put(repo, "package.json", `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0" })}\n`);
  put(repo, "package-lock.json", `${JSON.stringify({ name: "fixture", lockfileVersion: 3, packages: { "": { name: "fixture" } } })}\n`);
  put(repo, "gate/required-suites.json", `${JSON.stringify(["unit"])}\n`);
  put(repo, "tests/unit/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
  const sha = commitAll(repo, "fixture");
  const runner = tmp("r13-custody-runner");
  mkdirSync(runner, { recursive: true });
  return { repo, sha, runner };
}

function commitAll(repo: string, message: string): string {
  git(repo, "add", "-A");
  const dirty = git(repo, "status", "--porcelain");
  if (dirty) git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD");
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

function quarantinePath(): string {
  return join(gateStateRoot(), "external.quarantine");
}

function readRecord(): Record<string, unknown> {
  return JSON.parse(readFileSync(quarantinePath(), "utf8")) as Record<string, unknown>;
}

/** A scope file the runner created, plus the record a real run would leave. */
function recordedScope(marker: string): { path: string; dev: number; ino: number } {
  const dir = join(gateStateRoot(), "scopes");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${marker}.scope`);
  writeFileSync(path, "scope\n");
  const st = lstatSync(path);
  return { path, dev: st.dev, ino: st.ino };
}

function writeRecord(scope: { path: string; dev: number; ino: number }, marker: string, extra: Record<string, unknown>): void {
  const mine = typeof process.getuid === "function" ? process.getuid() : -1;
  writeFileSync(quarantinePath(), `${JSON.stringify({
    marker,
    scopePath: scope.path,
    scopeDev: scope.dev,
    scopeIno: scope.ino,
    externalUid: mine,
    ...extra,
  })}\n`);
}

it("recovers a pre-handoff pending record whose scope is provably empty", () => {
  const { repo, sha, runner } = fixtureRepo();
  const ran = runExternal(externalInput(repo, sha, runner), {
    // A pre-handoff kill: the child never reported the scope it opened.
    spawn() {
      return { status: null, signal: "SIGKILL", stdout: "", stderr: "", scope_empty: false, groupAlive: true };
    },
  });
  expect(ran.ok).toBe(false);
  expect(ran.lines).toContain("external scope unproven");
  expect(existsSync(quarantinePath())).toBe(true);
  expect(readRecord().pending).toBe(true);
  // The handoff never happened, but the recorded scope inode is empty and the
  // ledger is quiet, so R20-01 proves the interrupted run clean and releases it.
  expect(confirmExternalScopeEmpty()).toBe(true);
  expect(existsSync(quarantinePath())).toBe(false);
  const next = runExternal(externalInput(repo, sha, runner), {
    spawn() { return { status: 0, stdout: "", scope_empty: true, scope: true }; },
  });
  expect(next.ok).toBe(true);
});

it("keeps the quarantine when another file sits at the recorded scope path", () => {
  const scope = recordedScope("c1ext-r13-swap");
  writeRecord(scope, "c1ext-r13-swap", { pending: false, handoff: true });
  // A replacement file at the same path, with a different inode.
  rmSync(scope.path, { force: true });
  writeFileSync(scope.path, "replacement\n");
  expect(lstatSync(scope.path).ino).not.toBe(scope.ino);
  expect(confirmExternalScopeEmpty()).toBe(false);
  expect(existsSync(quarantinePath())).toBe(true);
});

it("clears the quarantine only for the recorded inode, held by nobody", () => {
  const scope = recordedScope("c1ext-r13-clean");
  writeRecord(scope, "c1ext-r13-clean", { pending: false, handoff: true });
  expect(confirmExternalScopeEmpty()).toBe(true);
  expect(existsSync(quarantinePath())).toBe(false);
});

it("proves an absent external uid without reading another account's descriptors", () => {
  const scope = recordedScope("c1ext-r13-uid");
  writeFileSync(quarantinePath(), `${JSON.stringify({
    marker: "c1ext-r13-uid",
    scopePath: scope.path,
    scopeDev: scope.dev,
    scopeIno: scope.ino,
    pending: false,
    handoff: true,
    // A uid outside the host's range, so no process can hold the scope.
    externalUid: 2 ** 30,
  })}\n`);
  // The dedicated-uid scan is a stronger boundary than an lsof view this
  // non-owner runner may not have. No process of that uid is a proof.
  expect(confirmExternalScopeEmpty()).toBe(true);
  expect(existsSync(quarantinePath())).toBe(false);
});

it("hands the scope identity to the entry and clears a proven run's record", () => {
  const { repo, sha, runner } = fixtureRepo();
  const seen: Record<string, unknown> = {};
  const ran = runExternal(externalInput(repo, sha, runner), {
    spawn(_argv, opts) {
      const payload = JSON.parse(opts.input) as { scopePath?: string; scopeDev?: number; scopeIno?: number };
      seen.path = payload.scopePath;
      const st = typeof payload.scopePath === "string" && existsSync(payload.scopePath)
        ? lstatSync(payload.scopePath)
        : null;
      seen.matches = st !== null && st.dev === payload.scopeDev && st.ino === payload.scopeIno;
      return {
        status: 0,
        stdout: "",
        scope_empty: true,
        scope: st !== null && st.dev === payload.scopeDev && st.ino === payload.scopeIno,
        uid: typeof process.getuid === "function" ? process.getuid() : -1,
      };
    },
  });
  expect(ran.ok).toBe(true);
  expect(seen.matches).toBe(true);
  // A proven run clears its own record.
  expect(existsSync(quarantinePath())).toBe(false);
}, 20_000);

it("runs the external state inside an isolated root, never the shared one", () => {
  const { repo, sha, runner } = fixtureRepo();
  let staged = "";
  runExternal(externalInput(repo, sha, runner), {
    spawn(argv) {
      staged = argv[argv.length - 2] ?? "";
      return { status: 0, stdout: "", scope_empty: true, scope: true };
    },
  });
  expect(staged.startsWith(gateStateRoot())).toBe(true);
  expect(staged).toContain(join("bin", "external-exec.mjs"));
  expect(staged.startsWith(SHARED_ROOT)).toBe(false);
  expect(existsSync(join(SHARED_ROOT, "external.quarantine"))).toBe(false);
});

function selfCheckFixture(): { repo: string; sha: string; runner: string; runs: string } {
  const { repo, sha } = fixtureRepo();
  const runner = tmp("r13-self-runner");
  git(repo, "clone", "--quiet", repo, runner);
  plantLiveDriver(runner);
  commitAll(runner, "runner");
  const runs = join(runner, "runs");
  mkdirSync(runs, { recursive: true });
  return { repo, sha, runner, runs };
}

it("refuses a self-check aimed at an intact formal runner before any write", () => {
  const { repo, sha, runner, runs } = selfCheckFixture();
  const calls: string[][] = [];
  const err = { text: "" };
  const result = executeGate(repo, sha, ["--self-check", "--runner", runner, "--test-expose-host-path"], {
    exec(argv: string[]) {
      calls.push([...argv]);
      return { status: 0, stdout: "", stderr: "" };
    },
    stdout: { write() { /* unused */ } },
    stderr: { write(chunk: string) { err.text += chunk; } },
  }) as { code: number };
  expect(result.code).toBe(1);
  expect(err.text).toContain("self-check cannot target formal runner");
  expect(readdirSync(runs)).toEqual([]);
  expect(calls).toEqual([]);
});

it("writes the self-check .done fault only from a test entrypoint", () => {
  const { repo, sha } = fixtureRepo();
  // A scratch runner, not a formal checkout: the self-check is allowed to run.
  const runner = tmp("r13-fault-runner");
  mkdirSync(join(runner, "gate", "tools"), { recursive: true });
  const runs = join(runner, "runs");
  mkdirSync(runs, { recursive: true });
  const calls: string[][] = [];
  const err = { text: "" };
  // Production argv is refused before any run state. The write exists only when
  // the test entry passes the fault in as a dependency.
  const refused = executeGate(repo, sha, ["--self-check", "--runner", runner, "--test-fault", "selfcheck-write-runner-done"], {
    exec(argv: string[]) {
      calls.push([...argv]);
      return { status: 0, stdout: "", stderr: "" };
    },
    stdout: { write() { /* unused */ } },
    stderr: { write(chunk: string) { err.text += chunk; } },
  }) as { code: number };
  expect(refused.code).toBe(1);
  expect(err.text).toContain("test-mode refused");
  expect(calls).toEqual([]);
  expect(readdirSync(runs).filter((name) => name.endsWith(".done"))).toEqual([]);
  executeGate(repo, sha, ["--self-check", "--runner", runner], {
    testMode: true,
    testFault: "selfcheck-write-runner-done",
    exec(argv: string[]) {
      calls.push([...argv]);
      return { status: 0, stdout: "", stderr: "" };
    },
    stdout: { write() { /* unused */ } },
    stderr: { write(chunk: string) { err.text += chunk; } },
  });
  const dones = readdirSync(runs).filter((name) => name.endsWith(".done"));
  expect(dones.some((name) => readFileSync(join(runs, name), "utf8").includes("self-check"))).toBe(true);
}, 20_000);

it("releases a pending record when the recorded scope is still empty", () => {
  const { repo, sha, runner } = fixtureRepo();
  const ran = runExternal(externalInput(repo, sha, runner), {
    // The scope looks empty, but the entry never confirmed the recorded inode.
    spawn() { return { status: 0, stdout: "", scope_empty: true, scope: false }; },
  });
  expect(ran.ok).toBe(false);
  expect(ran.lines).toContain("external scope unproven");
  expect(existsSync(quarantinePath())).toBe(true);
  expect(readRecord().pending).toBe(true);
  // A mismatched handshake is not proof of a live child: the recorded scope
  // inode is still the empty file this run created.
  expect(confirmExternalScopeEmpty()).toBe(true);
  expect(existsSync(quarantinePath())).toBe(false);
});

it("reclaims a crashed holder's lock without deadlocking", () => {
  const lockDir = join(gateStateRoot(), "external.lock.d");
  mkdirSync(lockDir, { recursive: true });
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  writeFileSync(join(lockDir, "holder"), `${dead.pid} deadbeefdeadbeef\n`);
  const started = Date.now();
  // No quarantine record: confirmation acquires (reclaiming the dead holder) and returns.
  expect(confirmExternalScopeEmpty()).toBe(true);
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(existsSync(lockDir)).toBe(false);
});

it("reclaims a holder-less lock dir left by a crash before the holder write", () => {
  const lockDir = join(gateStateRoot(), "external.lock.d");
  mkdirSync(lockDir, { recursive: true });
  // An empty lock dir older than the grace window is a crashed publisher, not a live one.
  const old = new Date(Date.now() - 60_000);
  utimesSync(lockDir, old, old);
  const started = Date.now();
  expect(confirmExternalScopeEmpty()).toBe(true);
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(existsSync(lockDir)).toBe(false);
});

it("concurrent recoverers of a crashed lock never overlap", async () => {
  const { repo, sha, runner } = fixtureRepo();
  const root = gateStateRoot();
  const lockDir = join(root, "external.lock.d");
  mkdirSync(lockDir, { recursive: true });
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  writeFileSync(join(lockDir, "holder"), `${dead.pid} deadbeefdeadbeef\n`);

  const dir = tmp("r13-custody-race");
  const inputPath = join(dir, "input.json");
  const script = join(dir, "recover.mjs");
  const overlap = join(dir, "overlap");
  const active = join(root, "active.txt");
  writeFileSync(inputPath, JSON.stringify(externalInput(repo, sha, runner)));
  const driverHref = pathToFileURL(new URL("../../../gate/driver/external.mjs", import.meta.url).pathname).href;
  writeFileSync(script, [
    "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { spawnSync } from 'node:child_process';",
    "const [driverHref, inputPath, id, resultPath, activePath, overlapPath] = process.argv.slice(2);",
    "const { runExternal } = await import(driverHref);",
    "const input = JSON.parse(readFileSync(inputPath, 'utf8'));",
    "const result = runExternal({ ...input, id }, {",
    "  spawn() {",
    "    if (existsSync(activePath) && readFileSync(activePath, 'utf8').trim() !== '') writeFileSync(overlapPath, 'overlap\\n');",
    "    writeFileSync(activePath, id);",
    "    spawnSync('/bin/sleep', ['0.15']);",
    "    writeFileSync(activePath, '');",
    "    return { status: 0, stdout: '', scope_empty: true, scope: true };",
    "  },",
    "});",
    "writeFileSync(resultPath, JSON.stringify({ ok: result.ok, lines: result.lines }));",
    "",
  ].join("\n"));
  const results = [join(dir, "a.json"), join(dir, "b.json")];
  const children = ["a", "b"].map((id, i) => spawn(process.execPath, [script, driverHref, inputPath, id, results[i] as string, active, overlap], {
    stdio: ["ignore", "ignore", "ignore"],
    env: { ...process.env },
  }));
  await Promise.all(children.map((child) => new Promise<void>((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 20_000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
  })));
  expect(existsSync(overlap), "two recoverers held the lock at once").toBe(false);
  for (const file of results) {
    const body = JSON.parse(readFileSync(file, "utf8")) as { ok: boolean; lines: string[] };
    expect(body.ok, body.lines.join("\n")).toBe(true);
  }
  expect(existsSync(lockDir)).toBe(false);
}, 30_000);
