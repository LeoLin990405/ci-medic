// R13-01: the trusted wrapper mounts with the driver, the run key is handed over
// inside a directory (never a single bind-mounted file), and a formal run
// refuses when the locked runner Vitest tree is missing.
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { git } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { evidenceFile, writeGateReport } from "./signed-report.js";

const tmp = useTmpDirs();
const DRIVER_DIR = dirname(fileURLToPath(new URL("../../../gate/driver/execute.mjs", import.meta.url)));

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

function commitAll(repo: string, message: string): string {
  git(repo, "add", "-A");
  const dirty = git(repo, "status", "--porcelain");
  if (dirty) git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

function seed(repo: string): void {
  git(repo, "init", "--quiet", "-b", "main");
  put(repo, "package.json", `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0" })}\n`);
  put(repo, "package-lock.json", `${JSON.stringify({
    name: "fixture",
    lockfileVersion: 3,
    packages: {
      "": { name: "fixture" },
      "node_modules/zod": {
        version: "4.6.7",
        resolved: "https://registry.npmjs.org/zod/-/zod-4.6.7.tgz",
        integrity: "sha512-abc",
      },
    },
  })}\n`);
  put(repo, "tsconfig.json", `${JSON.stringify({ compilerOptions: { strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true } })}\n`);
  put(repo, "docs/GLOSSARY.md", "# G\n\n## 2. Events\n\n## 3. Stops\n\n## 4. Checks\n\n## 4b. Detectors\n");
  put(repo, "contracts/enums.schema.json", `${JSON.stringify({ $defs: { stop_reason: { enum: [] }, check_id: { enum: [] }, guard_detector: { enum: [] } } })}\n`);
  put(repo, "contracts/events/keep.txt", "keep\n");
  put(repo, "gate/required-suites.json", `${JSON.stringify(["unit"])}\n`);
  put(repo, "tests/unit/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
}

function baseExec(argv: string[]) {
  if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
  if (argv[0] === "gitleaks") {
    const reportAt = argv.indexOf("--report-path");
    if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
    return { status: 0, stdout: "", stderr: "" };
  }
  if (argv[0] === "docker" && argv[1] === "image") return { status: 0, stdout: "sha256:local\n", stderr: "" };
  if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
  return { status: 0, stdout: "", stderr: "" };
}

function plantDriver(runner: string): void {
  const copied = spawnSync("cp", ["-a", `${DRIVER_DIR}/.`, join(runner, "gate/driver")], { encoding: "utf8" });
  if (copied.status !== 0) throw new Error((copied.stderr || copied.stdout || "cp driver failed").trim());
}

/** A formal runner: a clean main checkout of the same driver tree. */
function runnerFrom(origin: string, pinnedVitest: boolean): string {
  const runner = tmp("r13-runner");
  git(origin, "clone", "--quiet", origin, runner);
  plantDriver(runner);
  put(runner, "gate/tools/package.json", `${JSON.stringify({ name: "gate-tools", private: true })}\n`);
  put(runner, "gate/tools/package-lock.json", `${JSON.stringify({
    name: "gate-tools",
    lockfileVersion: 3,
    packages: {
      "": { name: "gate-tools" },
      "node_modules/leftpad": {
        version: "1.0.0",
        resolved: "https://registry.npmjs.org/leftpad/-/leftpad-1.0.0.tgz",
        integrity: "sha512-abc",
      },
    },
  })}\n`);
  if (pinnedVitest) {
    writeFileSync(join(runner, ".git", "info", "exclude"), "node_modules\n", { flag: "a" });
    const modules = join(runner, "node_modules", "vitest");
    mkdirSync(join(modules, "dist", "workers"), { recursive: true });
    writeFileSync(join(modules, "vitest.mjs"), "// pinned runner vitest\n");
    writeFileSync(join(modules, "dist", "node.js"), "// pinned runner vitest\n");
    writeFileSync(join(modules, "dist", "workers", "threads.js"), "// pinned runner vitest\n");
  }
  git(runner, "add", "-A");
  git(runner, "commit", "--quiet", "-m", "runner");
  return runner;
}

function gate(repo: string, sha: string, runner: string, exec: (argv: string[]) => { status: number | null; stdout: string; stderr: string }) {
  const err = { text: "" };
  const result = executeGate(repo, sha, ["--runner", runner], {
    exec,
    stdout: { write() { /* the receipt is the evidence */ } },
    stderr: { write(chunk: string) { err.text += chunk; } },
  }) as { code: number };
  return { ...result, err: err.text };
}

function receiptOf(repo: string, sha: string): string {
  const dir = join(repo, "reports", "gate", sha);
  if (!existsSync(dir)) return "";
  const name = readdirSync(dir).find((file) => file.endsWith(".txt"));
  return name ? readFileSync(join(dir, name), "utf8") : "";
}

/** Every `-v <src>:<target>` pair of one docker argv. */
function mountsOf(argv: string[]): Array<{ source: string; target: string }> {
  const out: Array<{ source: string; target: string }> = [];
  for (let index = 0; index < argv.length - 1; index += 1) {
    if (argv[index] !== "-v") continue;
    const spec = argv[index + 1] ?? "";
    const at = spec.indexOf(":");
    if (at <= 0) continue;
    const rest = spec.slice(at + 1).split(":");
    out.push({ source: spec.slice(0, at), target: rest[0] ?? "" });
  }
  return out;
}

function unitReport() {
  return {
    success: true,
    numTotalTests: 1,
    numPassedTests: 1,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [{
      name: "tests/unit/ok.test.ts",
      assertionResults: [{ status: "passed", title: "ok", fullName: "ok", ancestorTitles: [], failureMessages: [] }],
    }],
  };
}

it("mounts the trusted driver and hands the run key over inside a directory", () => {
  const origin = tmp("r13-mount-origin");
  seed(origin);
  const sha = commitAll(origin, "base");
  const candidate = tmp("r13-mount-candidate");
  git(origin, "clone", "--quiet", origin, candidate);
  const runner = runnerFrom(origin, true);
  const calls: string[][] = [];
  const seen: Array<{ mounts: Array<{ source: string; target: string }>; argv: string[]; keyDir: string; keyIsDir: boolean; keyFile: boolean }> = [];
  const ran = gate(candidate, sha, runner, (argv) => {
    calls.push([...argv]);
    if (argv[0] === "docker") {
      const mounts = mountsOf(argv);
      const keyDir = mounts.find((row) => row.target.startsWith("/opt/gate-run-key"))?.source ?? "";
      let keyIsDir = false;
      let keyFile = false;
      try { keyIsDir = lstatSync(keyDir).isDirectory(); } catch { keyIsDir = false; }
      try { keyFile = lstatSync(join(keyDir, "run.key")).isFile(); } catch { keyFile = false; }
      seen.push({ mounts, argv: [...argv], keyDir, keyIsDir, keyFile });
    }
    if (argv.some((arg) => arg.includes("vitest.mjs"))) {
      const file = evidenceFile(argv);
      if (file) writeGateReport(argv, file, unitReport());
    }
    return baseExec(argv);
  });
  const text = `${ran.err}\n${receiptOf(candidate, sha)}`;
  const suite = seen.find((row) => row.argv.some((arg) => arg.includes("vitest.mjs")) && row.argv.includes("tests/unit"));
  expect(suite, text).toBeTruthy();
  const mounts = suite?.mounts ?? [];
  // The wrapper lives in the driver tree, so that tree has to be mounted.
  expect(mounts.some((row) => row.target === "/opt/gate"), text).toBe(true);
  // The key is never a single bind-mounted file that the wrapper would have to
  // unlink; Linux refuses to remove a mount point.
  const keyMount = mounts.find((row) => row.target.startsWith("/opt/gate-run-key"));
  expect(keyMount, text).toBeTruthy();
  expect(keyMount?.target, text).not.toBe("/opt/gate-run-key");
  expect(suite?.keyIsDir, `${suite?.keyDir ?? ""} ${text}`).toBe(true);
  expect(suite?.keyFile, `${suite?.keyDir ?? ""} ${text}`).toBe(true);
  expect(mounts.some((row) => row.target === "/opt/gate-run-key"), text).toBe(false);
  const redGreen = seen.filter((row) => row.argv.some((arg) => arg.includes("red-green-run.mjs")));
  expect(redGreen.length, text).toBeGreaterThanOrEqual(3);
  for (const row of redGreen) {
    const roleKey = row.mounts.find((mount) => mount.target.startsWith("/opt/gate-run-key"));
    expect(roleKey?.target, text).not.toBe("/opt/gate-run-key");
    expect(row.mounts.some((mount) => mount.target === "/opt/gate"), text).toBe(true);
    expect(row.keyIsDir, `${row.keyDir} ${text}`).toBe(true);
    expect(row.keyFile, `${row.keyDir} ${text}`).toBe(true);
  }
}, 45_000);

it("signs passing and failing vitest reports from a read-only tree on inherited fd 3", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "r13-vitest-")));
  const source = join(root, "source");
  const reports = join(root, "reports");
  mkdirSync(source, { recursive: true });
  mkdirSync(reports, { recursive: true });
  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
  const probeName = ".fd3-probe.test.ts";
  expect(existsSync(join(repoRoot, "tests", "unit", "gate", probeName))).toBe(false);
  try {
    writeFileSync(join(source, "package.json"), "{\"type\":\"module\"}\n");
    writeFileSync(join(reports, "vitest.config.mjs"), `export default { cache: false, cacheDir: ${JSON.stringify(join(reports, "cache"))} };\n`);
    writeFileSync(join(source, "pass.test.ts"), "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
    writeFileSync(join(source, "fail.test.ts"), "import { expect, it } from \"vitest\";\nit(\"no\", () => expect(1).toBe(2));\n");
    symlinkSync(join(repoRoot, "node_modules"), join(source, "node_modules"), "dir");
    chmodSync(source, 0o555);
    for (const name of ["package.json", "pass.test.ts", "fail.test.ts"]) chmodSync(join(source, name), 0o444);
    const reporter = join(DRIVER_DIR, "inherited-fd-reporter.mjs");
    const wrapper = join(DRIVER_DIR, "trusted-vitest.mjs");
    const vitestBin = join(repoRoot, "node_modules/vitest/vitest.mjs");
    const sign = (file: string) => {
      const keyDir = join(reports, `keys-${file}`);
      mkdirSync(keyDir, { recursive: true });
      const key = randomBytes(32);
      writeFileSync(join(keyDir, "run.key"), key);
      const envelope = join(reports, `${file}.json`);
      const ran = spawnSync(process.execPath, [
        wrapper, "--",
        process.execPath, vitestBin, "run",
        "--root", source,
        "--config", join(reports, "vitest.config.mjs"),
        "--reporter", reporter,
        "--pool", "forks",
        "--maxWorkers", "1",
        join(source, file),
      ], {
        encoding: "utf8",
        cwd: reports,
        env: { ...process.env, GATE_RUN_KEY_DIR: keyDir, GATE_ENVELOPE: envelope, GATE_REPORT_FD: "3" },
      });
      return { ran, key, envelope };
    };
    const passed = sign("pass.test.ts");
    expect(passed.ran.status, passed.ran.stderr || passed.ran.stdout).toBe(0);
    const passDoc = JSON.parse(readFileSync(passed.envelope, "utf8")) as { report: { success: boolean; numPassedTests: number }; hmac: string };
    expect(passDoc.report.success).toBe(true);
    expect(passDoc.report.numPassedTests).toBe(1);
    expect(passDoc.hmac).toBe(createHmac("sha256", passed.key).update(JSON.stringify(passDoc.report)).digest("hex"));
    const failed = sign("fail.test.ts");
    expect(failed.ran.status).not.toBe(0);
    const failDoc = JSON.parse(readFileSync(failed.envelope, "utf8")) as { report: { success: boolean; numFailedTests: number }; hmac: string };
    expect(failDoc.report.success).toBe(false);
    expect(failDoc.report.numFailedTests).toBe(1);
    expect(failDoc.hmac).toBe(createHmac("sha256", failed.key).update(JSON.stringify(failDoc.report)).digest("hex"));
    expect(existsSync(join(repoRoot, probeName))).toBe(false);
    expect(existsSync(join(repoRoot, "tests", "unit", "gate", probeName))).toBe(false);
  } finally {
    chmodSync(source, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

it("signs an empty red-green role report delivered on inherited fd 3", () => {
  const root = mkdtempSync(join(tmpdir(), "r13-empty-"));
  try {
    const keyDir = join(root, "run-keys");
    mkdirSync(keyDir, { recursive: true });
    const key = randomBytes(32);
    writeFileSync(join(keyDir, "run.key"), key);
    const envelope = join(root, "envelope.json");
    const work = join(root, "work");
    mkdirSync(work, { recursive: true });
    const wrapper = join(DRIVER_DIR, "trusted-vitest.mjs");
    const role = join(DRIVER_DIR, "red-green-run.mjs");
    // No acceptance files: the role writes its empty report straight to fd 3.
    const ran = spawnSync(process.execPath, [
      wrapper, "--",
      process.execPath, role,
      "--root", work,
      "--report", "/dev/fd/3",
      "--modules", join(root, "modules"),
    ], {
      encoding: "utf8",
      env: { ...process.env, GATE_RUN_KEY_DIR: keyDir, GATE_ENVELOPE: envelope, GATE_REPORT_FD: "3" },
    });
    expect(ran.status, ran.stderr || ran.stdout).toBe(0);
    const doc = JSON.parse(readFileSync(envelope, "utf8")) as { report: { success: boolean; numTotalTests: number }; hmac: string };
    expect(doc.report.success).toBe(true);
    expect(doc.report.numTotalTests).toBe(0);
    expect(doc.hmac).toBe(createHmac("sha256", key).update(JSON.stringify(doc.report)).digest("hex"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("signs the child report with a key it removed from a directory it owns", () => {
  const root = mkdtempSync(join(tmpdir(), "r13-wrap-"));
  try {
    const keyDir = join(root, "run-keys");
    mkdirSync(keyDir, { recursive: true });
    const keyPath = join(keyDir, "run.key");
    const key = randomBytes(32);
    writeFileSync(keyPath, key);
    const envelope = join(root, "envelope.json");
    const wrapper = fileURLToPath(new URL("../../../gate/driver/trusted-vitest.mjs", import.meta.url));
    const child = [
      "const fs = require('node:fs');",
      "const probe = {",
      "  sawKeyDir: Object.prototype.hasOwnProperty.call(process.env, 'GATE_RUN_KEY_DIR'),",
      "  sawEnvelope: Object.prototype.hasOwnProperty.call(process.env, 'GATE_ENVELOPE'),",
      "  argvHit: process.argv.some((arg) => String(arg).includes('GATE_ENVELOPE')),",
      "};",
      "if (process.env.GATE_ENVELOPE) fs.writeFileSync(process.env.GATE_ENVELOPE, JSON.stringify({ success: true, numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, testResults: [] }));",
      "fs.writeSync(3, JSON.stringify({ success: false, numTotalTests: 1, numPassedTests: 0, numFailedTests: 1, numPendingTests: 0, numTodoTests: 0, testResults: [], probe }));",
    ].join("\n");
    const ran = spawnSync(process.execPath, [wrapper, "--", process.execPath, "-e", child], {
      encoding: "utf8",
      env: { ...process.env, GATE_RUN_KEY_DIR: keyDir, GATE_ENVELOPE: envelope },
    });
    expect(ran.status, ran.stderr || ran.stdout).toBe(0);
    // The key file is gone; the directory that held it survives.
    expect(existsSync(keyPath)).toBe(false);
    expect(lstatSync(keyDir).isDirectory()).toBe(true);
    const doc = JSON.parse(readFileSync(envelope, "utf8")) as { report: { probe: { sawKeyDir: boolean; sawEnvelope: boolean; argvHit: boolean }; success: boolean }; hmac: string };
    expect(doc.hmac).toBe(createHmac("sha256", key).update(JSON.stringify(doc.report)).digest("hex"));
    expect(doc.report.success).toBe(false);
    expect(doc.report.probe).toEqual({ sawKeyDir: false, sawEnvelope: false, argvHit: false });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("refuses a formal run whose locked runner Vitest tree is missing", () => {
  const origin = tmp("r13-lock-origin");
  seed(origin);
  const sha = commitAll(origin, "base");
  const candidate = tmp("r13-lock-candidate");
  git(origin, "clone", "--quiet", origin, candidate);
  const runner = runnerFrom(origin, false);
  const calls: string[][] = [];
  const ran = gate(candidate, sha, runner, (argv) => {
    calls.push([...argv]);
    if (argv.some((arg) => arg.includes("vitest.mjs"))) {
      const file = evidenceFile(argv);
      if (file) writeGateReport(argv, file, unitReport());
    }
    return baseExec(argv);
  });
  const text = `${ran.err}\n${receiptOf(candidate, sha)}`;
  expect(text).toContain("locked runner vitest missing");
  expect(text).toMatch(/test:unit fail/);
  expect(text).toMatch(/red-green fail/);
  // No silent fallback: nothing is mounted from the candidate install tree.
  for (const argv of calls) {
    expect(argv.some((arg) => arg === "/modules" || arg.endsWith(":/modules") || arg.endsWith(":/modules:ro")), text).toBe(false);
  }
}, 45_000);

it("rejects a result channel a candidate wrote into the report directory", () => {
  const origin = tmp("r13-tamper-origin");
  seed(origin);
  const sha = commitAll(origin, "base");
  const candidate = tmp("r13-tamper-candidate");
  git(origin, "clone", "--quiet", origin, candidate);
  const runner = runnerFrom(origin, true);
  const ran = gate(candidate, sha, runner, (argv) => {
    if (argv.some((arg) => arg.includes("vitest.mjs"))) {
      // The candidate writes a raw, unsigned document straight into the envelope.
      const file = evidenceFile(argv);
      if (file) writeFileSync(file, JSON.stringify({ success: true, numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, testResults: [] }));
      return { status: 0, stdout: "", stderr: "" };
    }
    return baseExec(argv);
  });
  const text = `${ran.err}\n${receiptOf(candidate, sha)}`;
  expect(text).toContain("report unverified");
  expect(text).toMatch(/test:unit fail/);
}, 45_000);
