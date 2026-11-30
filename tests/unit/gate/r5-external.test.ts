// R5-04: process custody, first candidate manifest, record boundaries, and CLI keys.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";

// External fixtures clone a git repo and take the shared lock; under a loaded
// host one case can exceed Vitest's 5s default.
vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { git, node } from "../../helpers/proc.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";
import { gateStateRoot, serializeExternalGate } from "./external-suite-lock.js";

serializeExternalGate();
const tmp = useTmpDirs();
const SCENARIO = "probe";
const STAGED = join(gateStateRoot(), "bin", "external-exec.mjs");

function row(argv: string[]) {
  return { scenario: SCENARIO, argv, needs: [] as string[], timeout_s: 30 };
}

function commitFile(repo: string, rel: string, text: string, message: string): string {
  const abs = join(repo, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

it("does not treat a missing process list as an empty scope", async () => {
  const executePayload = await importOrFail<
    (
      payload: { argv: string[]; marker?: string },
      spawn?: () => { status: number | null; pid?: number },
      scan?: () => { ok: boolean; rows?: Array<{ pid: number; marker?: string }> },
    ) => { scope_empty?: boolean; groupAlive?: boolean }
  >("gate/driver/external-exec.mjs", "executePayload");
  const denied = executePayload(
    { argv: ["true"], marker: "c1ext-denied" },
    () => ({ status: 0, pid: 4242 }),
    () => ({ ok: false }),
  );
  expect(denied.scope_empty).toBe(false);
  expect(denied.groupAlive).toBe(true);

  const marked = executePayload(
    { argv: ["true"], marker: "c1ext-marked" },
    () => ({ status: 0, pid: 4242 }),
    () => ({ ok: true, rows: [{ pid: 99, marker: "c1ext-marked" }] }),
  );
  expect(marked.scope_empty).toBe(false);
  expect(marked.groupAlive).toBe(true);

  const clear = executePayload(
    { argv: ["true"], marker: "c1ext-clear" },
    () => ({ status: 0, pid: 4242 }),
    () => ({ ok: true, rows: [] }),
  );
  expect(clear.scope_empty).toBe(true);
  expect(clear.groupAlive).toBe(false);
});

it("reaps the detached group on a normal exit when the scanner cannot list", async () => {
  const executePayload = await importOrFail<
    (
      payload: { argv: string[]; marker?: string },
      spawn?: () => { status: number | null; pid?: number },
      scan?: () => { ok: boolean },
    ) => { scope_empty?: boolean; groupAlive?: boolean }
  >("gate/driver/external-exec.mjs", "executePayload");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  const pid = child.pid ?? 0;
  expect(pid).toBeGreaterThan(0);
  try {
    const result = executePayload(
      { argv: ["true"], marker: "c1ext-reap" },
      () => ({ status: 0, pid }),
      () => ({ ok: false }),
    );
    expect(result.scope_empty).toBe(false);
    expect(result.groupAlive).toBe(true);
    let alive = true;
    for (let i = 0; i < 40; i += 1) {
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(alive).toBe(false);
  } finally {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
});

it("keeps the checkout and writes no done file when emptiness is not proven", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[], opts: { input: string }) => { status: number; stdout: string; scope_empty?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const repo = tmp("r5-ext-scope");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "marker.txt"), "clean\n");
  git(repo, "add", "marker.txt");
  git(repo, "commit", "--quiet", "-m", "clean");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = join(repo, "runner-private");
  mkdirSync(runner);
  let cwd = "";
  const result = runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner,
    id: "run-scope",
    mainManifest: [row(["node", "check.js"])],
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn(_argv, opts) {
      cwd = (JSON.parse(opts.input) as { cwd?: string }).cwd ?? "";
      return { status: 0, stdout: "", scope_empty: false };
    },
  });
  try {
    expect(result.ok).toBe(false);
    expect(result.lines.join("\n")).toMatch(/scope unproven|process group/);
    expect(result.lines.join("\n")).not.toContain("PASS");
    expect(() => readFileSync(join(runner, "runs/run-scope.done"), "utf8")).toThrow();
    expect(statSync(cwd).isDirectory()).toBe(true);
  } finally {
    if (cwd) rmSync(cwd, { recursive: true, force: true });
    const mod = await import(pathToFileURL(repoPath("gate/driver/external.mjs")).href) as {
      confirmExternalScopeEmpty?: () => boolean;
    };
    if (typeof mod.confirmExternalScopeEmpty === "function") mod.confirmExternalScopeEmpty();
  }
});

