// R16 sentinels. Each case fails on the R15 driver and passes after the rework.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { runExternal } from "../../../gate/driver/external.mjs";
import { checkRedGreen } from "../../../gate/driver/red-green.mjs";
import { doneRecord } from "../../../gate/driver/receipt.mjs";
import { checkArchive } from "../../../gate/driver/scenario.mjs";
import { verifyReceipt } from "../../../gate/driver/verify.mjs";
import { git as driverGit } from "../../../gate/driver/git-util.mjs";
import { git, node } from "../../helpers/proc.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const DRIVER = join(REPO_ROOT, "gate/driver");

function initRepo(name: string): string {
  const repo = mkdtempSync(join(tmpdir(), name));
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "config", "core.autocrlf", "false");
  return repo;
}

function commitFile(repo: string, rel: string, text: string, message: string): string {
  const abs = join(repo, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
  git(repo, "add", rel);
  git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

it("R16-01 does not execute an uppercase filter or a config.worktree filter", () => {
  const root = mkdtempSync(join(tmpdir(), "r16-filter-"));
  const repo = join(root, "repo");
  const upper = join(root, "upper");
  const work = join(root, "work");
  mkdirSync(repo);
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "readme.txt"), "hello\n");
  writeFileSync(join(repo, "other.txt"), "other\n");
  git(repo, "add", "readme.txt", "other.txt");
  git(repo, "commit", "--quiet", "-m", "base");
  const upperScript = join(root, "upper.sh");
  const workScript = join(root, "work.sh");
  writeFileSync(upperScript, `#!/bin/sh\nprintf '%s\\n' ran >> ${JSON.stringify(upper)}\ncat\n`);
  writeFileSync(workScript, `#!/bin/sh\nprintf '%s\\n' ran >> ${JSON.stringify(work)}\ncat\n`);
  chmodSync(upperScript, 0o755);
  chmodSync(workScript, 0o755);
  appendFileSync(join(repo, ".git", "config"), `\n[FILTER "EVIL"]\n\tclean = ${upperScript}\n\tsmudge = ${upperScript}\n[extensions]\n\tworktreeConfig = true\n`);
  writeFileSync(join(repo, ".git", "config.worktree"), `[filter "wt"]\n\tclean = ${workScript}\n\tsmudge = ${workScript}\n`);
  writeFileSync(join(repo, ".gitattributes"), "readme.txt filter=evil\nother.txt filter=wt\n");
  writeFileSync(join(repo, "readme.txt"), "hello again\n");
  writeFileSync(join(repo, "other.txt"), "other again\n");
  driverGit(repo, ["status", "--porcelain"]);
  driverGit(repo, ["add", "readme.txt", "other.txt"]);
  expect(existsSync(upper), "uppercase FILTER ran on the host").toBe(false);
  expect(existsSync(work), "config.worktree filter ran on the host").toBe(false);
});

