// R5-02: formal red-green must not pass without role reports, and the runner
// must honor Vitest 5.1.2's process.exitCode rather than a returned exitCode.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { plantLiveDriver, plantRunnerVitest } from "./plant-driver.js";
import { evidenceFile, writeGateReport } from "./signed-report.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { git, node } from "../../helpers/proc.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const trash: string[] = [];
afterEach(() => {
  for (const root of trash.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface CaseRow {
  key: string;
  status: string;
  failure?: string;
  title?: string;
}
interface Collected {
  exit: number;
  collectionErrors: number;
  passed: number;
  failed: number;
  skipped: number;
  todo: number;
  collected: number;
  cases: CaseRow[];
}

function collected(cases: CaseRow[], exit = 0, extra: Partial<Collected> = {}): Collected {
  const passed = cases.filter((row) => row.status === "passed").length;
  const failed = cases.filter((row) => row.status === "failed").length;
  return {
    exit,
    collectionErrors: 0,
    passed,
    failed,
    skipped: 0,
    todo: 0,
    collected: cases.length,
    cases,
    ...extra,
  };
}

it("rejects an ordinary baseline test that fails on S and a base summary that does not add up", async () => {
  const checkRedGreen = await importOrFail<
    (repo: string, sha: string, deps?: {
      base?: string | null;
      r?: string;
      collect?: (ref: string, role?: string) => Collected | null;
    }) => { ok: boolean; lines: string[] }
  >("gate/driver/red-green.mjs", "checkRedGreen");
  const repo = tmp("r5-rg-ordinary");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "README.md"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "README.md"), "y\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "head");
  const head = git(repo, "rev-parse", "HEAD");
  const red = "c".repeat(40);
  const ordinary = checkRedGreen(repo, head, {
    base,
    r: red,
    collect(ref) {
      if (ref === head) {
        return collected([
          { key: "old", status: "failed", failure: "expected 1 to be 2" },
          { key: "new", status: "passed" },
        ]);
      }
      if (ref === base) return collected([{ key: "old", status: "passed" }]);
      return collected([
        { key: "old", status: "passed" },
        { key: "new", status: "failed", failure: "expected 1 to be 2" },
      ], 1);
    },
  });
  expect(ordinary.ok, ordinary.lines.join("\n")).toBe(false);
  expect(ordinary.lines.join("\n")).not.toContain("head: all passed");

  const mismatch = checkRedGreen(repo, head, {
    base,
    r: red,
    collect(ref) {
      if (ref === head) return collected([{ key: "old", status: "passed" }, { key: "new", status: "passed" }]);
      if (ref === base) return collected([{ key: "old", status: "passed" }], 0, { collected: 9 });
      return collected([{ key: "old", status: "passed" }, { key: "new", status: "failed", failure: "expected 1 to be 2" }], 1);
    },
  });
  expect(mismatch.ok, mismatch.lines.join("\n")).toBe(false);
});

it("accepts a test-body missing module on R and records R, N, and status counts", async () => {
  const checkRedGreen = await importOrFail<
    (repo: string, sha: string, deps?: {
      base?: string | null;
      r?: string;
      collect?: (ref: string, role?: string) => Collected | null;
    }) => { ok: boolean; lines: string[] }
  >("gate/driver/red-green.mjs", "checkRedGreen");
  const repo = tmp("r5-rg-module");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "README.md"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "README.md"), "y\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "head");
  const head = git(repo, "rev-parse", "HEAD");
  const red = "d".repeat(40);
  const body = checkRedGreen(repo, head, {
    base,
    r: red,
    collect(ref) {
      if (ref === head) return collected([{ key: "old", status: "passed" }, { key: "new", status: "passed" }]);
      if (ref === base) return collected([{ key: "old", status: "passed" }]);
      return collected([
        { key: "old", status: "passed" },
        { key: "new", status: "failed", failure: "Cannot find module './missing.js'" },
      ], 1);
    },
  });
  const text = body.lines.join("\n");
  expect(body.ok, text).toBe(true);
  expect(text).toContain(`R ${red}`);
  expect(text).toContain("N 1");
  expect(text).toContain("missing_module");
  expect(text).toContain("passed=");

  const fileLevel = checkRedGreen(repo, head, {
    base,
    r: red,
    collect(ref) {
      if (ref === head) return collected([{ key: "old", status: "passed" }, { key: "new", status: "passed" }]);
      if (ref === base) return collected([{ key: "old", status: "passed" }]);
      return collected([
        { key: "old", status: "passed" },
        { key: "new", status: "failed", failure: "Cannot find module './missing.js'" },
      ], 1, { collectionErrors: 1 });
    },
  });
  expect(fileLevel.ok, fileLevel.lines.join("\n")).toBe(false);
  expect(fileLevel.lines.join("\n")).toContain("collection");

  const timed = checkRedGreen(repo, head, {
    base,
    r: red,
    collect(ref) {
      if (ref === head) return collected([{ key: "old", status: "passed" }, { key: "new", status: "passed" }]);
      if (ref === base) return collected([{ key: "old", status: "passed" }]);
      return collected([
        { key: "old", status: "passed" },
        { key: "new", status: "failed", failure: "Test timed out in 5000ms" },
      ], 1);
    },
  });
  expect(timed.ok, timed.lines.join("\n")).toBe(false);
  expect(timed.lines.join("\n")).not.toContain("head: all passed");
});

function scratch(): string {
  const root = join(tmpdir(), `c1-r5-rg-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(root);
  trash.push(root);
  return root;
}

function gitRepo(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=c1-tester", "-c", "user.email=c1-tester@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || "git failed").trim());
  return (result.stdout ?? "").trim();
}

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function productFiles(repo: string): void {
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
}

function trustedRunner(from?: string): string {
  const runner = join(scratch(), "runner");
  if (from) {
    gitRepo(dirname(from), ["clone", "--quiet", from, runner]);
    gitRepo(runner, ["checkout", "--quiet", "main"]);
  } else {
    mkdirSync(runner);
    gitRepo(runner, ["init", "--quiet", "-b", "main"]);
  }
  plantLiveDriver(runner);
  put(runner, "gate/tools/package.json", `${JSON.stringify({ name: "gate-tools", private: true })}\n`);
  put(runner, "gate/tools/package-lock.json", `${JSON.stringify({
    name: "gate-tools",
    lockfileVersion: 3,
    packages: {
      "": { name: "gate-tools" },
      "node_modules/leftpad": { version: "1.0.0", resolved: "https://registry.npmjs.org/leftpad/-/leftpad-1.0.0.tgz", integrity: "sha512-abc" },
    },
  })}\n`);
  plantRunnerVitest(runner);
  gitRepo(runner, ["add", "-A"]);
  gitRepo(runner, ["commit", "--quiet", "-m", "tools"]);
  return runner;
}

interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: { message: string; code?: string };
  signal?: string;
  timedOut?: boolean;
}

function runGate(repo: string, sha: string, args: string[], exec: (argv: string[]) => ExecResult) {
  const out = { text: "" };
  const err = { text: "" };
  const argv = [...args];
  const testMode = argv.includes("--test-mode");
  if (testMode) argv.splice(argv.indexOf("--test-mode"), 1);
  const result = executeGate(repo, sha, argv, {
    exec,
    stdout: { write(chunk: string) { out.text += chunk; } },
    stderr: { write(chunk: string) { err.text += chunk; } },
    testMode,
  }) as { code: number };
  return { ...result, out: out.text, err: err.text };
}

function receiptOf(repo: string, sha: string): string {
  const dir = join(repo, "reports/gate", sha);
  const name = existsSync(dir) ? readdirSync(dir).find((file) => file.endsWith(".txt")) : undefined;
  return name ? readFileSync(join(dir, name), "utf8") : "";
}

function baseExec(argv: string[]): ExecResult {
  if (argv[0] === "gitleaks") {
    const reportAt = argv.indexOf("--report-path");
    if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
    return { status: 0, stdout: "8.30.1\n", stderr: "" };
  }
  if (argv[0] === "docker" && argv[1] === "image") return { status: 0, stdout: "sha256:local\n", stderr: "" };
  if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
  return { status: 0, stdout: "", stderr: "" };
}

it("mounts the self-check module path that the runner is given", () => {
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  gitRepo(repo, ["init", "--quiet", "-b", "main"]);
  productFiles(repo);
  gitRepo(repo, ["add", "-A"]);
  gitRepo(repo, ["commit", "--quiet", "-m", "fixture"]);
  const sha = gitRepo(repo, ["rev-parse", "HEAD"]);
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  const calls: string[][] = [];
  runGate(repo, sha, ["--self-check", "--runner", runner], (argv) => {
    calls.push([...argv]);
    return baseExec(argv);
  });
  const launched = calls.filter((argv) => argv.some((arg) => arg.includes("red-green-run.mjs")));
  const redGreen = launched.find((argv) => argv.some((arg) => arg.includes(":/modules")));
  expect(redGreen, "self-check did not launch red-green").toBeTruthy();
  expect(redGreen?.some((arg) => arg.includes(":/modules"))).toBe(true);
}, 40_000);

function vitestReport(cases: Array<{ file: string; title: string; status: string; failure?: string }>, failed: number): string {
  return JSON.stringify({
    numTotalTests: cases.length,
    numPassedTests: cases.length - failed,
    numFailedTests: failed,
    numPendingTests: 0,
    numTodoTests: 0,
    success: failed === 0,
    testResults: cases.map((row) => ({
      name: row.file,
      status: row.status,
      assertionResults: [{
        ancestorTitles: [],
        title: row.title,
        fullName: row.title,
        status: row.status,
        failureMessages: row.failure ? [row.failure] : [],
      }],
    })),
  });
}

function hostReport(argv: string[]): { dir: string; file: string } | null {
  const located = evidenceFile(argv);
  if (located) return { dir: dirname(located), file: located };
  const flag = argv.indexOf("--report");
  const mount = argv.find((arg) =>
    (arg.includes(":/report") || arg.includes(":/opt/gate-envelope")) && !arg.endsWith(":ro"));
  if (flag < 0 || !mount) return null;
  const container = argv[flag + 1] ?? "";
  const marker = mount.includes(":/opt/gate-envelope") ? ":/opt/gate-envelope" : ":/report";
  const splitAt = mount.indexOf(marker);
  if (splitAt < 0) return null;
  const dir = mount.slice(0, splitAt);
  const rel = container.replace(/^\/(?:report|opt\/gate-envelope)\/?/, "");
  return { dir, file: join(dir, rel) };
}

it("does not pass a formal red-green step when role reports are missing", () => {
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  gitRepo(repo, ["init", "--quiet", "-b", "main"]);
  productFiles(repo);
  gitRepo(repo, ["add", "-A"]);
  gitRepo(repo, ["commit", "--quiet", "-m", "base"]);
  const sha = gitRepo(repo, ["rev-parse", "HEAD"]);
  const runner = trustedRunner(repo);
  let removals = 0;
  runGate(repo, sha, ["--runner", runner], (argv) => {
    if (argv[0] === "docker" && argv[1] === "rm" && argv.some((arg) => arg.includes("-rg-"))) removals += 1;
    return baseExec(argv);
  });
  const receipt = receiptOf(repo, sha);
  expect(receipt, "receipt missing").not.toBe("");
  expect(receipt).not.toContain("red-green pass");
  expect(removals).toBeGreaterThanOrEqual(3);
}, 40_000);

it("keeps GATE PASS when a removed red container and a gone network are deleted again", () => {
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  gitRepo(repo, ["init", "--quiet", "-b", "main"]);
  productFiles(repo);
  put(repo, "contracts/events/keep.txt", "keep\n");
  gitRepo(repo, ["add", "-A"]);
  gitRepo(repo, ["commit", "--quiet", "-m", "base"]);
  gitRepo(repo, ["checkout", "--quiet", "-b", "side"]);
  put(repo, "tests/acceptance/c1/r6-marker.test.ts", "import { expect, it } from \"vitest\";\nit(\"marker\", () => expect(1).toBe(2));\n");
  gitRepo(repo, ["add", "-A"]);
  gitRepo(repo, ["commit", "--quiet", "-m", "marker"]);
  const sha = gitRepo(repo, ["rev-parse", "HEAD"]);
  const runner = trustedRunner(repo);
  const removed = new Set<string>();
  runGate(repo, sha, ["--runner", runner], (argv) => {
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      const name = argv[3] ?? "";
      const located = hostReport(argv);
      if (located) {
        const marker = { file: "tests/acceptance/c1/r6-marker.test.ts", title: "marker", status: "passed" };
        let body = vitestReport([], 0);
        if (name.includes("-rg-s")) body = vitestReport([marker], 0);
        if (name.includes("-rg-r")) body = vitestReport([{ ...marker, status: "failed", failure: "expected 1 to be 2" }], 1);
        writeGateReport(argv, located.file, body);
      }
      if (name.includes("-rg-r")) return { status: 1, stdout: "", stderr: "red failed" };
    }
    if (argv.includes("vitest") || argv.some((arg) => arg.includes("vitest.mjs"))) {
      const file = evidenceFile(argv);
      const suite = argv.find((arg) => /^tests\/(unit|contract|acceptance|scenario|chaos)$/.test(arg))?.split("/")[1];
      const mount = argv.find((arg, index) => argv[index - 1] === "-v" && (arg.endsWith(":/work") || arg.endsWith(":/work:ro")));
      const clone = mount ? mount.slice(0, mount.lastIndexOf(":/work")) : "";
      if (file && suite && clone) {
        const dir = join(clone, "tests", suite);
        const files = existsSync(dir) ? readdirSync(dir).flatMap((name) => name.endsWith(".test.ts") ? [`tests/${suite}/${name}`] : []) : [];
        const nested = suite === "acceptance" && existsSync(join(clone, "tests/acceptance/c1"))
          ? readdirSync(join(clone, "tests/acceptance/c1")).filter((name) => name.endsWith(".test.ts")).map((name) => `tests/acceptance/c1/${name}`)
          : [];
        const listed = [...files, ...nested];
        writeGateReport(argv, file, {
          success: true,
          numTotalTests: listed.length,
          numPassedTests: listed.length,
          numFailedTests: 0,
          numPendingTests: 0,
          numTodoTests: 0,
          testResults: listed.map((rel) => ({
            name: join(clone, rel),
            status: "passed",
            assertionResults: [{ status: "passed", title: "ok", fullName: "ok", failureMessages: [] }],
          })),
        });
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    const sbom = argv.indexOf("--output-file");
    if (sbom >= 0 && argv[sbom + 1]) {
      writeFileSync(argv[sbom + 1] ?? "", `${JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [{ name: "zod" }] })}\n`);
    }
    if (argv.some((arg) => arg.includes("license-checker"))) {
      return { status: 0, stdout: `${JSON.stringify({ "zod@4.6.7": { licenses: "MIT" } })}\n`, stderr: "" };
    }
    if (argv[0] === "docker" && (argv[1] === "rm" || (argv[1] === "network" && argv[2] === "rm"))) {
      const name = argv.at(-1) ?? "";
      if (argv[1] === "network" || removed.has(name)) {
        return { status: 1, stdout: "", stderr: `Error: No such container: ${name}` };
      }
      removed.add(name);
      return { status: 0, stdout: name, stderr: "" };
    }
    return baseExec(argv);
  });
  const receipt = receiptOf(repo, sha);
  expect(receipt, receipt.slice(-2500)).toContain(`GATE PASS ${sha} complete`);
  expect(receipt).not.toContain("cleanup failed");
}, 40_000);

it("keeps base and R distinct when they share a commit and overlays S tests", () => {
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  gitRepo(repo, ["init", "--quiet", "-b", "main"]);
  productFiles(repo);
  gitRepo(repo, ["add", "-A"]);
  gitRepo(repo, ["commit", "--quiet", "-m", "base"]);
  const base = gitRepo(repo, ["rev-parse", "HEAD"]);
  gitRepo(repo, ["checkout", "--quiet", "-b", "side"]);
  put(repo, "tests/acceptance/c1/r5-marker.test.ts", "import { expect, it } from \"vitest\";\nit(\"marker\", () => expect(1).toBe(2));\n");
  put(repo, "tests/helpers/r5-helper.ts", "export const marker = true;\n");
  gitRepo(repo, ["add", "-A"]);
  gitRepo(repo, ["commit", "--quiet", "-m", "marker"]);
  const sha = gitRepo(repo, ["rev-parse", "HEAD"]);
  const runner = trustedRunner(repo);
  const reportDirs = new Set<string>();
  let overlay = false;
  let modules = true;
  let sawBase = false;
  let sawRed = false;
  runGate(repo, sha, ["--runner", runner], (argv) => {
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      const name = argv[3] ?? "";
      const located = hostReport(argv);
      if (located) reportDirs.add(located.dir);
      const work = argv.find((arg) => arg.endsWith(":/work:ro"));
      const workHost = work ? work.slice(0, -":/work:ro".length) : "";
      if (name.includes("-rg-r")) {
        sawRed = true;
        overlay = existsSync(join(workHost, "tests/acceptance/c1/r5-marker.test.ts"))
          && existsSync(join(workHost, "tests/helpers/r5-helper.ts"));
        modules = argv.some((arg) => arg.includes("node_modules") && arg.includes(":ro"));
      }
      if (name.includes("-rg-b")) {
        sawBase = true;
        modules = modules && argv.some((arg) => arg.includes("node_modules") && arg.includes(":ro"));
      }
      if (located) {
        const marker = { file: "tests/acceptance/c1/r5-marker.test.ts", title: "marker", status: "passed" };
        let body = vitestReport([], 0);
        if (name.includes("-rg-s")) body = vitestReport([marker], 0);
        if (name.includes("-rg-r")) body = vitestReport([{ ...marker, status: "failed", failure: "expected 1 to be 2" }], 1);
        writeGateReport(argv, located.file, body);
      }
      if (name.includes("-rg-r")) return { status: 1, stdout: "", stderr: "red failed" };
    }
    return baseExec(argv);
  });
  const receipt = receiptOf(repo, sha);
  const problems = [
    reportDirs.size === 3 ? "" : `report-dirs:${reportDirs.size}`,
    overlay ? "" : "overlay",
    sawBase && sawRed && modules ? "" : "modules",
    receipt.includes("N 1") ? "" : "N",
    receipt.includes(`R ${base}`) ? "" : "R",
  ].filter(Boolean);
  expect(problems, receipt.slice(-2500)).toEqual([]);
}, 40_000);

it("rejects a formal role report that is a symlink", () => {
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  gitRepo(repo, ["init", "--quiet", "-b", "main"]);
  put(repo, "README.md", "base\n");
  gitRepo(repo, ["add", "-A"]);
  gitRepo(repo, ["commit", "--quiet", "-m", "empty"]);
  gitRepo(repo, ["checkout", "--quiet", "-b", "side"]);
  productFiles(repo);
  gitRepo(repo, ["add", "-A"]);
  gitRepo(repo, ["commit", "--quiet", "-m", "product"]);
  put(repo, "tests/acceptance/c1/r5-marker.test.ts", "import { expect, it } from \"vitest\";\nit(\"marker\", () => expect(1).toBe(2));\n");
  gitRepo(repo, ["add", "-A"]);
  gitRepo(repo, ["commit", "--quiet", "-m", "marker"]);
  const sha = gitRepo(repo, ["rev-parse", "HEAD"]);
  const runner = trustedRunner(repo);
  const stash = join(scratch(), "real-reports");
  mkdirSync(stash);
  let launched = 0;
  runGate(repo, sha, ["--runner", runner], (argv) => {
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      launched += 1;
      const name = argv[3] ?? "";
      const located = hostReport(argv);
      if (located) {
        const old = { file: "tests/unit/ok.test.ts", title: "ok", status: "passed" };
        const marker = { file: "tests/acceptance/c1/r5-marker.test.ts", title: "marker", status: "passed" };
        let body = vitestReport([], 0);
        if (name.includes("-rg-s")) body = vitestReport([marker], 0);
        if (name.includes("-rg-r")) body = vitestReport([{ ...marker, status: "failed", failure: "expected 1 to be 2" }], 1);
        if (name.includes("-rg-b")) body = vitestReport([old], 0);
        const real = join(stash, `${name}.json`);
        writeFileSync(real, body);
        symlinkSync(real, located.file);
      }
    }
    return baseExec(argv);
  });
  const receipt = receiptOf(repo, sha);
  expect(receipt, "the run produced no receipt to judge").not.toBe("");
  expect(launched, "no red-green role actually started").toBeGreaterThan(0);
  expect(receipt).not.toContain("red-green pass");
  expect(receipt).toContain("red-green report missing");
}, 30_000);

function markerRepo(): { repo: string; sha: string; marker: string } {
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  gitRepo(repo, ["init", "--quiet", "-b", "main"]);
  productFiles(repo);
  put(repo, "contracts/events/keep.txt", "keep\n");
  gitRepo(repo, ["add", "-A"]);
  gitRepo(repo, ["commit", "--quiet", "-m", "base"]);
  gitRepo(repo, ["checkout", "--quiet", "-b", "side"]);
  const marker = "tests/acceptance/c1/r6-only.test.ts";
  put(repo, marker, "import { expect, it } from \"vitest\";\nit(\"marker\", () => expect(1).toBe(2));\n");
  gitRepo(repo, ["add", "-A"]);
  gitRepo(repo, ["commit", "--quiet", "-m", "marker"]);
  return { repo, sha: gitRepo(repo, ["rev-parse", "HEAD"]), marker };
}

function roleReports(argv: string[], body: string): void {
  const located = hostReport(argv);
  if (located) writeGateReport(argv, located.file, body);
}

it("stages role S from the commit and does not overlay a mutated clone", () => {
  const { repo, sha, marker } = markerRepo();
  const runner = trustedRunner(repo);
  const sneak = "tests/acceptance/c1/sneak.test.ts";
  let staged = "";
  let modules = false;
  let redSneak = true;
  let redMarker = false;
  runGate(repo, sha, ["--runner", runner], (argv) => {
    if (argv.includes("npm") && argv.includes("ci")) {
      const mounted = argv.find((arg, index) => argv[index - 1] === "-v" && arg.endsWith(":/work"));
      const clone = mounted ? mounted.slice(0, mounted.lastIndexOf(":/work")) : "";
      if (clone) put(clone, sneak, "import { it } from \"vitest\";\nit(\"sneak\", () => {});\n");
    }
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      const name = argv[3] ?? "";
      const work = argv.find((arg) => arg.endsWith(":/work:ro"));
      const host = work ? work.slice(0, work.lastIndexOf(":/work")) : "";
      if (name.includes("-rg-s")) {
        staged = host;
        modules = argv.some((arg) => arg.endsWith(":/opt/gate-runner-modules:ro"));
      }
      if (name.includes("-rg-r") && host) {
        redSneak = existsSync(join(host, sneak));
        redMarker = existsSync(join(host, marker));
      }
      const located = hostReport(argv);
      if (located) {
        const row = { file: marker, title: "marker", status: "passed" };
        let body = vitestReport([], 0);
        if (name.includes("-rg-s")) body = vitestReport([row], 0);
        if (name.includes("-rg-r")) body = vitestReport([{ ...row, status: "failed", failure: "expected 1 to be 2" }], 1);
        writeGateReport(argv, located.file, body);
      }
    }
    return baseExec(argv);
  });
  expect(staged.includes("/rg-s")).toBe(true);
  expect(modules).toBe(true);
  expect(redMarker).toBe(true);
  expect(redSneak).toBe(false);
}, 40_000);

it("passes only acceptance paths into each red-green role", () => {
  const { repo, sha, marker } = markerRepo();
  const runner = trustedRunner(repo);
  const commands: string[][] = [];
  runGate(repo, sha, ["--runner", runner], (argv) => {
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      commands.push(argv);
      const name = argv[3] ?? "";
      const row = { file: marker, title: "marker", status: "passed" };
      let body = vitestReport([], 0);
      if (name.includes("-rg-s")) body = vitestReport([row], 0);
      if (name.includes("-rg-r")) body = vitestReport([{ ...row, status: "failed", failure: "expected 1 to be 2" }], 1);
      roleReports(argv, body);
    }
    return baseExec(argv);
  });
  expect(commands.length).toBeGreaterThanOrEqual(3);
  const head = commands.find((argv) => (argv[3] ?? "").includes("-rg-s"));
  const redRole = commands.find((argv) => (argv[3] ?? "").includes("-rg-r"));
  expect(head).toContain(marker);
  expect(redRole).toContain(marker);
  for (const argv of commands) {
    expect(argv.some((arg) => arg.includes("tests/unit/") || arg.includes("tests/contract/"))).toBe(false);
  }
});

it("rejects a red-green report that lists unit files instead of the acceptance set", () => {
  const { repo, sha } = markerRepo();
  const runner = trustedRunner(repo);
  let launched = 0;
  runGate(repo, sha, ["--runner", runner], (argv) => {
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      launched += 1;
      const name = argv[3] ?? "";
      const sneak = { file: "tests/unit/sneak.test.ts", title: "sneak", status: "passed" };
      let body = vitestReport([], 0);
      if (name.includes("-rg-s")) body = vitestReport([sneak], 0);
      if (name.includes("-rg-r")) body = vitestReport([{ ...sneak, status: "failed", failure: "expected 1 to be 2" }], 1);
      roleReports(argv, body);
    }
    return baseExec(argv);
  });
  const receipt = receiptOf(repo, sha);
  expect(receipt, "the run produced no receipt to judge").not.toBe("");
  expect(launched, "no red-green role actually started").toBeGreaterThanOrEqual(3);
  expect(receipt, receipt.slice(-2000)).not.toContain("red-green pass");
  expect(receipt, receipt.slice(-2000)).toContain("collected set differs from driver listing");
});

it("rejects a role whose summary counts do not match its assertion rows", () => {
  const { repo, sha, marker } = markerRepo();
  const runner = trustedRunner(repo);
  let launched = 0;
  runGate(repo, sha, ["--runner", runner], (argv) => {
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      launched += 1;
      const name = argv[3] ?? "";
      const row = { file: marker, title: "marker", status: "passed" };
      let body = vitestReport([], 0);
      if (name.includes("-rg-s")) {
        body = JSON.stringify({
          numTotalTests: 2,
          numPassedTests: 2,
          numFailedTests: 0,
          numPendingTests: 0,
          numTodoTests: 0,
          success: true,
          testResults: [{
            name: marker,
            status: "passed",
            assertionResults: [{ ancestorTitles: [], title: "marker", fullName: "marker", status: "passed", failureMessages: [] }],
          }],
        });
      }
      if (name.includes("-rg-r")) body = vitestReport([{ ...row, status: "failed", failure: "expected 1 to be 2" }], 1);
      roleReports(argv, body);
    }
    return baseExec(argv);
  });
  const receipt = receiptOf(repo, sha);
  expect(receipt, "the run produced no receipt to judge").not.toBe("");
  expect(launched, "no red-green role actually started").toBeGreaterThanOrEqual(3);
  expect(receipt, receipt.slice(-2000)).not.toContain("red-green pass");
  expect(receipt, receipt.slice(-2000)).toContain("count mismatch");
});

it("rejects a base role that times out with a completed report", () => {
  const { repo, sha, marker } = markerRepo();
  const runner = trustedRunner(repo);
  let launched = 0;
  runGate(repo, sha, ["--runner", runner], (argv) => {
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      launched += 1;
      const name = argv[3] ?? "";
      const row = { file: marker, title: "marker", status: "passed" };
      let body = vitestReport([], 0);
      if (name.includes("-rg-s")) body = vitestReport([row], 0);
      if (name.includes("-rg-r")) body = vitestReport([{ ...row, status: "failed", failure: "expected 1 to be 2" }], 1);
      roleReports(argv, body);
      if (name.includes("-rg-b")) return { status: null, stdout: "", stderr: "", timedOut: true, signal: "SIGKILL" };
    }
    return baseExec(argv);
  });
  const receipt = receiptOf(repo, sha);
  expect(receipt, "the run produced no receipt to judge").not.toBe("");
  expect(launched, "no red-green role actually started").toBeGreaterThanOrEqual(3);
  expect(receipt, receipt.slice(-2000)).not.toContain("red-green pass");
  expect(receipt, receipt.slice(-2000)).toContain("red-green role terminated");
});

it("judges a self-check with the three acceptance roles when a base commit exists", () => {
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  gitRepo(repo, ["init", "--quiet", "-b", "main"]);
  productFiles(repo);
  put(repo, "tests/acceptance/c1/boot.test.ts", "import { expect, it } from \"vitest\";\nit(\"boot\", () => expect(1).toBe(1));\n");
  gitRepo(repo, ["add", "-A"]);
  gitRepo(repo, ["commit", "--quiet", "-m", "base"]);
  const sha = gitRepo(repo, ["rev-parse", "HEAD"]);
  const names: string[] = [];
  runGate(repo, sha, ["--test-mode", "--self-check", "--test-expose-host-path"], (argv) => {
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      names.push(argv[3] ?? "");
      roleReports(argv, vitestReport([{ file: "tests/unit/only.test.ts", title: "only", status: "passed" }], 0));
    }
    return baseExec(argv);
  });
  const receipt = receiptOf(repo, sha);
  expect(names.some((name) => name.includes("-rg-s"))).toBe(true);
  expect(names.some((name) => name.includes("-rg-b"))).toBe(true);
  expect(names.some((name) => name.includes("-rg-r"))).toBe(true);
  expect(receipt).toContain("bootstrap: unaudited");
  expect(receipt.trim().split("\n").at(-1)).toMatch(/self-check$/);
  expect(receipt).not.toContain("red-green pass");
});

function fakeVitest(root: string, source: string): void {
  const threads = join(root, "vitest/dist/workers");
  const nodeDir = join(root, "vitest/dist");
  mkdirSync(threads, { recursive: true });
  writeFileSync(join(threads, "threads.js"), "export {}\n");
  writeFileSync(join(nodeDir, "node.js"), source);
}

it("reads process.exitCode from Vitest 5.1.2 ahead of a returned exitCode", () => {
  const passRoot = tmp("r5-exit-pass");
  const modules = join(passRoot, "modules");
  fakeVitest(modules, [
    "export async function startVitest() {",
    "  process.exitCode = 0;",
    "  return { exitCode: 1 };",
    "}",
    "",
  ].join("\n"));
  const passed = node(repoPath("gate/driver/red-green-run.mjs"), [
    "--root", passRoot, "--report", join(passRoot, "report.json"), "--modules", modules, "ok.test.ts",
  ], { cwd: passRoot });
  expect(passed.code, passed.stderr).toBe(0);

  const failRoot = tmp("r5-exit-fail");
  const failModules = join(failRoot, "modules");
  fakeVitest(failModules, [
    "export async function startVitest() {",
    "  process.exitCode = 1;",
    "  return { exitCode: 0 };",
    "}",
    "",
  ].join("\n"));
  const failed = node(repoPath("gate/driver/red-green-run.mjs"), [
    "--root", failRoot, "--report", join(failRoot, "report.json"), "--modules", failModules, "bad.test.ts",
  ], { cwd: failRoot });
  expect(failed.code, failed.stderr).not.toBe(0);
});

it("returns the real Vitest 5.1.2 status for a passing and a failing file", () => {
  const root = tmp("r5-vitest-real");
  symlinkSync(repoPath("node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "ok.test.ts"), "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
  writeFileSync(join(root, "bad.test.ts"), "import { expect, it } from \"vitest\";\nit(\"bad\", () => expect(1).toBe(2));\n");
  const modules = repoPath("node_modules");
  const runner = repoPath("gate/driver/red-green-run.mjs");
  const ok = node(runner, ["--root", root, "--report", join(root, "ok.json"), "--modules", modules, "ok.test.ts"], { cwd: root });
  expect(ok.code, ok.stderr).toBe(0);
  const bad = node(runner, ["--root", root, "--report", join(root, "bad.json"), "--modules", modules, "bad.test.ts"], { cwd: root });
  expect(bad.code, bad.stderr).not.toBe(0);
});

it("does not discover the default suite when no acceptance file is named", () => {
  const root = tmp("r6-empty-files");
  const modules = join(root, "modules");
  fakeVitest(modules, [
    "export async function startVitest() {",
    "  process.exitCode = 1;",
    "  return { exitCode: 1 };",
    "}",
    "",
  ].join("\n"));
  const report = join(root, "report.json");
  const ran = node(repoPath("gate/driver/red-green-run.mjs"), [
    "--root", root, "--report", report, "--modules", modules,
  ], { cwd: root });
  expect(ran.code, ran.stderr).toBe(0);
  const parsed = JSON.parse(readFileSync(report, "utf8")) as { numTotalTests: number; testResults: unknown[] };
  expect(parsed.numTotalTests).toBe(0);
  expect(parsed.testResults).toEqual([]);
});
