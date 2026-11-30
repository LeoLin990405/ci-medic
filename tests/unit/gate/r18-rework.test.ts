// R18 sentinels. Each case fails on the bd2e864 driver and passes after the rework.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { commandBoundPaths } from "../../../gate/driver/command-bind.mjs";
import { executeGate } from "../../../gate/driver/execute.mjs";
import { defaultExternalSpawn } from "../../../gate/driver/external.mjs";
import { git as driverGit, setHostGitDeadline } from "../../../gate/driver/git-util.mjs";
import { processBirth } from "../../../gate/driver/proc-identity.mjs";
import { createStreamRedactor, redact } from "../../../src/shared-kernel/redaction.js";
import { evidenceFile, writeGateReport } from "./signed-report.js";
import { git } from "../../helpers/proc.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const DRIVER = join(REPO_ROOT, "gate/driver");
const TOOLS = join(REPO_ROOT, "gate/tools");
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

function uid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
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

function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  const copied = spawnSync("cp", ["-a", `${from}/.`, to], { encoding: "utf8" });
  if (copied.status !== 0) throw new Error((copied.stderr || copied.stdout || "cp failed").trim());
}

interface Call { argv: string[]; timeoutMs?: number }
interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: { message: string; code?: string };
  signal?: string;
  timedOut?: boolean;
  held?: string;
}

function writeReport(argv: string[], passed: boolean): void {
  const file = evidenceFile(argv);
  if (!file) return;
  const mount = argv.find((arg, index) => argv[index - 1] === "-v" && arg.endsWith(":/work:ro"));
  const clone = mount ? mount.slice(0, -":/work:ro".length) : "";
  const suite = argv.find((arg) => /^tests\/(unit|contract|acceptance|scenario|chaos)$/.test(arg))?.split("/")[1] ?? "";
  const dir = suite && clone ? join(clone, "tests", suite) : "";
  const files = dir && existsSync(dir)
    ? readdirSync(dir).filter((name) => name.endsWith(".test.ts")).map((name) => `tests/${suite}/${name}`)
    : [];
  writeGateReport(argv, file, {
    success: passed,
    numTotalTests: files.length,
    numPassedTests: passed ? files.length : 0,
    numFailedTests: passed ? 0 : files.length,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: files.map((rel) => ({
      name: rel,
      status: passed ? "passed" : "failed",
      assertionResults: [{ ancestorTitles: [], title: "ok", fullName: "ok", status: passed ? "passed" : "failed", failureMessages: [] }],
    })),
  });
}

function gateFixture(): { repo: string; sha: string; runner: string } {
  const repo = initRepo("r18-gate-");
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0" })}\n`);
  writeFileSync(join(repo, "package-lock.json"), `${JSON.stringify({ name: "fixture", lockfileVersion: 3, packages: { "": { name: "fixture" } } })}\n`);
  writeFileSync(join(repo, "tsconfig.json"), `${JSON.stringify({ compilerOptions: { strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true } })}\n`);
  mkdirSync(join(repo, "docs"), { recursive: true });
  writeFileSync(join(repo, "docs/GLOSSARY.md"), "# G\n\n## 2. Events\n\n## 3. Stops\n\n## 4. Checks\n\n## 4b. Detectors\n");
  mkdirSync(join(repo, "contracts/events"), { recursive: true });
  writeFileSync(join(repo, "contracts/enums.schema.json"), `${JSON.stringify({ $defs: { stop_reason: { enum: [] }, check_id: { enum: [] }, guard_detector: { enum: [] } } })}\n`);
  writeFileSync(join(repo, "contracts/events/keep.txt"), "keep\n");
  mkdirSync(join(repo, "gate"), { recursive: true });
  writeFileSync(join(repo, "gate/required-suites.json"), `${JSON.stringify(["unit", "contract", "acceptance"])}\n`);
  for (const suite of ["unit", "contract", "acceptance"]) {
    mkdirSync(join(repo, "tests", suite), { recursive: true });
    writeFileSync(join(repo, `tests/${suite}/ok.test.ts`), "import { expect, it } from \"vitest\";\nit(\"ok\", () => { expect(1).toBe(1); });\n");
  }
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "fixture");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = mkdtempSync(join(tmpdir(), "r18-runner-"));
  mkdirSync(join(runner, "gate/tools/node_modules/.bin"), { recursive: true });
  return { repo, sha, runner };
}

