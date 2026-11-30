// R4-01 / R4-03 / R4-04 / R4-06: host red-green, tool mount, isolation hold, scanner pin.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { plantLiveDriver } from "./plant-driver.js";

const trash: string[] = [];
afterEach(() => {
  for (const root of trash.splice(0)) {
    try { chmodSync(root, 0o755); } catch { /* a file */ }
    rmSync(root, { recursive: true, force: true });
  }
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "c1-r4-exec-"));
  trash.push(root);
  return root;
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "c1",
      GIT_AUTHOR_EMAIL: "c1@example.com",
      GIT_COMMITTER_NAME: "c1",
      GIT_COMMITTER_EMAIL: "c1@example.com",
    },
  });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || "git failed").trim());
  return (result.stdout ?? "").trim();
}

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function fixture(): { repo: string; sha: string } {
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  git(repo, ["init", "--quiet", "-b", "main"]);
  put(repo, "package.json", `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0", dependencies: { zod: "4.6.7" } })}\n`);
  put(repo, "package-lock.json", `${JSON.stringify({
    name: "fixture",
    lockfileVersion: 3,
    packages: { "": { name: "fixture" }, "node_modules/zod": { version: "4.6.7", resolved: "https://registry.npmjs.org/zod/-/zod-4.6.7.tgz", integrity: "sha512-abc" } },
  })}\n`);
  put(repo, "tsconfig.json", `${JSON.stringify({ compilerOptions: { strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true } })}\n`);
  put(repo, "docs/GLOSSARY.md", "# G\n\n## 2. Events\n\n## 3. Stops\n\n## 4. Checks\n\n## 4b. Detectors\n");
  put(repo, "contracts/enums.schema.json", `${JSON.stringify({ $defs: { stop_reason: { enum: [] }, check_id: { enum: [] }, guard_detector: { enum: [] } } })}\n`);
  put(repo, "gate/required-suites.json", `${JSON.stringify(["unit"])}\n`);
  put(repo, "tests/unit/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "fixture"]);
  return { repo, sha: git(repo, ["rev-parse", "HEAD"]) };
}

function trustedRunner(from?: string): string {
  const runner = join(scratch(), "runner");
  if (from) {
    git(dirname(from), ["clone", "--quiet", from, runner]);
  } else {
    mkdirSync(runner);
    git(runner, ["init", "--quiet", "-b", "main"]);
  }
  plantLiveDriver(runner);
  const lock = {
    name: "gate-tools",
    lockfileVersion: 3,
    packages: {
      "": { name: "gate-tools" },
      "node_modules/leftpad": { version: "1.0.0", resolved: "https://registry.npmjs.org/leftpad/-/leftpad-1.0.0.tgz", integrity: "sha512-abc" },
    },
  };
  put(runner, "gate/tools/package.json", `${JSON.stringify({ name: "gate-tools", private: true })}\n`);
  put(runner, "gate/tools/package-lock.json", `${JSON.stringify(lock)}\n`);
  git(runner, ["add", "-A"]);
  git(runner, ["commit", "--quiet", "-m", "tools"]);
  writeFileSync(join(runner, ".git", "info", "exclude"), "node_modules\n", { flag: "a" });
  mkdirSync(join(runner, "gate/tools/node_modules/.bin"), { recursive: true });
  return runner;
}

interface Call { argv: string[] }
interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: { message: string; code?: string };
  signal?: string;
  timedOut?: boolean;
}

function run(repo: string, sha: string, args: string[], exec: (argv: string[], opts?: { timeoutMs?: number }) => ExecResult) {
  const out = { text: "" };
  const err = { text: "" };
  const result = executeGate(repo, sha, args, {
    exec,
    stdout: { write(chunk: string) { out.text += chunk; } },
    stderr: { write(chunk: string) { err.text += chunk; } },
  }) as { code: number; stdout: string; stderr: string };
  return { ...result, out: out.text, err: err.text };
}

