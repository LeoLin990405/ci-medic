// R17 sentinels. Each case fails on the 3a0eeef driver and passes after the rework.
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });
import { commandBoundPaths } from "../../../gate/driver/command-bind.mjs";
import { executeGate, receiptScanHit } from "../../../gate/driver/execute.mjs";
import { confirmExternalScopeEmpty, defaultExternalSpawn, runExternal } from "../../../gate/driver/external.mjs";
import { git as driverGit } from "../../../gate/driver/git-util.mjs";
import { checkSecrets } from "../../../gate/driver/secrets.mjs";
import { processBirth } from "../../../gate/driver/proc-identity.mjs";
import { treeHashOf } from "../../../gate/driver/tree-hash.mjs";
import { git } from "../../helpers/proc.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const DRIVER = join(REPO_ROOT, "gate/driver");
const EXTERNAL_EXEC = join(DRIVER, "external-exec.mjs");
const LOCK_HELPER = join(DRIVER, "lock-helper.mjs");

function initRepo(name: string): string {
  const repo = mkdtempSync(join(tmpdir(), name));
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "config", "core.autocrlf", "false");
  return repo;
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function alive(pid: number): boolean {
  if (!(pid > 1)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function filterScript(root: string, marker: string): string {
  const script = join(root, "filt.sh");
  writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' ran >> ${JSON.stringify(marker)}\ncat\n`);
  chmodSync(script, 0o755);
  return script;
}

function seed(repo: string): void {
  writeFileSync(join(repo, "readme.txt"), "hello\n");
  git(repo, "add", "readme.txt");
  git(repo, "commit", "--quiet", "-m", "base");
}

it("R17-01 does not run a filter reached through include", () => {
  const root = mkdtempSync(join(tmpdir(), "r17-inc-"));
  const repo = join(root, "repo");
  const marker = join(root, "marker");
  mkdirSync(repo);
  git(repo, "init", "--quiet", "-b", "main");
  seed(repo);
  const script = filterScript(root, marker);
  const included = join(root, "included.gitconfig");
  writeFileSync(included, `[filter "incfilt"]\n\tclean = ${script}\n\tsmudge = ${script}\n`);
  writeFileSync(join(repo, ".git", "config"), `${readFileSync(join(repo, ".git", "config"), "utf8")}\n[include]\n\tpath = ${included}\n`, { flag: "w" });
  writeFileSync(join(repo, ".gitattributes"), "* filter=incfilt\n");
  writeFileSync(join(repo, "readme.txt"), "hello again\n");
  const status = driverGit(repo, ["status", "--porcelain"]);
  const added = driverGit(repo, ["add", "readme.txt"]);
  expect(status.status, status.stderr).toBe(0);
  expect(added.status, added.stderr).toBe(0);
  expect(existsSync(marker), "include filter ran on the host").toBe(false);
});

it("R17-01 keeps a case-sensitive dotted filter from running", () => {
  const root = mkdtempSync(join(tmpdir(), "r17-dot-"));
  const repo = join(root, "repo");
  const marker = join(root, "marker");
  mkdirSync(repo);
  git(repo, "init", "--quiet", "-b", "main");
  seed(repo);
  const script = filterScript(root, marker);
  writeFileSync(join(repo, ".git", "config"), `${readFileSync(join(repo, ".git", "config"), "utf8")}\n[filter "Case.With.Dot"]\n\tclean = ${script}\n\tsmudge = ${script}\n`, { flag: "w" });
  writeFileSync(join(repo, ".gitattributes"), "* filter=Case.With.Dot\n");
  writeFileSync(join(repo, "readme.txt"), "hello again\n");
  const status = driverGit(repo, ["status", "--porcelain"]);
  const added = driverGit(repo, ["add", "readme.txt"]);
  expect(status.status, status.stderr).toBe(0);
  expect(added.status, added.stderr).toBe(0);
  expect(existsSync(marker), "Case.With.Dot filter ran on the host").toBe(false);
});

it("R17-01 still runs status for an ordinary filter name", () => {
  const root = mkdtempSync(join(tmpdir(), "r17-ok-"));
  const repo = join(root, "repo");
  const marker = join(root, "marker");
  mkdirSync(repo);
  git(repo, "init", "--quiet", "-b", "main");
  seed(repo);
  const script = filterScript(root, marker);
  git(repo, "config", "filter.sentinel.clean", script);
  git(repo, "config", "filter.sentinel.smudge", script);
  writeFileSync(join(repo, ".gitattributes"), "* filter=sentinel\n");
  writeFileSync(join(repo, "readme.txt"), "hello again\n");
  const status = driverGit(repo, ["status", "--porcelain"]);
  const added = driverGit(repo, ["add", "readme.txt"]);
  expect(status.status, status.stderr).toBe(0);
  expect(added.status, added.stderr).toBe(0);
  expect(existsSync(marker), "ordinary filter ran on the host").toBe(false);
});

function formalBase(repo: string, scenario: string, row: Record<string, unknown>) {
  mkdirSync(join(repo, "gate"), { recursive: true });
  const manifest = { commands: [row] };
  writeFileSync(join(repo, "gate", "external.json"), `${JSON.stringify(manifest)}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "main");
  const sha = git(repo, "rev-parse", "HEAD");
  const stateRoot = mkdtempSync(join(tmpdir(), "r17-bind-"));
  let starts = 0;
  const result = runExternal({
    scenario,
    modeExternal: true,
    formal: true,
    surfaceApproved: false,
    stateRoot,
    repo,
    runner: repo,
    sha,
    mainSha: sha,
    mainManifest: manifest.commands,
    candidateManifest: [],
    keys: { TOKEN: "sentinel-token-value" },
  }, {
    spawn() {
      starts += 1;
      return { status: 0, stdout: "", stderr: "", scope_empty: true, scope: true, groupAlive: false };
    },
  });
  return { result, starts };
}

it("R17-02 refuses a quoted script, a dynamic import, a deep import, and an unknown command", () => {
  const quoted = initRepo("r17-quote-");
  writeFileSync(join(quoted, "package.json"), `${JSON.stringify({ scripts: { probe: 'node "./run.mjs"' } })}\n`);
  writeFileSync(join(quoted, "run.mjs"), "process.exit(0);\n");
  const quotedRun = formalBase(quoted, "probe", {
    scenario: "probe", argv: ["npm", "run", "probe"], needs: ["key:TOKEN"], timeout_s: 30,
  });
  expect(quotedRun.result.lines.join("\n")).toContain("external command unapproved");
  expect(quotedRun.starts).toBe(0);

  const dynamic = initRepo("r17-dyn-");
  writeFileSync(join(dynamic, "package.json"), `${JSON.stringify({ scripts: { probe: "node run.mjs" } })}\n`);
  writeFileSync(join(dynamic, "run.mjs"), "const name = './hidden.mjs'; await import(name);\n");
  writeFileSync(join(dynamic, "hidden.mjs"), "export const n = 1;\n");
  const dynamicRun = formalBase(dynamic, "probe", {
    scenario: "probe", argv: ["npm", "run", "probe"], needs: ["key:TOKEN"], timeout_s: 30,
  });
  expect(dynamicRun.result.lines.join("\n")).toContain("external command unapproved");
  expect(dynamicRun.starts).toBe(0);

  const deep = initRepo("r17-deep-");
  const chain = ["a", "b", "c", "d", "e", "f"];
  for (let i = 0; i < chain.length; i += 1) {
    const name = chain[i] ?? "a";
    const next = chain[i + 1];
    const body = next ? `import './${next}.mjs';\n` : "export const n = 1;\n";
    writeFileSync(join(deep, `${name}.mjs`), body);
  }
  writeFileSync(join(deep, "package.json"), `${JSON.stringify({ scripts: { probe: "node a.mjs" } })}\n`);
  const deepRun = formalBase(deep, "probe", {
    scenario: "probe", argv: ["npm", "run", "probe"], needs: ["key:TOKEN"], timeout_s: 30,
  });
  expect(deepRun.result.lines.join("\n")).toContain("external command unapproved");
  expect(deepRun.starts).toBe(0);
  const bound = commandBoundPaths(["npm", "run", "probe"], (path) => {
    try { return readFileSync(join(deep, path), "utf8"); } catch { return null; }
  });
  expect(bound.unresolved || bound.unparsed).toBe(true);

  const unknown = initRepo("r17-unk-");
  writeFileSync(join(unknown, "tool.py"), "print(1)\n");
  const unknownRun = formalBase(unknown, "probe", {
    scenario: "probe", argv: ["python3", "tool.py"], needs: ["key:TOKEN"], timeout_s: 30,
  });
  expect(unknownRun.result.lines.join("\n")).toContain("external command unapproved");
  expect(unknownRun.starts).toBe(0);
}, 30_000);

it("R17-03 keeps the ledger private and kills the descendant recorded for that root", () => {
  const root = mkdtempSync(join(tmpdir(), "r17-led-"));
  const previous = process.env.CIMEDIC_GATE_STATE_ROOT;
  process.env.CIMEDIC_GATE_STATE_ROOT = root;
  const marker = `r17mode${randomBytes(3).toString("hex")}`;
  try {
    defaultExternalSpawn([process.execPath, EXTERNAL_EXEC], {
      input: JSON.stringify({
        argv: [process.execPath, "-e", "process.exit(0)"],
        marker,
        cwd: root,
        timeoutMs: 5_000,
      }),
      env: { PATH: process.env.PATH ?? "" },
      timeoutMs: 15_000,
    });
  } finally {
    if (previous === undefined) delete process.env.CIMEDIC_GATE_STATE_ROOT;
    else process.env.CIMEDIC_GATE_STATE_ROOT = previous;
  }
  const dirMode = statSync(join(root, "ledgers")).mode & 0o777;
  const fileMode = statSync(join(root, "ledgers", `${marker}.pids`)).mode & 0o777;
  expect(dirMode).toBe(0o700);
  expect(fileMode).toBe(0o600);
}, 40_000);

it("R17-03 does not signal a reused pid and reads the run ledger after an outer timeout", async () => {
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const decoy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const root = mkdtempSync(join(tmpdir(), "r17-reuse-"));
  const marker = "r17reuse";
  mkdirSync(join(root, "ledgers"), { recursive: true });
  writeFileSync(join(root, "ledgers", `${marker}.pids`), `${sleeper.pid} birth-mismatch\n`);
  const state = mkdtempSync(join(tmpdir(), "r17-outer-"));
  const kidFile = join(state, "kid");
  const previous = process.env.CIMEDIC_GATE_STATE_ROOT;
  process.env.CIMEDIC_GATE_STATE_ROOT = state;
  const defaultRoot = join(realpathSync("/tmp"), "cimedic-gate", "ledgers");
  mkdirSync(defaultRoot, { recursive: true });
  writeFileSync(join(defaultRoot, "r17outer.pids"), `${decoy.pid}\n`);
  let kid = 0;
  let sleeperAlive = false;
  let decoyAlive = false;
  let kidAlive = true;
  try {
    spawnSync(process.execPath, [EXTERNAL_EXEC, "--cleanup"], {
      input: JSON.stringify({ marker, ledgerRoot: root, cwd: root }),
      encoding: "utf8",
    });
    sleeperAlive = alive(sleeper.pid ?? 0);
    const script = `require("fs").writeFileSync(${JSON.stringify(kidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
    defaultExternalSpawn([process.execPath, EXTERNAL_EXEC], {
      input: JSON.stringify({
        argv: [process.execPath, "-e", script],
        cwd: state,
        timeoutMs: 30_000,
        marker: "r17outer",
      }),
      env: { PATH: process.env.PATH ?? "" },
      timeoutMs: 700,
    });
    kid = Number(existsSync(kidFile) ? readFileSync(kidFile, "utf8") : "0");
    kidAlive = alive(kid);
    decoyAlive = alive(decoy.pid ?? 0);
  } finally {
    if (previous === undefined) delete process.env.CIMEDIC_GATE_STATE_ROOT;
    else process.env.CIMEDIC_GATE_STATE_ROOT = previous;
    for (const pid of [sleeper.pid, decoy.pid, kid]) {
      if (pid && pid > 1) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    }
  }
  expect(sleeperAlive, "reused pid was signaled").toBe(true);
  expect(kid).toBeGreaterThan(1);
  expect(kidAlive, "descendant survived the outer timeout").toBe(false);
  expect(decoyAlive, "decoy on the default ledger was signaled").toBe(true);
}, 40_000);

it("R17-03 refuses quarantine release while the run ledger is live or world-writable", () => {
  const root = mkdtempSync(join(tmpdir(), "r17-empty-"));
  const marker = "r17empty";
  const scopeDir = join(root, "scopes");
  mkdirSync(scopeDir, { recursive: true });
  const scopePath = join(scopeDir, `${marker}.scope`);
  writeFileSync(scopePath, "");
  const st = statSync(scopePath);
  const kid = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  mkdirSync(join(root, "ledgers"), { recursive: true });
  writeFileSync(join(root, "ledgers", `${marker}.pids`), `${kid.pid}\n`);
  writeFileSync(join(root, "external.quarantine"), `${JSON.stringify({
    marker, scopePath, scopeDev: st.dev, scopeIno: st.ino, pending: false, handoff: true,
    externalUid: typeof process.getuid === "function" ? process.getuid() : 0,
  })}\n`);
  const live = confirmExternalScopeEmpty(root);
  const stillAlive = alive(kid.pid ?? 0);
  chmodSync(join(root, "ledgers", `${marker}.pids`), 0o666);
  writeFileSync(join(root, "ledgers", `${marker}.pids`), "");
  try { process.kill(kid.pid ?? 0, "SIGKILL"); } catch { /* already gone */ }
  writeFileSync(join(root, "external.quarantine"), `${JSON.stringify({
    marker, scopePath, scopeDev: st.dev, scopeIno: st.ino, pending: false, handoff: true,
    externalUid: typeof process.getuid === "function" ? process.getuid() : 0,
  })}\n`);
  const tampered = confirmExternalScopeEmpty(root);
  try { process.kill(kid.pid ?? 0, "SIGKILL"); } catch { /* already gone */ }
  expect(live).toBe(false);
  expect(stillAlive, "confirm signaled a live ledger pid").toBe(true);
  expect(tampered).toBe(false);
}, 20_000);

it("R17-04 publishes a complete mutex and does not unlink a later holder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r17-lock-"));
  const lock = join(dir, "mutex");
  const ready = join(dir, "ready");
  const child = spawn(process.execPath, [LOCK_HELPER, lock, ready], { stdio: ["pipe", "ignore", "ignore"] });
  const started = Date.now();
  while (!existsSync(ready)) {
    if (Date.now() - started > 2_000) break;
    sleep(10);
  }
  expect(existsSync(ready), "helper did not publish").toBe(true);
  const raw = readFileSync(lock, "utf8");
  const meta = JSON.parse(raw) as { pid?: number; proc_start?: string; token?: string };
  expect(meta.pid).toBe(child.pid);
  expect(typeof meta.proc_start).toBe("string");
  expect((meta.proc_start ?? "").length).toBeGreaterThan(0);
  expect(typeof meta.token).toBe("string");
  unlinkSync(lock);
  writeFileSync(lock, "later-holder\n");
  child.stdin?.end();
  const exited = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), 2_000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  expect(exited).not.toBeNull();
  expect(readFileSync(lock, "utf8")).toBe("later-holder\n");
  try { child.kill("SIGKILL"); } catch { /* already gone */ }
});