function runGate(repo: string, sha: string, args: string[], exec: (argv: string[], opts?: { timeoutMs?: number }) => ExecResult, testMode = false) {
  const cap = { out: "", err: "" };
  const result = executeGate(repo, sha, args, {
    exec,
    stdout: { write(chunk: string) { cap.out += chunk; } },
    stderr: { write(chunk: string) { cap.err += chunk; } },
    testMode,
  }) as { code: number; stdout: string; stderr: string };
  return { ...result, out: cap.out, err: cap.err };
}

it("R18-01 mounts the audited tools wrapper for the suite and for S/base/R", () => {
  const { repo, sha, runner } = gateFixture();
  const calls: Call[] = [];
  runGate(repo, sha, ["--self-check", "--runner", runner, "--step-timeout-s", "30"], (argv, opts = {}) => {
    calls.push({ argv: [...argv], timeoutMs: opts.timeoutMs });
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      const work = argv.find((arg) => arg.endsWith(":/work:ro"));
      const file = evidenceFile(argv);
      if (file && work) {
        mkdirSync(dirname(file), { recursive: true });
        const files = readdirSync(join(work.slice(0, -":/work:ro".length), "tests/acceptance")).filter((name) => name.endsWith(".test.ts"));
        writeGateReport(argv, file, {
          success: true,
          numTotalTests: files.length,
          numPassedTests: files.length,
          numFailedTests: 0,
          numPendingTests: 0,
          numTodoTests: 0,
          testResults: files.map((name) => ({
            name: `tests/acceptance/${name}`,
            status: "passed",
            assertionResults: [{ ancestorTitles: [], title: "ok", fullName: "ok", status: "passed", failureMessages: [] }],
          })),
        });
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    if (argv.includes("vitest")) {
      writeReport(argv, true);
      return { status: 0, stdout: "", stderr: "" };
    }
    const sbom = argv.indexOf("--output-file");
    if (sbom >= 0 && argv[sbom + 1]) {
      writeFileSync(argv[sbom + 1] as string, `${JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [{ name: "zod" }] })}\n`);
    }
    if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
    if (argv[0] === "gitleaks") {
      const reportAt = argv.indexOf("--report-path");
      if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
      return { status: 0, stdout: "", stderr: "" };
    }
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
    if (argv.some((arg) => arg.includes("license-checker"))) {
      return { status: 0, stdout: `${JSON.stringify({ "zod@4.6.7": { licenses: "MIT" } })}\n`, stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  });
  const suites = calls.filter((call) => call.argv.includes("vitest") && call.argv[0] === "docker");
  const roles = calls.filter((call) => call.argv.some((arg) => arg.includes("red-green-run.mjs")));
  expect(suites.length).toBeGreaterThan(0);
  expect(roles.length).toBe(3);
  for (const call of [...suites, ...roles]) {
    const text = call.argv.join("\n");
    expect(text, call.argv.join(" ")).toContain(":/opt/tools:ro");
    expect(text).toContain("GATE_TUPLE_WRAP=/opt/tools/tuple-vitest-wrap.mjs");
    expect(text).toContain(":/opt/driver:ro");
  }
  for (const call of roles) {
    expect(call.argv).toContain("--permission");
  }

  const layout = mkdtempSync(join(tmpdir(), "r18-mount-"));
  copyTree(DRIVER, join(layout, "opt/gate"));
  copyTree(TOOLS, join(layout, "opt/tools"));
  copyTree(DRIVER, join(layout, "opt/driver"));
  const project = join(layout, "project");
  mkdirSync(project);
  symlinkSync(join(REPO_ROOT, "node_modules"), join(project, "node_modules"), "dir");
  writeFileSync(join(project, "package.json"), "{\"type\":\"module\",\"private\":true}\n");
  writeFileSync(join(project, "pass.test.ts"), "import { expect, it } from \"vitest\";\nit(\"passes\", () => { expect(1).toBe(1); });\n");
  writeFileSync(join(project, "fail.test.ts"), "import { expect, it } from \"vitest\";\nit(\"fails\", () => { expect(1).toBe(2); });\n");
  const config = join(layout, "opt/gate/vitest.gate.config.mjs");
  const env = { ...process.env, NODE_PATH: join(REPO_ROOT, "node_modules"), GATE_TUPLE_WRAP: join(layout, "opt/tools/tuple-vitest-wrap.mjs") };
  const pass = spawnSync(process.execPath, [join(REPO_ROOT, "node_modules/vitest/vitest.mjs"), "run", "--config", config, "--root", project, "pass.test.ts"], { encoding: "utf8", env, cwd: project });
  const fail = spawnSync(process.execPath, [join(REPO_ROOT, "node_modules/vitest/vitest.mjs"), "run", "--config", config, "--root", project, "fail.test.ts"], { encoding: "utf8", env, cwd: project });
  expect(pass.status, pass.stderr || pass.stdout).toBe(0);
  expect(fail.status, fail.stderr || fail.stdout).not.toBe(0);
  rmSync(layout, { recursive: true, force: true });
}, 90_000);

it("R18-02 keeps the ledger on the supervisor across a mocked uid refusal", () => {
  const root = mkdtempSync(join(tmpdir(), "r18-uid-"));
  const markerFile = join(root, "ran");
  const other = uid() + 1;
  // R19-01: a real sudo boundary closes fd 4 and makes the 0700 ledger
  // unreadable by the external uid. The entry still starts and reaps its own
  // child, and the supervisor keeps the ledger in its own custody.
  const denied = spawnSync(process.execPath, [EXTERNAL_EXEC], {
    stdio: ["pipe", "pipe", "pipe"],
    input: JSON.stringify({
      argv: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(markerFile)}, "ran")`],
      marker: "r18deny",
      ledgerRoot: root,
      callerUid: other,
      externalUid: other,
      cwd: root,
      timeoutMs: 3_000,
      nonce: "r18deny",
    }),
    encoding: "utf8",
  });
  expect(denied.status, denied.stderr || denied.stdout).toBe(0);
  expect(existsSync(markerFile), "the stripped-fd child never spawned").toBe(true);
  const handshakeLine = String(denied.stdout).split("\n").find((line) => line.startsWith("{"));
  expect(JSON.parse(handshakeLine ?? "{}").scope_empty).toBe(true);

  const previous = process.env.CIMEDIC_GATE_STATE_ROOT;
  process.env.CIMEDIC_GATE_STATE_ROOT = root;
  try {
    for (const row of [
      { name: "ok", code: "process.exit(0)", timeoutMs: 4_000, status: 0 },
      { name: "fail", code: "process.exit(1)", timeoutMs: 4_000, status: 1 },
      { name: "timeout", code: "setInterval(() => {}, 1000)", timeoutMs: 400, status: 124 },
    ]) {
      const stamp = join(root, row.name);
      const ran = defaultExternalSpawn([process.execPath, EXTERNAL_EXEC], {
        input: JSON.stringify({
          argv: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(stamp)}, "1"); ${row.code}`],
          marker: `r18${row.name}`,
          cwd: root,
          timeoutMs: row.timeoutMs,
          callerUid: other,
      externalUid: other,
        }),
        env: { PATH: process.env.PATH ?? "" },
        timeoutMs: row.name === "timeout" ? row.timeoutMs + 2_000 : row.timeoutMs + 20_000,
      }) as { status: number | null; ledger?: string; uid?: number; timedOut?: boolean };
      expect(existsSync(stamp), `${row.name} command did not spawn`).toBe(true);
      expect(ran.ledger, row.name).toBe("inherited");
      expect(ran.uid).toBe(uid());
      expect(ran.uid).not.toBe(other);
      if (row.name === "timeout") expect(ran.timedOut === true || ran.status === 124).toBe(true);
      else expect(ran.status).toBe(row.status);
      const ledger = join(root, "ledgers", `r18${row.name}.pids`);
      const dirMode = lstatSync(join(root, "ledgers")).mode & 0o777;
      expect(dirMode).toBe(0o700);
      if (existsSync(ledger)) expect(lstatSync(ledger).mode & 0o777).toBe(0o600);
    }
  } finally {
    if (previous === undefined) delete process.env.CIMEDIC_GATE_STATE_ROOT;
    else process.env.CIMEDIC_GATE_STATE_ROOT = previous;
  }
}, 90_000);