it("stages an executable helper outside an unreadable runner", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[]) => { status: number; stdout: string; scope_empty?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const repo = tmp("r5-ext-stage");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "marker.txt"), "clean\n");
  git(repo, "add", "marker.txt");
  git(repo, "commit", "--quiet", "-m", "clean");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = join(repo, "runner-private");
  mkdirSync(join(runner, "runs"), { recursive: true });
  let entry = "";
  runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner,
    id: "run-stage",
    mainManifest: [row(["node", "check.js"])],
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn(argv) {
      entry = argv.at(-2) ?? "";
      return { status: 0, stdout: "", scope_empty: true, scope: true };
    },
  });
  expect(entry).toBe(STAGED);
  expect(entry.startsWith(runner)).toBe(false);
  const mode = statSync(entry).mode;
  expect(mode & 0o005).toBe(0o005);
  expect(readFileSync(entry, "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
});

it("runs a candidate manifest that main does not have yet", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[], opts: { input: string }) => { status: number; stdout: string; scope_empty?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const repo = tmp("r5-ext-first");
  git(repo, "init", "--quiet", "-b", "main");
  const base = commitFile(repo, "README.md", "base\n", "base");
  mkdirSync(join(repo, "gate"), { recursive: true });
  writeFileSync(join(repo, "gate/external.json"), `${JSON.stringify({ scenarios: [row(["node", "dirty.js"])] })}\n`);
  let dirtyArgv: string[] = [];
  const dirty = runExternal({
    formal: true,
    scenario: SCENARIO,
    modeExternal: true,
    sha: base,
    repo,
    runner: repo,
    id: "run-dirty",
    candidateManifest: [row(["node", "candidate.js"])],
    surfaceApproved: true,
  }, {
    spawn(_argv, opts) {
      dirtyArgv = (JSON.parse(opts.input) as { argv?: string[] }).argv ?? [];
      return { status: 0, stdout: "", scope_empty: true, scope: true };
    },
  });
  expect(dirty.ok, dirty.lines.join("\n")).toBe(true);
  expect(dirtyArgv).toEqual(["node", "candidate.js"]);

  git(repo, "checkout", "--quiet", "-b", "add");
  const sha = commitFile(repo, "gate/external.json", `${JSON.stringify({ scenarios: [row(["node", "candidate.js"])] })}\n`, "add manifest");
  git(repo, "checkout", "--quiet", "main");
  let argv: string[] = [];
  const result = runExternal({
    formal: true,
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner: repo,
    id: "run-first",
    candidateManifest: [row(["node", "candidate.js"])],
    surfaceApproved: true,
  }, {
    spawn(_argv, opts) {
      argv = (JSON.parse(opts.input) as { argv?: string[] }).argv ?? [];
      return { status: 0, stdout: "", scope_empty: true, scope: true };
    },
  });
  expect(result.ok, result.lines.join("\n")).toBe(true);
  expect(argv).toEqual(["node", "candidate.js"]);
  const record = readFileSync(join(repo, "reports/external", sha, `${SCENARIO}.txt`), "utf8");
  expect(record.startsWith(`PASS\n${sha}\n${SCENARIO}\n`)).toBe(true);
  expect(record).toContain(`command: ${JSON.stringify(["node", "candidate.js"])}`);
});

it("keeps candidate needs and timeout when the approved argv matches main", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[], opts: { input: string }) => { status: number; stdout: string; scope_empty?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const repo = tmp("r7-ext-same-argv");
  git(repo, "init", "--quiet", "-b", "main");
  const same = ["node", "check.js"];
  commitFile(repo, "gate/external.json", `${JSON.stringify({ scenarios: [{ scenario: SCENARIO, argv: same, needs: [], timeout_s: 30 }] })}\n`, "main row");
  let seen: { timeoutMs?: number; env?: Record<string, string> } = {};
  const result = runExternal({
    formal: true,
    scenario: SCENARIO,
    modeExternal: true,
    sha: git(repo, "rev-parse", "HEAD"),
    repo,
    runner: repo,
    id: "run-same-argv",
    candidateManifest: [{ scenario: SCENARIO, argv: same, needs: ["key:EXTRA"], timeout_s: 9 }],
    surfaceApproved: true,
    keys: { EXTRA: "from-candidate" },
  }, {
    spawn(_argv, opts) {
      seen = JSON.parse(opts.input) as { timeoutMs?: number; env?: Record<string, string> };
      return { status: 0, stdout: "", scope_empty: true, scope: true };
    },
  });
  expect(result.ok, result.lines.join("\n")).toBe(true);
  expect(seen.timeoutMs).toBe(9_000);
  expect(seen.env?.EXTRA).toBe("from-candidate");
});