it("launches red-green from the host and mounts the schema tools tree read-only", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  const calls: Call[] = [];
  const exec = (argv: string[]): ExecResult => {
    calls.push({ argv: [...argv] });
    if (argv[0] === "gitleaks") {
      const reportAt = argv.indexOf("--report-path");
      if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
      return { status: 0, stdout: "v8.30.1\n", stderr: "" };
    }
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
    return { status: 0, stdout: "", stderr: "" };
  };
  run(repo, sha, ["--self-check", "--runner", runner], exec);
  const runs = calls.map((call) => call.argv).filter((argv) => argv[0] === "docker" && argv[1] === "run");
  const redGreen = runs.find((argv) => argv.includes("red-green") || argv.some((arg) => arg.includes("red-green-run.mjs")));
  expect(redGreen, "host red-green container was not started").toBeTruthy();
  expect(redGreen?.some((arg) => arg.includes("/opt/gate/index.mjs"))).toBe(false);
  expect(redGreen).toEqual(expect.arrayContaining([expect.stringContaining("red-green-run.mjs")]));
  expect(redGreen?.some((arg) => arg.endsWith(":/work:ro"))).toBe(true);
  // Child-process workers must not share a writable /report mount; the signed
  // envelope lands on /opt/gate-envelope instead (R21-03).
  expect(redGreen?.some((arg) => arg.includes("/opt/gate-envelope") && !arg.endsWith(":ro"))).toBe(true);
  expect(redGreen?.some((arg) => /:\/report$/.test(arg))).toBe(false);
  const schema = runs.find((argv) => argv.includes("schema"));
  expect(schema?.some((arg) => arg.endsWith("/opt/gate-tools:ro"))).toBe(true);
}, 20_000);

it("blocks later containers after an unconfirmed tool-install cleanup", () => {
  const { repo, sha } = fixture();
  const runner = trustedRunner(repo);
  const calls: Call[] = [];
  const exec = (argv: string[]): ExecResult => {
    calls.push({ argv: [...argv] });
    if (argv[0] === "gitleaks") {
      const reportAt = argv.indexOf("--report-path");
      if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
      return { status: 0, stdout: "v8.30.1\n", stderr: "" };
    }
    if (argv[0] === "docker" && argv[1] === "rm" && String(argv[2] ?? "").startsWith("c1-tools-")) {
      return { status: 1, stdout: "", stderr: "rm failed" };
    }
    if (argv[0] === "docker" && argv[1] === "inspect" && String(argv[2] ?? "").startsWith("c1-tools-")) {
      return { status: 0, stdout: "still-there", stderr: "" };
    }
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const result = run(repo, sha, ["--runner", runner], exec);
  const prepare = calls.filter((call) => call.argv.includes("npm") && call.argv.includes("ci") && !call.argv.some((arg) => arg.startsWith("c1-tools-")));
  expect(prepare, result.stdout).toHaveLength(0);
  expect(result.stdout + result.err).toContain("not-run(isolation-held)");
}, 20_000);

it("does not start the licence container when the audit container is still alive", () => {
  const { repo, sha } = fixture();
  const runner = trustedRunner(repo);
  const calls: Call[] = [];
  const exec = (argv: string[]): ExecResult => {
    calls.push({ argv: [...argv] });
    if (argv[0] === "gitleaks") {
      const reportAt = argv.indexOf("--report-path");
      if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
      return { status: 0, stdout: "v8.30.1\n", stderr: "" };
    }
    if (argv.includes("audit")) return { status: null, stdout: "", stderr: "timeout", timedOut: true, signal: "SIGTERM" };
    const name = argv[1] === "rm" || argv[1] === "inspect" || argv[1] === "kill" ? String(argv.at(-1) ?? "") : "";
    if (name.includes("deps-audit") && (argv[1] === "rm" || argv[1] === "kill")) return { status: 1, stdout: "", stderr: "busy" };
    if (name.includes("deps-audit") && argv[1] === "inspect") return { status: 0, stdout: "alive", stderr: "" };
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
    return { status: 0, stdout: "", stderr: "" };
  };
  run(repo, sha, ["--runner", runner], exec);
  expect(calls.some((call) => call.argv.some((arg) => arg.includes("license-checker")))).toBe(false);
}, 20_000);

it("fails closed when gitleaks version is not the pinned release", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  const calls: Call[] = [];
  const exec = (argv: string[]): ExecResult => {
    calls.push({ argv: [...argv] });
    if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "v0.0.0\n", stderr: "" };
    if (argv[0] === "docker" && argv[1] === "run") return { status: 0, stdout: "CANDIDATE_RAW_OUTPUT\n", stderr: "CANDIDATE_RAW_ERR\n" };
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const result = run(repo, sha, ["--self-check", "--runner", runner], exec);
  const dir = join(repo, "reports/gate", sha);
  expect(existsSync(dir), result.err).toBe(true);
  const receiptName = readdirSync(dir).find((file) => file.endsWith(".txt"));
  expect(receiptName).toBeTruthy();
  const receipt = readFileSync(join(dir, receiptName ?? ""), "utf8");
  expect(receipt).toContain("secrets fail");
  expect(receipt).toContain(`GATE FAIL ${sha}`);
  expect(receipt).toContain("scanner unverified");
  expect(receipt).not.toContain("v0.0.0");
  expect(receipt).not.toContain("CANDIDATE_RAW_OUTPUT");
  expect(receipt).not.toContain("CANDIDATE_RAW_ERR");
  expect(readdirSync(dir).some((file) => file.endsWith(".sbom.json"))).toBe(false);
  const runs = join(runner, "runs");
  const evidence = existsSync(runs) ? readdirSync(runs) : [];
  expect(evidence.some((file) => file.endsWith(".done"))).toBe(false);
  expect(evidence.some((file) => file.endsWith(".sbom.json"))).toBe(false);
  for (const file of evidence) {
    const text = readFileSync(join(runs, file), "utf8");
    expect(text).not.toContain("CANDIDATE_RAW_OUTPUT");
    expect(text).not.toContain("v0.0.0");
  }
  expect(calls.some((call) => call.argv[0] === "gitleaks" && call.argv[1] === "detect")).toBe(false);
}, 20_000);