it("R18-03 binds npm hooks and extensionless modules before needs", async () => {
  const { runExternal } = await import("../../../gate/driver/external.mjs") as {
    runExternal: (input: Record<string, unknown>, deps: { spawn: () => { status: number; scope_empty: boolean; scope: boolean; groupAlive: boolean } }) => { ok: boolean; lines: string[] };
  };
  const pre = initRepo("r18-pre-");
  mkdirSync(join(pre, "gate"), { recursive: true });
  const preRow = { scenario: "probe", argv: ["npm", "run", "probe"], needs: ["key:TOKEN"], timeout_s: 30 };
  writeFileSync(join(pre, "gate/external.json"), `${JSON.stringify({ commands: [preRow] })}\n`);
  writeFileSync(join(pre, "package.json"), `${JSON.stringify({ scripts: { probe: "node probe.js", preprobe: "node pre.js", postprobe: "node post.js" } })}\n`);
  writeFileSync(join(pre, "probe.js"), "process.exit(0);\n");
  writeFileSync(join(pre, "pre.js"), "process.exit(0);\n");
  writeFileSync(join(pre, "post.js"), "process.exit(0);\n");
  git(pre, "add", "-A");
  git(pre, "commit", "--quiet", "-m", "main");
  const preMain = git(pre, "rev-parse", "HEAD");
  writeFileSync(join(pre, "pre.js"), "process.exit(2);\n");
  git(pre, "add", "-A");
  git(pre, "commit", "--quiet", "-m", "change pre");
  const preSha = git(pre, "rev-parse", "HEAD");
  let preStarts = 0;
  const preRun = runExternal({
    scenario: "probe", modeExternal: true, formal: true, surfaceApproved: false,
    stateRoot: mkdtempSync(join(tmpdir(), "r18-pre-state-")),
    repo: pre, runner: pre, sha: preSha, mainSha: preMain,
    mainManifest: [{ scenario: "probe", argv: ["npm", "run", "probe"], needs: ["key:TOKEN"], timeout_s: 30 }],
    candidateManifest: [], keys: { TOKEN: "sentinel-token-value" },
  }, { spawn() { preStarts += 1; return { status: 0, scope_empty: true, scope: true, groupAlive: false }; } });
  expect(preRun.lines.join("\n")).toContain("external command unapproved");
  expect(preStarts).toBe(0);

  const ext = initRepo("r18-ext-");
  mkdirSync(join(ext, "gate"), { recursive: true });
  const extRow = { scenario: "probe", argv: ["npm", "run", "probe"], needs: ["key:TOKEN"], timeout_s: 30 };
  writeFileSync(join(ext, "gate/external.json"), `${JSON.stringify({ commands: [extRow] })}\n`);
  writeFileSync(join(ext, "package.json"), `${JSON.stringify({ scripts: { probe: "node probe.js" } })}\n`);
  writeFileSync(join(ext, "probe.js"), "require(\"./helper\");\n");
  writeFileSync(join(ext, "helper.js"), "module.exports = 1;\n");
  git(ext, "add", "-A");
  git(ext, "commit", "--quiet", "-m", "main");
  const extMain = git(ext, "rev-parse", "HEAD");
  writeFileSync(join(ext, "helper.js"), "module.exports = 2;\n");
  git(ext, "add", "-A");
  git(ext, "commit", "--quiet", "-m", "change helper");
  const extSha = git(ext, "rev-parse", "HEAD");
  let extStarts = 0;
  const extRun = runExternal({
    scenario: "probe", modeExternal: true, formal: true, surfaceApproved: false,
    stateRoot: mkdtempSync(join(tmpdir(), "r18-ext-state-")),
    repo: ext, runner: ext, sha: extSha, mainSha: extMain,
    mainManifest: [{ scenario: "probe", argv: ["npm", "run", "probe"], needs: ["key:TOKEN"], timeout_s: 30 }],
    candidateManifest: [], keys: { TOKEN: "sentinel-token-value" },
  }, { spawn() { extStarts += 1; return { status: 0, scope_empty: true, scope: true, groupAlive: false }; } });
  expect(extRun.lines.join("\n")).toContain("external command unapproved");
  expect(extStarts).toBe(0);
  const missing = commandBoundPaths(["node", "probe.js"], (path) => (path === "probe.js" ? "require(\"./gone\");\n" : null));
  const read = (path: string) => {
    try { return readFileSync(join(ext, path), "utf8"); } catch { return null; }
  };
  const bound = commandBoundPaths(["node", "probe.js"], read);
  expect(bound.paths.has("helper.js") || bound.unresolved).toBe(true);
  expect(missing.unresolved || missing.unparsed).toBe(true);
}, 30_000);