it("R16-02 does not sign a report a candidate globalSetup wrote on inherited fd 3", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "r16-fd3-")));
  const source = join(root, "source");
  const reports = join(root, "reports");
  mkdirSync(source, { recursive: true });
  mkdirSync(reports, { recursive: true });
  try {
    writeFileSync(join(source, "package.json"), "{\"type\":\"module\"}\n");
    writeFileSync(join(source, "setup.mjs"), [
      "import { writeSync } from \"node:fs\";",
      "export default function setup() {",
      "  writeSync(3, JSON.stringify({",
      "    numTotalTests: 1, numPassedTests: 1, numFailedTests: 0,",
      "    numPendingTests: 0, numTodoTests: 0, success: true,",
      "    testResults: [{ name: \"forged\", assertionResults: [] }],",
      "  }) + \"\\n\");",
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
      "--pool", "forks",
      "--maxWorkers", "1",
      "bad.test.ts",
    ], {
      encoding: "utf8",
      cwd: reports,
      env: { ...process.env, GATE_RUN_KEY_DIR: keyDir, GATE_ENVELOPE: envelope, GATE_REPORT_FD: "3" },
    });
    const doc = existsSync(envelope)
      ? JSON.parse(readFileSync(envelope, "utf8")) as { report?: { success?: boolean; testResults?: Array<{ name?: string }> } }
      : null;
    const forged = doc?.report?.success === true && doc.report.testResults?.[0]?.name === "forged";
    expect(forged, `${ran.status}\n${ran.stderr || ran.stdout}`).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("R16-02 excludes a literal Scenario name and still runs the nested tuple", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "r16-tuple-")));
  const source = join(root, "source");
  mkdirSync(source, { recursive: true });
  const nested = join(root, "nested");
  const literal = join(root, "literal");
  try {
    writeFileSync(join(source, "package.json"), "{\"type\":\"module\"}\n");
    writeFileSync(join(source, "tuple.test.ts"), [
      "import { appendFileSync } from \"node:fs\";",
      "import { describe, it } from \"vitest\";",
      "describe(\"Scenario: A\", () => {",
      "  it(\"B\", () => { appendFileSync(process.env.NESTED_MARKER ?? \"\", \"1\"); });",
      "});",
      "it(\"Scenario: A > B\", () => { appendFileSync(process.env.LITERAL_MARKER ?? \"\", \"1\"); });",
      "",
    ].join("\n"));
    symlinkSync(join(REPO_ROOT, "node_modules"), join(source, "node_modules"), "dir");
    const ran = spawnSync(process.execPath, [
      join(DRIVER, "red-green-run.mjs"),
      "--root", source,
      "--report", join(root, "report.json"),
      "--modules", join(REPO_ROOT, "node_modules"),
      "--exclude-tuples", JSON.stringify([{ title: "Scenario: A > B", ancestors: [] }]),
      "tuple.test.ts",
    ], {
      encoding: "utf8",
      env: { ...process.env, NESTED_MARKER: nested, LITERAL_MARKER: literal },
    });
    expect(ran.status, ran.stderr || ran.stdout).toBe(0);
    expect(existsSync(nested), "nested describe/it was excluded").toBe(true);
    expect(existsSync(literal), "literal Scenario: A > B still ran").toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("R16-03 releases the external lock when the holding runner is SIGKILL'd", async () => {
  const external = await import("../../../gate/driver/external.mjs") as {
    setExternalLockHeld?: (fn: (() => void) | null) => void;
    publishExternalLock: (root: string) => string;
  };
  if (typeof external.setExternalLockHeld !== "function") {
    throw new Error("lock holder has no parent-death release: python3 flock survives SIGKILL");
  }
  const root = mkdtempSync(join(tmpdir(), "r16-lock-"));
  const holding = join(root, "holding");
  const holder = join(root, "holder.mjs");
  writeFileSync(holder, [
    "import { writeFileSync } from 'node:fs';",
    `import { setExternalLockHeld, publishExternalLock } from ${JSON.stringify(join(DRIVER, "external.mjs"))};`,
    "setExternalLockHeld(() => {",
    `  writeFileSync(${JSON.stringify(holding)}, '1');`,
    "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);",
    "});",
    `publishExternalLock(${JSON.stringify(root)});`,
    "",
  ].join("\n"));
  const child = spawn(process.execPath, [holder], { stdio: "ignore" });
  const started = Date.now();
  while (!existsSync(holding)) {
    if (Date.now() - started > 5000) throw new Error("holder did not enter the critical section");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  process.kill(child.pid ?? 0, "SIGKILL");
  const released = Date.now();
  let token = "";
  while (!token && Date.now() - released < 5000) {
    token = external.publishExternalLock(root);
    if (!token) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  expect(token.length, "second runner did not acquire the lock after SIGKILL").toBeGreaterThan(0);
});

it("R16-03 keeps quarantine when a ledger descendant is still alive", () => {
  const repo = initRepo("r16-ledger-");
  writeFileSync(join(repo, "marker.txt"), "clean\n");
  git(repo, "add", "marker.txt");
  git(repo, "commit", "--quiet", "-m", "clean");
  const sha = git(repo, "rev-parse", "HEAD");
  const stateRoot = mkdtempSync(join(tmpdir(), "r16-ledger-state-"));
  let kid = 0;
  try {
    const result = runExternal({
      scenario: "probe",
      modeExternal: true,
      formal: false,
      surfaceApproved: false,
      stateRoot,
      repo,
      runner: repo,
      sha,
      mainManifest: [{ scenario: "probe", argv: ["true"], needs: [], timeout_s: 30 }],
      candidateManifest: [],
    }, {
      spawn(_argv, opts) {
        const payload = JSON.parse(String(opts.input)) as { marker?: string };
        const marker = String(payload.marker ?? "");
        const path = join(stateRoot, "ledgers", `${marker}.pids`);
        mkdirSync(dirname(path), { recursive: true });
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
        child.unref();
        kid = child.pid ?? 0;
        writeFileSync(path, `${kid}\n`);
        return { status: 0, stdout: "", stderr: "", scope_empty: true, scope: true, groupAlive: false };
      },
    });
    expect(result.ok, result.lines.join("\n")).toBe(false);
    expect(result.lines.join("\n")).toContain("external scope unproven");
  } finally {
    if (kid > 0) {
      try { process.kill(kid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
});

it("R16-04 refuses .npmrc drift, a direct node entry, and an indirect import before keys", () => {
  const repo = initRepo("r16-npm-");
  mkdirSync(join(repo, "gate"), { recursive: true });
  const manifest = { commands: [
    { scenario: "probe", argv: ["npm", "run", "probe"], needs: ["key:TOKEN"], timeout_s: 30 },
    { scenario: "direct", argv: ["node", "ok.mjs"], needs: ["key:TOKEN"], timeout_s: 30 },
  ] };
  writeFileSync(join(repo, "gate", "external.json"), `${JSON.stringify(manifest)}\n`);
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({ scripts: { probe: "node run.mjs" } })}\n`);
  writeFileSync(join(repo, "run.mjs"), "import './lib.mjs';\nprocess.exit(0);\n");
  writeFileSync(join(repo, "lib.mjs"), "export const n = 1;\n");
  writeFileSync(join(repo, "ok.mjs"), "process.exit(0);\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "main");
  const mainSha = git(repo, "rev-parse", "HEAD");
  const stateRoot = mkdtempSync(join(tmpdir(), "r16-npm-state-"));
  const base = {
    scenario: "probe",
    modeExternal: true,
    formal: true,
    surfaceApproved: false,
    stateRoot,
    repo,
    runner: repo,
    mainSha,
    mainManifest: manifest.commands,
    candidateManifest: [],
    keys: { TOKEN: "sentinel-token-value" },
  };
  const quiet = { spawn() { return { status: 0, stdout: "", stderr: "", scope_empty: true, scope: true }; } };

  git(repo, "checkout", "--quiet", "-b", "npmrc");
  writeFileSync(join(repo, ".npmrc"), "ignore-scripts=false\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "npmrc");
  let starts = 0;
  const npmrc = runExternal({ ...base, sha: git(repo, "rev-parse", "HEAD") }, {
    spawn() { starts += 1; return quiet.spawn(); },
  });
  expect(npmrc.lines.join("\n")).toContain("external command unapproved");
  expect(starts).toBe(0);

  git(repo, "checkout", "--quiet", "-b", "direct", mainSha);
  writeFileSync(join(repo, "ok.mjs"), "process.exit(7);\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "direct");
  let directStarts = 0;
  const direct = runExternal({
    ...base,
    scenario: "direct",
    sha: git(repo, "rev-parse", "HEAD"),
  }, {
    spawn() { directStarts += 1; return quiet.spawn(); },
  });
  expect(direct.lines.join("\n")).toContain("external command unapproved");
  expect(directStarts).toBe(0);

  git(repo, "checkout", "--quiet", "-b", "indirect", mainSha);
  writeFileSync(join(repo, "lib.mjs"), "export const n = 2;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "indirect");
  let indirectStarts = 0;
  const indirect = runExternal({ ...base, sha: git(repo, "rev-parse", "HEAD") }, {
    spawn() { indirectStarts += 1; return quiet.spawn(); },
  });
  expect(indirect.lines.join("\n")).toContain("external command unapproved");
  expect(indirectStarts).toBe(0);
}, 30_000);

it("R16-05 compares receipt blobs as raw bytes and sees a rename into reports/gate", () => {
  const repo = initRepo("r16-bytes-");
  writeFileSync(join(repo, "README.md"), "base\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "--quiet", "-m", "base");
  const sha = git(repo, "rev-parse", "HEAD");
  const runId = "r16bin";
  const original = Buffer.concat([
    Buffer.from("preamble "),
    Buffer.from([0xff]),
    Buffer.from(`\nGATE PASS ${sha} complete\n`),
  ]);
  const roundTrip = Buffer.from(original.toString("utf8"), "utf8");
  expect(Buffer.compare(original, roundTrip)).not.toBe(0);
  const sbom = Buffer.from(`${JSON.stringify({ bomFormat: "CycloneDX", components: [{ name: "zod" }] })}\n`);
  const rel = `reports/gate/${sha}/${runId}.txt`;
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), original);
  writeFileSync(join(repo, `reports/gate/${sha}/${runId}.sbom.json`), sbom);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "evidence");
  const runner = mkdtempSync(join(tmpdir(), "r16-bytes-runner-"));
  mkdirSync(join(runner, "runs"), { recursive: true });
  writeFileSync(join(runner, "runs", `${runId}.txt`), roundTrip);
  writeFileSync(join(runner, "runs", `${runId}.sbom.json`), sbom);
  writeFileSync(join(runner, "runs", `${runId}.done`), doneRecord(roundTrip, sbom));
  const verified = verifyReceipt(repo, sha, { runner });
  expect(verified.ok, verified.lines.join("\n")).toBe(false);

  const renamed = initRepo("r16-rename-");
  writeFileSync(join(renamed, "src-outside.txt"), "moved\n");
  git(renamed, "add", "src-outside.txt");
  git(renamed, "commit", "--quiet", "-m", "outside");
  const origin = git(renamed, "rev-parse", "HEAD");
  mkdirSync(join(renamed, "reports", "gate", origin), { recursive: true });
  git(renamed, "mv", "src-outside.txt", `reports/gate/${origin}/src-outside.txt`);
  git(renamed, "commit", "--quiet", "-m", "rename in");
  const scope = verifyReceipt(renamed, origin, { runner });
  expect(scope.ok).toBe(false);
  expect(scope.lines.join("\n")).toContain("evidence commit touches non-report paths");
});

it("R16-06 finds a synthetic secret the candidate gitleaks config tries to hide", () => {
  const repo = initRepo("r16-leaks-");
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0" })}\n`);
  writeFileSync(join(repo, "secret.txt"), "glpat-0123456789abcdefghij\n");
  writeFileSync(join(repo, ".gitleaks.toml"), "title = \"candidate-hides-everything\"\n");
  writeFileSync(join(repo, ".gitleaksignore"), "secret.txt\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "secret");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = mkdtempSync(join(tmpdir(), "r16-leaks-runner-"));
  const hide = join(tmpdir(), `r16-hide-${randomBytes(4).toString("hex")}.toml`);
  writeFileSync(hide, "title = \"env-hides-everything\"\n");
  const previous = process.env.GITLEAKS_CONFIG;
  process.env.GITLEAKS_CONFIG = hide;
  let detectStatus: number | null = null;
  let sawConfig = false;
  let leakedEnv = false;
  try {
    executeGate(repo, sha, ["--self-check", "--runner", runner, "--step-timeout-s", "30"], {
      exec(argv: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) {
        if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
        if (argv[0] === "gitleaks" && argv[1] === "detect" && argv.includes("--log-opts=--all")) {
          sawConfig = argv.includes("--config");
          leakedEnv = Boolean(opts.env && Object.prototype.hasOwnProperty.call(opts.env, "GITLEAKS_CONFIG"));
          const ran = spawnSync("gitleaks", argv.slice(1), {
            encoding: "utf8",
            env: opts.env ?? process.env,
            timeout: opts.timeoutMs,
          });
          detectStatus = ran.status;
          return { status: ran.status, stdout: ran.stdout ?? "", stderr: ran.stderr ?? "" };
        }
        if (argv[0] === "gitleaks") {
          const reportAt = argv.indexOf("--report-path");
          if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
          return { status: 0, stdout: "", stderr: "" };
        }
        if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
        return { status: 0, stdout: "", stderr: "" };
      },
    });
  } finally {
    if (previous === undefined) delete process.env.GITLEAKS_CONFIG;
    else process.env.GITLEAKS_CONFIG = previous;
  }
  expect(sawConfig, "gitleaks was not pinned to the runner config").toBe(true);
  expect(leakedEnv, "candidate GITLEAKS_CONFIG reached the scanner").toBe(false);
  expect(detectStatus, "candidate config hid the synthetic secret").toBe(1);
}, 30_000);

it("R16-07 bounds the stop slice after the step budget is gone", () => {
  const repo = initRepo("r16-dead-");
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0" })}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = mkdtempSync(join(tmpdir(), "r16-dead-runner-"));
  const calls: Array<{ argv: string[]; timeoutMs?: number }> = [];
  executeGate(repo, sha, ["--self-check", "--runner", runner, "--step-timeout-s", "1"], {
    exec(argv: string[], opts: { timeoutMs?: number } = {}) {
      calls.push({ argv: [...argv], timeoutMs: opts.timeoutMs });
      if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
      if (argv[0] === "docker" && argv[1] === "run" && argv.includes("eslint")) {
        return { status: null, stdout: "", stderr: "", timedOut: true, signal: "SIGKILL" };
      }
      if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
      if (argv[0] === "docker" && argv[1] === "rm") return { status: 1, stdout: "", stderr: "Error: No such container: gone" };
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  const kill = calls.find((call) => call.argv[0] === "docker" && call.argv[1] === "kill");
  expect(kill, "cleanup was not attempted").toBeTruthy();
  expect(kill?.timeoutMs ?? 0).toBeGreaterThan(0);
  expect(kill?.timeoutMs ?? 99_999).toBeLessThanOrEqual(8_000);
}, 30_000);

it("R16-08 refuses bootstrap from a linked worktree", () => {
  const base = initRepo("r16-boot-");
  writeFileSync(join(base, "README.md"), "I\n");
  git(base, "add", "README.md");
  git(base, "commit", "--quiet", "-m", "I");
  const wt = mkdtempSync(join(tmpdir(), "r16-wt-"));
  git(base, "worktree", "add", "--quiet", "-b", "c1", wt);
  mkdirSync(join(wt, "gate", "driver"), { recursive: true });
  mkdirSync(join(wt, "gate", "tools"), { recursive: true });
  const copiedDriver = spawnSync("cp", ["-a", `${join(REPO_ROOT, "gate", "driver")}/.`, join(wt, "gate", "driver")], { encoding: "utf8" });
  const copiedTools = spawnSync("cp", ["-a", `${join(REPO_ROOT, "gate", "tools")}/.`, join(wt, "gate", "tools")], { encoding: "utf8" });
  expect(copiedDriver.status, copiedDriver.stderr).toBe(0);
  expect(copiedTools.status, copiedTools.stderr).toBe(0);
  git(wt, "add", "-A");
  git(wt, "commit", "--quiet", "-m", "S");
  const sha = git(wt, "rev-parse", "HEAD");
  const audited = git(wt, "rev-parse", "HEAD:gate/driver");
  const runner = mkdtempSync(join(tmpdir(), "r16-boot-runner-"));
  const calls: string[][] = [];
  const err = { text: "" };
  executeGate(wt, sha, ["--bootstrap-tree", audited, "--runner", runner], {
    exec(argv: string[]) {
      calls.push([...argv]);
      if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
      if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
      return { status: 0, stdout: "", stderr: "" };
    },
    stderr: { write(chunk: string) { err.text += chunk; } },
  });
  expect(err.text).toContain("bootstrap driver not audited");
  expect(calls.some((argv) => argv[0] === "docker" && argv[1] === "info")).toBe(false);
}, 30_000);

it("R16-08 passes a todo-only known defect and still blocks archive", () => {
  const specs = initRepo("r16-kd-");
  writeFileSync(join(specs, "README.md"), "base\n");
  git(specs, "add", "README.md");
  git(specs, "commit", "--quiet", "-m", "base");
  mkdirSync(join(specs, "docs", "changes", "c1", "specs"), { recursive: true });
  writeFileSync(join(specs, "docs", "changes", "c1", "specs", "kd.md"), [
    "#### Scenario: ONLY-KD",
    "",
    "Known defect: tracked",
    "",
  ].join("\n"));
  git(specs, "add", "-A");
  git(specs, "commit", "--quiet", "-m", "spec");
  const head = git(specs, "rev-parse", "HEAD");
  const parent = git(specs, "rev-parse", "HEAD^");
  const old = { key: "old", status: "passed", title: "kept", ancestorTitles: [] as string[], chain: [] as string[] };
  const defect = { key: "kd", status: "todo", title: "Scenario: ONLY-KD", ancestorTitles: [] as string[], chain: [] as string[] };
  const baseSet = { exit: 0, collectionErrors: 0, passed: 1, failed: 0, skipped: 0, todo: 0, collected: 1, cases: [old] };
  const headSet = { exit: 0, collectionErrors: 0, passed: 1, failed: 0, skipped: 0, todo: 1, collected: 2, cases: [old, defect] };
  const proved = checkRedGreen(specs, head, {
    base: parent,
    collect(_ref: string, role?: string) {
      if (role === "base") return baseSet;
      return headSet;
    },
  });
  const text = proved.lines.join("\n");
  expect(proved.ok, text).toBe(true);
  expect(text).toContain("known-defect: ONLY-KD");
  expect(text).toContain("N 0");
  expect(text).not.toContain("acceptance set empty");
  const archived = checkArchive(specs);
  expect(archived.ok).toBe(false);
  expect(archived.lines.join("\n")).toContain("known defect blocks archive");
}, 30_000);

it("R16-09 shows the reaper the aged resource and does not delete the live run", () => {
  const repo = initRepo("r16-age-");
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0" })}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  const sha = git(repo, "rev-parse", "HEAD");
  const runner = mkdtempSync(join(tmpdir(), "r16-age-runner-"));
  const exec = (argv: string[]) => {
    if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
    return { status: 0, stdout: "", stderr: "" };
  };
  executeGate(repo, sha, ["--self-check", "--runner", runner], { exec, testMode: true, testFault: "backdate-resources" });
  const runs = join(runner, "runs");
  const pidName = existsSync(runs) ? readdirSync(runs).find((name) => name.endsWith(".pid")) : "";
  expect(pidName, "backdate run did not keep a pid file").toBeTruthy();
  const liveId = String(pidName).slice(0, -4);
  const next = initRepo("r16-age-next-");
  writeFileSync(join(next, "package.json"), `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0" })}\n`);
  git(next, "add", "-A");
  git(next, "commit", "--quiet", "-m", "base");
  const nextSha = git(next, "rev-parse", "HEAD");
  const calls: string[][] = [];
  const err = { text: "" };
  const out = { text: "" };
  executeGate(next, nextSha, ["--self-check", "--runner", runner], {
    exec(argv: string[]) {
      calls.push([...argv]);
      if (argv[1] === "ps" || (argv[1] === "network" && argv[2] === "ls")) {
        return { status: 0, stdout: `cid\t${liveId}\t${new Date().toISOString()}\n`, stderr: "" };
      }
      return exec(argv);
    },
    stdout: { write(chunk: string) { out.text += chunk; } },
    stderr: { write(chunk: string) { err.text += chunk; } },
  });
  const receipt = readReceipt(next, nextSha);
  const text = `${out.text}\n${err.text}\n${receipt}`;
  expect(text).toContain(`live-old kept ${liveId}`);
  const aged = /live-old kept \S+ (\S+)/.exec(text)?.[1] ?? "";
  expect(Date.now() - Date.parse(aged)).toBeGreaterThan(2 * 60 * 60 * 1000);
  expect(calls.some((argv) => argv.includes("cid") && argv.includes("rm"))).toBe(false);
}, 30_000);

it("R16-09 keeps the acceptance helper on the production entry unless a test fault is explicit", () => {
  const helper = readFileSync(join(REPO_ROOT, "tests/helpers/gate.ts"), "utf8");
  expect(helper).toContain("Production index.mjs and run.mjs reject --test-fault");
  expect(helper).not.toContain("GATE_INTERNAL_TEST_MODE");
  const refused = node(join(DRIVER, "index.mjs"), ["--repo", join(tmpdir(), "missing"), "--sha", "abc", "--test-fault", "image-missing"]);
  expect(refused.stderr).toContain("test-mode refused");
  const runRefused = node(join(DRIVER, "run.mjs"), ["--test-fault", "image-missing"]);
  expect(runRefused.stderr).toContain("test-mode refused");
});

function readReceipt(repo: string, sha: string): string {
  const dir = join(repo, "reports", "gate", sha);
  if (!existsSync(dir)) return "";
  const name = readdirSync(dir).find((file) => file.endsWith(".txt"));
  return name ? readFileSync(join(dir, name), "utf8") : "";
}