const PREPARE_LEAK = "PREPARE_STDOUT_LEAK_r7 sk-ant-secret123456789\nPREPARE_STDERR_LEAK_r7 arbitrary-secret-token-r7";

function publishedText(repo: string, sha: string, runner: string): { report: string; runs: string; done: boolean } {
  const dir = join(repo, "reports/gate", sha);
  const reportName = readdirSync(dir).find((file) => file.endsWith(".txt")) ?? "";
  const report = readFileSync(join(dir, reportName), "utf8");
  const runsDir = join(runner, "runs");
  const runName = readdirSync(runsDir).find((file) => file.endsWith(".txt")) ?? "";
  const runs = readFileSync(join(runsDir, runName), "utf8");
  const done = readdirSync(runsDir).some((file) => file.endsWith(".done"));
  return { report, runs, done };
}

function refusePrepareLeak(argv: string[]): ExecResult | undefined {
  if (argv[0] === "docker" && argv[1] === "run" && argv.some((arg) => arg.includes("-prepare"))) {
    return { status: 1, stdout: PREPARE_LEAK, stderr: "stderr-only-secret-fragment\n" };
  }
  return undefined;
}

it("does not publish prepare output when gitleaks exits 2", () => {
  const { repo, sha } = fixture();
  const runner = trustedRunner(repo);
  const exec = (argv: string[]): ExecResult => {
    const leaked = refusePrepareLeak(argv);
    if (leaked) return leaked;
    if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
    if (argv[0] === "gitleaks" && argv.includes("--log-opts=--all")) return { status: 2, stdout: "gitleaks-detect-raw\n", stderr: "gitleaks-exit-two\n" };
    if (argv[0] === "gitleaks") {
      const reportAt = argv.indexOf("--report-path");
      if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
      return { status: 0, stdout: "", stderr: "" };
    }
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const result = run(repo, sha, ["--runner", runner], exec);
  expect(result.code).toBe(1);
  const { report, runs, done } = publishedText(repo, sha, runner);
  for (const text of [report, runs]) {
    expect(text).not.toContain("PREPARE_STDOUT_LEAK_r7");
    expect(text).not.toContain("PREPARE_STDERR_LEAK_r7");
    expect(text).not.toContain("arbitrary-secret-token-r7");
    expect(text).not.toContain("sk-ant-secret123456789");
    expect(text).not.toContain("stderr-only-secret-fragment");
    expect(text).not.toContain("gitleaks-detect-raw");
    expect(text).not.toContain("gitleaks-exit-two");
    expect(text).toContain("prepare failed");
    expect(text).toContain("scanner unverified");
    expect(text).toContain(`GATE FAIL ${sha} complete`);
  }
  expect(done).toBe(false);
}, 20_000);

it("does not publish prepare output when gitleaks is missing", () => {
  const { repo, sha } = fixture();
  const runner = trustedRunner(repo);
  const exec = (argv: string[]): ExecResult => {
    const leaked = refusePrepareLeak(argv);
    if (leaked) return leaked;
    if (argv[0] === "gitleaks") return { status: null, stdout: "", stderr: "", error: { message: "spawn gitleaks ENOENT", code: "ENOENT" } };
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const result = run(repo, sha, ["--runner", runner], exec);
  expect(result.code).toBe(1);
  const { report, runs, done } = publishedText(repo, sha, runner);
  for (const text of [report, runs]) {
    expect(text).toContain("prepare failed");
    expect(text).toContain("scanner unverified");
    expect(text).toContain(`GATE FAIL ${sha} complete`);
    expect(text).not.toContain("PREPARE_STDOUT_LEAK_r7");
    expect(text).not.toContain("arbitrary-secret-token-r7");
    expect(text).not.toContain("sk-ant-secret123456789");
    expect(text).not.toContain("stderr-only-secret-fragment");
  }
  expect(done).toBe(false);
}, 20_000);