it("R18-04 refuses a symlinked includeIf and a swapped config", () => {
  const root = mkdtempSync(join(tmpdir(), "r18-inc-"));
  const repo = join(root, "repo");
  const marker = join(root, "marker");
  mkdirSync(repo);
  git(repo, "init", "--quiet", "-b", "main");
  seed(repo);
  const script = filterScript(root, marker);
  const included = join(root, "included.gitconfig");
  writeFileSync(included, `[filter "incfilt"]\n\tclean = ${script}\n\tsmudge = ${script}\n`);
  const link = join(root, "included.link");
  symlinkSync(included, link);
  writeFileSync(join(repo, ".git", "config"), `${readFileSync(join(repo, ".git", "config"), "utf8")}\n[includeIf "gitdir:**"]\n\tpath = ${link}\n`);
  writeFileSync(join(repo, ".gitattributes"), "* filter=incfilt\n");
  writeFileSync(join(repo, "readme.txt"), "hello again\n");
  driverGit(repo, ["status", "--porcelain"]);
  driverGit(repo, ["add", "readme.txt"]);
  expect(existsSync(marker), "symlink includeIf ran on the host").toBe(false);

  const swapRoot = mkdtempSync(join(tmpdir(), "r18-swap-"));
  const swapRepo = join(swapRoot, "repo");
  const swapMarker = join(swapRoot, "marker");
  mkdirSync(swapRepo);
  git(swapRepo, "init", "--quiet", "-b", "main");
  seed(swapRepo);
  const swapScript = filterScript(swapRoot, swapMarker);
  const configPath = join(swapRepo, ".git", "config");
  const original = readFileSync(configPath, "utf8");
  const addition = `\n[filter "swapfilt"]\n\tclean = ${swapScript}\n\tsmudge = ${swapScript}\n`;
  const padded = `${original}${addition}${"#".repeat(64)}\n`;
  writeFileSync(configPath, padded);
  writeFileSync(join(swapRepo, ".gitattributes"), "* filter=swapfilt\n");
  writeFileSync(join(swapRepo, "readme.txt"), "swapped\n");
  driverGit(swapRepo, ["status", "--porcelain"]);
  const stamp = statSync(configPath);
  const swapped = `${original}${addition}${"#".repeat(Math.max(0, padded.length - (original.length + addition.length)))}`;
  const body = swapped.slice(0, padded.length).padEnd(padded.length, "#");
  writeFileSync(configPath, body);
  utimesSync(configPath, stamp.atime, stamp.mtime);
  driverGit(swapRepo, ["status", "--porcelain"]);
  driverGit(swapRepo, ["add", "readme.txt"]);
  expect(existsSync(swapMarker), "config swapped after enumeration ran on the host").toBe(false);

  const slow = mkdtempSync(join(tmpdir(), "r18-slowgit-"));
  const slowRepo = join(slow, "repo");
  mkdirSync(slowRepo);
  const fakeBin = join(slow, "bin");
  mkdirSync(fakeBin);
  const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim() || "/usr/bin/git";
  writeFileSync(join(fakeBin, "git"), `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "--list" ]; then sleep 5; exit 0; fi\ndone\nexec ${JSON.stringify(realGit)} "$@"\n`);
  chmodSync(join(fakeBin, "git"), 0o755);
  git(slowRepo, "init", "--quiet", "-b", "main");
  seed(slowRepo);
  const previousPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${previousPath ?? ""}`;
  const started = Date.now();
  let status: { status: number | null; stderr?: string } = { status: 1, stderr: "" };
  try {
    setHostGitDeadline(Date.now() + 400);
    status = driverGit(slowRepo, ["status", "--porcelain"]);
  } finally {
    setHostGitDeadline(0);
    process.env.PATH = previousPath;
  }
  const elapsed = Date.now() - started;
  expect(elapsed, "config enumeration ignored the step deadline").toBeLessThan(1_500);
  expect(String(status.stderr ?? "")).toContain("timeout");
}, 20_000);

it("R18-05 reclaims a dead recover file and does not unlink a live lock", () => {
  const dir = mkdtempSync(join(tmpdir(), "r18-recover-"));
  const lock = join(dir, "mutex");
  const ready = join(dir, "ready");
  writeFileSync(lock, `${JSON.stringify({ pid: 2 ** 30, proc_start: "dead", token: "stale" })}\n`);
  writeFileSync(`${lock}.recover`, "");
  const child = spawn(process.execPath, [LOCK_HELPER, lock, ready], { stdio: ["ignore", "ignore", "ignore"] });
  const started = Date.now();
  while (!existsSync(ready) && Date.now() - started < 5_000) sleep(20);
  try { child.kill("SIGKILL"); } catch { /* already gone */ }
  expect(existsSync(ready), "dead .recover blocked the next publisher").toBe(true);

  const race = mkdtempSync(join(tmpdir(), "r18-race-"));
  const raceLock = join(race, "mutex");
  const raceReady = join(race, "ready");
  writeFileSync(raceLock, `${JSON.stringify({ pid: 2 ** 30, proc_start: "dead", token: "stale" })}\n`);
  const previous = process.env.GATE_LOCK_YIELD;
  process.env.GATE_LOCK_YIELD = "before-unlink";
  const recoverer = spawn(process.execPath, [LOCK_HELPER, raceLock, raceReady], { stdio: ["ignore", "ignore", "ignore"] });
  const yieldPath = `${raceLock}.yield`;
  const yieldStarted = Date.now();
  while (!existsSync(yieldPath) && Date.now() - yieldStarted < 5_000) sleep(20);
  const live = `${JSON.stringify({ pid: process.pid, proc_start: processBirth(process.pid), token: "live" })}\n`;
  writeFileSync(raceLock, live);
  writeFileSync(`${raceLock}.continue`, "1");
  sleep(300);
  try { recoverer.kill("SIGKILL"); } catch { /* already gone */ }
  if (previous === undefined) delete process.env.GATE_LOCK_YIELD;
  else process.env.GATE_LOCK_YIELD = previous;
  expect(existsSync(yieldPath), "recoverer unlinked without a yield point").toBe(true);
  expect(readFileSync(raceLock, "utf8")).toBe(live);
}, 20_000);

it("R18-06 refuses a clean candidate main and hides the host path outside the harness", () => {
  const repo = initRepo("r18-main-");
  copyTree(DRIVER, join(repo, "gate/driver"));
  copyTree(TOOLS, join(repo, "gate/tools"));
  writeFileSync(join(repo, "README.md"), "candidate\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "main");
  const sha = git(repo, "rev-parse", "HEAD");
  const fake = mkdtempSync(join(tmpdir(), "r18-docker-"));
  writeFileSync(join(fake, "docker"), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$DOCKER_LOG\"\nexit 1\n");
  chmodSync(join(fake, "docker"), 0o755);
  const log = join(fake, "log");
  const ran = spawnSync(process.execPath, [join(repo, "gate/driver/index.mjs"), "--repo", repo, "--sha", sha], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${fake}:${process.env.PATH ?? ""}`, DOCKER_LOG: log },
  });
  const text = `${ran.stdout ?? ""}\n${ran.stderr ?? ""}`;
  expect(text).toContain("formal runner is the candidate checkout");
  expect(existsSync(log), "docker ran before the refusal").toBe(false);
  const runs = join(repo, "runs");
  expect(existsSync(runs) ? readdirSync(runs) : []).toEqual([]);
  expect(existsSync(join(repo, "reports"))).toBe(false);

  const hidden = gateFixture();
  const calls: Call[] = [];
  const exec = (argv: string[], opts: { timeoutMs?: number } = {}): ExecResult => {
    calls.push({ argv: [...argv], timeoutMs: opts.timeoutMs });
    if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
    if (argv[0] === "gitleaks") {
      const reportAt = argv.indexOf("--report-path");
      if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] ?? "", "[]\n");
      return { status: 0, stdout: "", stderr: "" };
    }
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
    return { status: 0, stdout: "", stderr: "" };
  };
  runGate(hidden.repo, hidden.sha, ["--self-check", "--runner", hidden.runner, "--test-expose-host-path"], exec, false);
  const exposed = calls.some((call) => call.argv.includes(`GATE_TEST_HOST_REPO=${hidden.repo}`));
  expect(exposed, "production self-check accepted --test-expose-host-path").toBe(false);
  const shown = gateFixture();
  calls.length = 0;
  runGate(shown.repo, shown.sha, ["--self-check", "--runner", shown.runner, "--test-expose-host-path"], exec, true);
  expect(calls.some((call) => call.argv.includes(`GATE_TEST_HOST_REPO=${shown.repo}`))).toBe(true);
}, 90_000);