it("binds an approved command update to the candidate sha", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: (argv: string[], opts: { input: string }) => { status: number; stdout: string; scope_empty?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const repo = tmp("r5-ext-update");
  git(repo, "init", "--quiet", "-b", "main");
  commitFile(repo, "gate/external.json", `${JSON.stringify({ scenarios: [row(["node", "check.js"])] })}\n`, "main command");
  git(repo, "checkout", "--quiet", "-b", "update");
  const sha = commitFile(repo, "gate/external.json", `${JSON.stringify({ scenarios: [row(["node", "candidate.js"])] })}\n`, "update command");
  git(repo, "checkout", "--quiet", "main");
  let approved: string[] = [];
  const updated = runExternal({
    formal: true,
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner: repo,
    id: "run-update",
    candidateManifest: [row(["node", "candidate.js"])],
    surfaceApproved: true,
  }, {
    spawn(_argv, opts) {
      approved = (JSON.parse(opts.input) as { argv?: string[] }).argv ?? [];
      return { status: 0, stdout: "", scope_empty: true, scope: true };
    },
  });
  expect(updated.ok, updated.lines.join("\n")).toBe(true);
  expect(approved).toEqual(["node", "candidate.js"]);
  const record = readFileSync(join(repo, "reports/external", sha, `${SCENARIO}.txt`), "utf8");
  expect(record).toContain(sha);
  expect(record).toContain(`command: ${JSON.stringify(["node", "candidate.js"])}`);

  let kept: string[] = [];
  const unapproved = runExternal({
    formal: true,
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner: repo,
    id: "run-old",
    candidateManifest: [row(["node", "candidate.js"])],
    surfaceApproved: false,
  }, {
    spawn(_argv, opts) {
      kept = (JSON.parse(opts.input) as { argv?: string[] }).argv ?? [];
      return { status: 0, stdout: "", scope_empty: true, scope: true };
    },
  });
  expect(unapproved.ok, unapproved.lines.join("\n")).toBe(true);
  expect(kept).toEqual(["node", "check.js"]);
}, 20_000);

it("redacts an injected credential shorter than 8 code units", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: () => { status: number; stdout: string; stderr: string; scope_empty?: boolean } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const repo = tmp("r5-ext-short");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "marker.txt"), "clean\n");
  git(repo, "add", "marker.txt");
  git(repo, "commit", "--quiet", "-m", "clean");
  const sha = git(repo, "rev-parse", "HEAD");
  const secret = "shortky";
  const runner = join(repo, "runner-private");
  mkdirSync(runner);
  const result = runExternal({
    scenario: SCENARIO,
    modeExternal: true,
    sha,
    repo,
    runner,
    id: "run-short",
    keys: { TOKEN: secret },
    mainManifest: [{ scenario: SCENARIO, argv: ["node", "check.js"], needs: ["key:TOKEN"], timeout_s: 30 }],
    candidateManifest: [],
    surfaceApproved: false,
  }, {
    spawn() {
      return { status: 0, stdout: `see ${secret}\n`, stderr: secret, scope_empty: true };
    },
  });
  const text = result.lines.join("\n");
  expect(text).not.toContain(secret);
  expect(text).toContain("[REDACTED:known_secret]");
});

it("rejects a raw --key argument and does not echo the value", async () => {
  const secret = "cli-secret-value";
  const result = node(repoPath("gate/driver/index.mjs"), [
    "external",
    "--repo", repoPath("."),
    "--scenario", SCENARIO,
    "--sha", git(repoPath("."), "rev-parse", "HEAD"),
    "--key", `TOKEN=${secret}`,
  ]);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toMatch(/keys-file|keys-fd/);
  expect(`${result.stderr}\n${result.stdout}`).not.toContain(secret);
});

it("does not copy a recording through a symlinked external directory", async () => {
  const runExternal = await importOrFail<
    (input: Record<string, unknown>, deps: { spawn: () => { status: number; stdout: string } }) => { ok: boolean; lines: string[] }
  >("gate/driver/external.mjs", "runExternal");
  const repo = tmp("r5-ext-link");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "marker.txt"), "clean\n");
  git(repo, "add", "marker.txt");
  git(repo, "commit", "--quiet", "-m", "clean");
  const sha = git(repo, "rev-parse", "HEAD");
  const video = join(repo, "video.bin");
  writeFileSync(video, "frame-bytes");
  const outside = tmp("r5-ext-outside");
  symlinkSync(outside, `${repo}.gate-external`);
  let spawned = false;
  try {
    const result = runExternal({
      scenario: SCENARIO,
      modeExternal: true,
      sha,
      repo,
      runner: join(repo, "runner-private"),
      id: "run-link",
      recordPath: video,
      mainManifest: [{ scenario: SCENARIO, argv: ["node", "check.js"], needs: ["record"], timeout_s: 30 }],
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
    expect(result.lines.join("\n")).toMatch(/record/);
    expect(() => statSync(join(outside, "run-link", "in", "video.bin"))).toThrow();
  } finally {
    loosen(outside);
  }
});

function loosen(dir: string): void {
  try { chmodSync(dir, 0o755); } catch { /* already gone */ }
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const path = join(dir, name);
    try {
      if (statSync(path).isDirectory()) loosen(path);
      else chmodSync(path, 0o644);
    } catch { /* a leftover symlink is not followed */ }
  }
}