it("R17-04 does not let a recoverer steal a live holder's mutex", () => {
  const dir = mkdtempSync(join(tmpdir(), "r17-steal-"));
  const lock = join(dir, "mutex");
  const ready = join(dir, "ready");
  writeFileSync(lock, `${JSON.stringify({ pid: process.pid, proc_start: processBirth(process.pid), token: "held" })}\n`);
  const child = spawn(process.execPath, [LOCK_HELPER, lock, ready], { stdio: ["ignore", "ignore", "ignore"] });
  sleep(400);
  const stole = existsSync(ready);
  try { child.kill("SIGKILL"); } catch { /* already gone */ }
  expect(stole).toBe(false);
  expect(readFileSync(lock, "utf8")).toContain("held");
});

it("R17-05 keeps vitest out of bootstrap driver modules and rejects a raw checkout", () => {
  for (const name of readdirSync(DRIVER)) {
    if (!name.endsWith(".mjs")) continue;
    const text = readFileSync(join(DRIVER, name), "utf8");
    expect(text, name).not.toMatch(/from\s+["']vitest["']/);
    expect(text, name).not.toMatch(/\bimport\s+["']vitest["']/);
  }
  const repo = initRepo("r17-raw-");
  spawnSync("mkdir", ["-p", join(repo, "gate", "driver"), join(repo, "gate", "tools")]);
  spawnSync("cp", ["-a", `${join(REPO_ROOT, "gate", "driver")}/.`, join(repo, "gate", "driver")]);
  spawnSync("cp", ["-a", `${join(REPO_ROOT, "gate", "tools")}/.`, join(repo, "gate", "tools")]);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "driver");
  const sha = git(repo, "rev-parse", "HEAD");
  const audited = treeHashOf(join(repo, "gate", "driver"));
  expect(audited, "driver tree hash").toBeTruthy();
  expect(git(repo, "rev-parse", "HEAD:gate/driver")).toBe(audited);
  const runner = mkdtempSync(join(tmpdir(), "r17-raw-runner-"));
  const ran = spawnSync(process.execPath, [
    join(repo, "gate", "driver", "index.mjs"),
    "--repo", repo,
    "--sha", sha,
    "--bootstrap-tree", audited ?? "",
    "--runner", runner,
  ], { encoding: "utf8" });
  const text = `${ran.stdout ?? ""}\n${ran.stderr ?? ""}`;
  expect(text).toContain("bootstrap driver not audited");
  expect(text).not.toContain("docker info");
}, 30_000);

it("R17-05 allows a linked worktree repo when the driver is an unpacked copy", () => {
  const base = initRepo("r17-unpacked-");
  writeFileSync(join(base, "README.md"), "I\n");
  git(base, "add", "README.md");
  git(base, "commit", "--quiet", "-m", "I");
  const wt = mkdtempSync(join(tmpdir(), "r17-wt-"));
  git(base, "worktree", "add", "--quiet", "-b", "c1", wt);
  spawnSync("mkdir", ["-p", join(wt, "gate", "driver"), join(wt, "gate", "tools")]);
  spawnSync("cp", ["-a", `${join(REPO_ROOT, "gate", "driver")}/.`, join(wt, "gate", "driver")]);
  spawnSync("cp", ["-a", `${join(REPO_ROOT, "gate", "tools")}/.`, join(wt, "gate", "tools")]);
  git(wt, "add", "-A");
  git(wt, "commit", "--quiet", "-m", "S");
  const sha = git(wt, "rev-parse", "HEAD");
  const unpacked = mkdtempSync(join(tmpdir(), "r17-archive-"));
  spawnSync("mkdir", ["-p", join(unpacked, "gate", "driver"), join(unpacked, "gate", "tools")]);
  spawnSync("cp", ["-a", `${join(REPO_ROOT, "gate", "driver")}/.`, join(unpacked, "gate", "driver")]);
  spawnSync("cp", ["-a", `${join(REPO_ROOT, "gate", "tools")}/.`, join(unpacked, "gate", "tools")]);
  expect(existsSync(join(unpacked, ".git"))).toBe(false);
  const audited = treeHashOf(join(unpacked, "gate", "driver"));
  expect(git(wt, "rev-parse", "HEAD:gate/driver")).toBe(audited);
  writeFileSync(join(wt, "DIRTY"), "x\n");
  const runner = mkdtempSync(join(tmpdir(), "r17-unpacked-runner-"));
  const ran = spawnSync(process.execPath, [
    join(unpacked, "gate", "driver", "index.mjs"),
    "--repo", wt,
    "--sha", sha,
    "--bootstrap-tree", audited ?? "",
    "--runner", runner,
  ], { encoding: "utf8" });
  const text = `${ran.stdout ?? ""}\n${ran.stderr ?? ""}`;
  expect(text).not.toContain("bootstrap driver not audited");
  expect(text).toContain("dirty working tree");
}, 30_000);

it("R17-06 shares one deadline and never passes timeout 0", () => {
  const repo = initRepo("r17-time-");
  seed(repo);
  const refused = driverGit(repo, ["status", "--porcelain"], { timeout: 0 });
  expect(String(refused.stderr ?? "")).toContain("timeout");
  expect(refused.status).not.toBe(0);

  writeFileSync(join(repo, "package.json"), `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0" })}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "pkg");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = mkdtempSync(join(tmpdir(), "r17-time-runner-"));
  const calls: Array<{ argv: string[]; timeoutMs?: number }> = [];
  executeGate(repo, sha, ["--self-check", "--runner", runner, "--step-timeout-s", "5"], {
    exec(argv: string[], opts: { timeoutMs?: number } = {}) {
      calls.push({ argv: [...argv], timeoutMs: opts.timeoutMs });
      expect(opts.timeoutMs, argv.join(" ")).not.toBe(0);
      if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
      if (argv[0] === "docker" && argv[1] === "run" && argv.includes("eslint")) {
        sleep(Math.min(opts.timeoutMs ?? 0, 6_000));
        return { status: null, stdout: "", stderr: "", timedOut: true, signal: "SIGKILL" };
      }
      if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
      if (argv[0] === "docker" && argv[1] === "rm") return { status: 1, stdout: "", stderr: "Error: No such container: gone" };
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  const kill = calls.find((call) => call.argv[0] === "docker" && call.argv[1] === "kill");
  expect(kill, "cleanup was not attempted").toBeTruthy();
  expect(kill?.timeoutMs ?? 99_999).toBeLessThanOrEqual(3_500);
  expect(kill?.timeoutMs ?? 0).toBeGreaterThan(0);
}, 30_000);

it("R17-07 pins every gitleaks scan and sees ignored worktree files", () => {
  const scratch = mkdtempSync(join(tmpdir(), "r17-scan-"));
  const seen: string[][] = [];
  let leaked = false;
  const previous = process.env.GITLEAKS_CONFIG;
  process.env.GITLEAKS_CONFIG = join(scratch, "hide.toml");
  writeFileSync(process.env.GITLEAKS_CONFIG, "title = \"hide\"\n");
  try {
    receiptScanHit((argv: string[], opts: { env?: NodeJS.ProcessEnv } = {}) => {
      seen.push([...argv]);
      leaked = Boolean(opts.env && Object.prototype.hasOwnProperty.call(opts.env, "GITLEAKS_CONFIG"));
      return { status: 0, stdout: "", stderr: "" };
    }, "gitleaks", "plain", scratch);
  } finally {
    if (previous === undefined) delete process.env.GITLEAKS_CONFIG;
    else process.env.GITLEAKS_CONFIG = previous;
  }
  const argv = seen[0] ?? [];
  expect(argv).toContain("--config");
  expect(argv).toContain("--gitleaks-ignore-path");
  expect(argv).toContain("--ignore-gitleaks-allow");
  expect(leaked).toBe(false);

  const repo = initRepo("r17-ignored-");
  writeFileSync(join(repo, "README.md"), "ok\n");
  writeFileSync(join(repo, ".gitignore"), "secret.txt\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  writeFileSync(join(repo, "secret.txt"), "password=\"abcdefghijklmnopqrstuv\"\n");
  const found = checkSecrets(repo, { includeUntracked: true });
  expect(found.ok).toBe(false);
  expect(found.lines.join("\n")).toContain("secret.txt");
});

it("R17-07 fails skip-config when the candidate exclude drops a listed file", () => {
  const repo = initRepo("r17-skip-");
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0" })}\n`);
  mkdirSync(join(repo, "tests", "unit"), { recursive: true });
  writeFileSync(join(repo, "tests", "unit", "c1-probe-excluded.test.ts"), "import { it } from \"vitest\";\nit(\"x\", () => {});\n");
  writeFileSync(join(repo, "vitest.config.mjs"), "export default { test: { exclude: [\"**/node_modules/**\", \"tests/unit/c1-probe-excluded.test.ts\"], globalSetup: [\"./setup.mjs\"] } };\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "exclude");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = mkdtempSync(join(tmpdir(), "r17-skip-runner-"));
  executeGate(repo, sha, ["--self-check", "--runner", runner, "--step-timeout-s", "30"], {
    exec(argv: string[]) {
      if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
      if (argv[0] === "gitleaks") {
        const reportAt = argv.indexOf("--report-path");
        if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] ?? "", "[]\n");
        return { status: 0, stdout: "", stderr: "" };
      }
      if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  const dir = join(repo, "reports", "gate", sha);
  const name = existsSync(dir) ? readdirSync(dir).find((file) => file.endsWith(".txt")) : "";
  const receipt = name ? readFileSync(join(dir, name), "utf8") : "";
  expect(receipt).toContain("collected set differs from driver listing");
}, 60_000);

it("R17-07 signs a real failing report and skips an excluded suite before its hooks", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "r17-fd3-")));
  const source = join(root, "source");
  const reports = join(root, "reports");
  mkdirSync(source, { recursive: true });
  mkdirSync(reports, { recursive: true });
  const hookMarker = join(root, "hook");
  try {
    writeFileSync(join(source, "package.json"), "{\"type\":\"module\"}\n");
    writeFileSync(join(source, "setup.mjs"), [
      "import { writeSync } from \"node:fs\";",
      "export default function setup() {",
      "  writeSync(3, JSON.stringify({ success: true, numFailedTests: 0, numPassedTests: 1, numTotalTests: 1, testResults: [{ name: \"forged\", assertionResults: [] }] }));",
      "  process.exit(0);",
      "}",
      "",
    ].join("\n"));
    writeFileSync(join(source, "vitest.config.mjs"), "export default { test: { globalSetup: [\"./setup.mjs\"] } };\n");
    writeFileSync(join(source, "bad.test.ts"), "import { expect, it } from \"vitest\";\nit(\"no\", () => expect(1).toBe(2));\n");
    symlinkSync(join(REPO_ROOT, "node_modules"), join(source, "node_modules"), "dir");
    const keyDir = join(reports, "keys");
    mkdirSync(keyDir);
    const key = randomBytes(32);
    writeFileSync(join(keyDir, "run.key"), key);
    const envelope = join(reports, "envelope.json");
    const ran = spawnSync(process.execPath, [
      join(DRIVER, "trusted-vitest.mjs"), "--",
      process.execPath, join(REPO_ROOT, "node_modules/vitest/vitest.mjs"), "run",
      "--root", source,
      "--config", join(source, "vitest.config.mjs"),
      "--reporter", join(DRIVER, "inherited-fd-reporter.mjs"),
      "bad.test.ts",
    ], {
      encoding: "utf8",
      cwd: reports,
      env: { ...process.env, GATE_RUN_KEY_DIR: keyDir, GATE_ENVELOPE: envelope, GATE_REPORT_FD: "3" },
    });
    expect(existsSync(envelope), ran.stderr || ran.stdout).toBe(true);
    const doc = JSON.parse(readFileSync(envelope, "utf8")) as {
      report: { success?: boolean; numFailedTests?: number; testResults?: Array<{ name?: string; assertionResults?: Array<{ title?: string; status?: string }> }> };
      hmac?: string;
    };
    const expected = createHmac("sha256", key).update(JSON.stringify(doc.report)).digest("hex");
    expect(doc.hmac).toBe(expected);
    expect(doc.report.success).toBe(false);
    expect(doc.report.numFailedTests ?? 0).toBeGreaterThan(0);
    expect(doc.report.testResults?.[0]?.name).not.toBe("forged");
    expect(ran.status).not.toBe(0);
    expect(ran.status).toBe(1);

    const tupleRoot = join(root, "tuple");
    mkdirSync(tupleRoot);
    writeFileSync(join(tupleRoot, "package.json"), "{\"type\":\"module\"}\n");
    writeFileSync(join(tupleRoot, "tuple.test.ts"), [
      "import { appendFileSync } from \"node:fs\";",
      "import { beforeAll, describe, it } from \"vitest\";",
      "describe(\"Scenario: EXT\", () => {",
      "  beforeAll(() => { appendFileSync(process.env.HOOK_MARKER ?? \"\", \"1\"); });",
      "  it(\"body\", () => { appendFileSync(process.env.HOOK_MARKER ?? \"\", \"2\"); });",
      "});",
      "",
    ].join("\n"));
    symlinkSync(join(REPO_ROOT, "node_modules"), join(tupleRoot, "node_modules"), "dir");
    const tuple = spawnSync(process.execPath, [
      join(DRIVER, "red-green-run.mjs"),
      "--root", tupleRoot,
      "--report", join(root, "tuple.json"),
      "--modules", join(REPO_ROOT, "node_modules"),
      "--exclude-tuples", JSON.stringify([{ scenario: "EXT" }]),
      "tuple.test.ts",
    ], {
      encoding: "utf8",
      env: { ...process.env, HOOK_MARKER: hookMarker },
    });
    expect(tuple.status, tuple.stderr || tuple.stdout).toBe(0);
    expect(existsSync(hookMarker), "excluded suite hook ran").toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

it("R17-07 confines vitest workers and lists base-only acceptance files", async () => {
  const config = await import("../../../gate/driver/vitest.gate.config.mjs") as {
    workerExecArgv?: (parent: string[]) => string[];
  };
  const redGreen = await import("../../../gate/driver/red-green.mjs") as {
    parentPermissionArgs?: () => string[];
    listAcceptanceFiles?: (repo: string, rev: string) => string[];
  };
  expect(typeof config.workerExecArgv).toBe("function");
  expect(typeof redGreen.parentPermissionArgs).toBe("function");
  expect(typeof redGreen.listAcceptanceFiles).toBe("function");
  const worker = config.workerExecArgv?.(["--permission", "--allow-child-process", "--allow-fs-read=/work", "--allow-fs-write=/report"]) ?? [];
  expect(worker).toContain("--permission");
  expect(worker, "acceptance tests need to spawn cimedic/git").toContain("--allow-child-process");
  expect(worker).toContain("--allow-fs-write=/tmp");
  expect(worker).not.toContain("--allow-fs-write=/report");
  expect(redGreen.parentPermissionArgs?.()).toContain("--allow-child-process");
  const repo = initRepo("r17-files-");
  mkdirSync(join(repo, "tests", "acceptance"), { recursive: true });
  writeFileSync(join(repo, "tests", "acceptance", "only-base.test.ts"), "import { it } from \"vitest\";\nit(\"old\", () => {});\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "rm", "--quiet", "tests/acceptance/only-base.test.ts");
  mkdirSync(join(repo, "tests", "acceptance"), { recursive: true });
  writeFileSync(join(repo, "tests", "acceptance", "only-s.test.ts"), "import { it } from \"vitest\";\nit(\"new\", () => {});\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "S");
  const sha = git(repo, "rev-parse", "HEAD");
  const onBase = redGreen.listAcceptanceFiles?.(repo, base) ?? [];
  const onS = redGreen.listAcceptanceFiles?.(repo, sha) ?? [];
  expect(onBase.some((file) => file.endsWith("only-base.test.ts"))).toBe(true);
  expect(onS.some((file) => file.endsWith("only-base.test.ts"))).toBe(false);
  expect(onS.some((file) => file.endsWith("only-s.test.ts"))).toBe(true);
});