it("R18-07 fails the receipt when only the final scan hits", () => {
  const { repo, sha, runner } = gateFixture();
  const result = runGate(repo, sha, ["--self-check", "--runner", runner, "--step-timeout-s", "30"], (argv) => {
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      const file = evidenceFile(argv);
      if (file) {
        mkdirSync(dirname(file), { recursive: true });
        const work = argv.find((arg) => arg.endsWith(":/work:ro")) ?? "";
        const files = readdirSync(join(work.slice(0, -":/work:ro".length), "tests/acceptance")).filter((name) => name.endsWith(".test.ts"));
        writeGateReport(argv, file, {
          success: true, numTotalTests: files.length, numPassedTests: files.length, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
          testResults: files.map((name) => ({ name: `tests/acceptance/${name}`, status: "passed", assertionResults: [{ ancestorTitles: [], title: "ok", fullName: "ok", status: "passed", failureMessages: [] }] })),
        });
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    if (argv.includes("vitest")) {
      writeReport(argv, true);
      return { status: 0, stdout: "", stderr: "" };
    }
    const sbom = argv.indexOf("--output-file");
    if (sbom >= 0 && argv[sbom + 1]) {
      writeFileSync(argv[sbom + 1] as string, `${JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [{ name: "zod" }] })}\n`);
    }
    if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
    if (argv[0] === "gitleaks" && argv.includes("--no-git")) {
      const source = argv[argv.indexOf("--source") + 1] ?? "";
      try {
        if (statSync(source).isDirectory()) {
          const reportAt = argv.indexOf("--report-path");
          if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] ?? "", "[]\n");
          return { status: 0, stdout: "", stderr: "" };
        }
      } catch { /* receipt and sbom scans are files */ }
      return { status: 1, stdout: "", stderr: "" };
    }
    if (argv[0] === "gitleaks") {
      const reportAt = argv.indexOf("--report-path");
      if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] ?? "", "[]\n");
      return { status: 0, stdout: "", stderr: "" };
    }
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
    if (argv.some((arg) => arg.includes("license-checker"))) return { status: 0, stdout: `${JSON.stringify({ "zod@4.6.7": { licenses: "MIT" } })}\n`, stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  });
  expect(result.code).toBe(1);
  expect(existsSync(join(repo, "reports", "gate", sha))).toBe(false);
  const quarantine = join(runner, "quarantine");
  const name = existsSync(quarantine) ? readdirSync(quarantine).find((file) => file.endsWith(".txt")) : "";
  const text = name ? readFileSync(join(quarantine, name), "utf8") : "";
  expect(text).not.toMatch(/GATE PASS /);
  expect(text.trim().split("\n").at(-1)).toBe(`GATE FAIL ${sha} self-check`);
}, 60_000);

it("R18-08 shares one deadline across kill, rm, and disappearance", () => {
  const { repo, sha, runner } = gateFixture();
  const calls: Call[] = [];
  runGate(repo, sha, ["--self-check", "--runner", runner, "--step-timeout-s", "5"], (argv, opts = {}) => {
    calls.push({ argv: [...argv], timeoutMs: opts.timeoutMs });
    if (argv[0] === "docker" && argv[1] === "run" && argv.includes("eslint")) {
      sleep(Math.min(opts.timeoutMs ?? 0, 6_000));
      return { status: null, stdout: "", stderr: "", timedOut: true, signal: "SIGKILL" };
    }
    if (argv.includes("vitest")) {
      writeReport(argv, true);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
    if (argv[0] === "gitleaks") {
      const reportAt = argv.indexOf("--report-path");
      if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
      return { status: 0, stdout: "", stderr: "" };
    }
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
    if (argv[0] === "docker" && argv[1] === "rm") return { status: 1, stdout: "", stderr: "Error: No such container: gone" };
    if (argv.some((arg) => arg.includes("license-checker"))) return { status: 0, stdout: `${JSON.stringify({ "zod@4.6.7": { licenses: "MIT" } })}\n`, stderr: "" };
    const sbom = argv.indexOf("--output-file");
    if (sbom >= 0 && argv[sbom + 1]) writeFileSync(argv[sbom + 1] as string, `${JSON.stringify({ components: [{ name: "zod" }] })}\n`);
    return { status: 0, stdout: "", stderr: "" };
  });
  const kill = calls.find((call) => call.argv[0] === "docker" && call.argv[1] === "kill" && call.argv.some((arg) => arg.includes("-lint")));
  const removed = calls.filter((call) => call.argv[0] === "docker" && call.argv[1] === "rm" && call.argv.some((arg) => arg.includes("-lint")));
  const inspected = calls.filter((call) => call.argv[0] === "docker" && call.argv[1] === "inspect" && call.argv.some((arg) => arg.includes("-lint")));
  expect(kill, "kill was not attempted inside the deadline").toBeTruthy();
  expect(removed.length, "rm was not attempted inside the deadline").toBeGreaterThan(0);
  expect(inspected.length, "disappearance was not verified").toBeGreaterThan(0);
  for (const call of [kill, ...removed, ...inspected]) {
    expect(call?.timeoutMs ?? 15_000).toBeGreaterThan(0);
    expect(call?.timeoutMs ?? 15_000).toBeLessThan(8_000);
  }
  const dir = join(repo, "reports", "gate", sha);
  const receiptName = existsSync(dir) ? readdirSync(dir).find((file) => file.endsWith(".txt")) : "";
  const receipt = receiptName ? readFileSync(join(dir, receiptName), "utf8") : "";
  expect(receipt).toMatch(/typecheck (pass|fail|not-run\([a-z-]+\))/);
}, 90_000);

it("R18-09 pins gitleaks before exec and scans the worktree", () => {
  const root = mkdtempSync(join(tmpdir(), "r18-pin-"));
  const bin = join(root, "gitleaks");
  const marker = join(root, "executed");
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' ran >> ${JSON.stringify(marker)}\nprintf '8.30.1\\n'\nexit 0\n`);
  chmodSync(bin, 0o755);
  const { repo, sha, runner } = gateFixture();
  let invoked = 0;
  runGate(repo, sha, ["--self-check", "--runner", runner, "--gitleaks", bin, "--step-timeout-s", "30"], (argv) => {
    if (argv[0] === bin) invoked += 1;
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
    return { status: 0, stdout: "", stderr: "" };
  });
  expect(invoked, "unpinned gitleaks was executed").toBe(0);
  expect(existsSync(marker), "unpinned gitleaks binary ran").toBe(false);

  const again = gateFixture();
  const calls: string[][] = [];
  runGate(again.repo, again.sha, ["--self-check", "--runner", again.runner, "--step-timeout-s", "30"], (argv) => {
    calls.push([...argv]);
    if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
    if (argv[0] === "gitleaks") {
      const reportAt = argv.indexOf("--report-path");
      if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] ?? "", "[]\n");
      return { status: 0, stdout: "", stderr: "" };
    }
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
    return { status: 0, stdout: "", stderr: "" };
  });
  const detects = calls.filter((argv) => argv[0] === "gitleaks" && argv[1] === "detect");
  expect(detects.some((argv) => argv.includes("--log-opts=--all"))).toBe(true);
  expect(detects.some((argv) => argv.includes("--no-git"))).toBe(true);
}, 90_000);

it("R18-10 redacts invalid UTF-8 without throwing", () => {
  const samples = [
    Uint8Array.from([0xf4, 0x90, 0x80, 0x80]),
    Uint8Array.from([0xed, 0xa0, 0x80]),
    Uint8Array.from([0xe2, 0x82]),
    Uint8Array.from([0x80, 0xff, 0xc0, 0xaf]),
    Uint8Array.from([0x68, 0x69, 0xf4, 0x90, 0x80, 0x80, 0x21]),
  ];
  for (const bytes of samples) {
    const batch = redact(new TextDecoder("utf-8", { fatal: false }).decode(bytes), []).text;
    for (let cut = 0; cut <= bytes.length; cut += 1) {
      const stream = createStreamRedactor([]);
      let out = "";
      expect(() => {
        out = stream.push(bytes.slice(0, cut)) + stream.push(bytes.slice(cut)) + stream.end();
      }).not.toThrow();
      expect(out).toBe(batch);
    }
  }
});
