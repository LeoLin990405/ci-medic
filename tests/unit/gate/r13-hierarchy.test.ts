// R13-05: a scenario case nested inside a `describe` is excluded from offline
// acceptance and kept out of N and R, and both the CLI and the scenario map
// read `MODE: external` from the active specs only.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { checkRedGreen } from "../../../gate/driver/red-green.mjs";
import { isScenarioCase, scenarioIsExternalAt } from "../../../gate/driver/scenario.mjs";
import { git } from "../../helpers/proc.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";
import { plantLiveDriver, plantRunnerVitest } from "./plant-driver.js";
import { evidenceFile, writeGateReport } from "./signed-report.js";

const tmp = useTmpDirs();
const EXTERNAL = "C1-EXT-NESTED";
const OTHER = "C1-EXT-TOP";

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function commitAll(repo: string, message: string): string {
  git(repo, "add", "-A");
  const dirty = git(repo, "status", "--porcelain");
  if (dirty) git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

function spec(name: string): string {
  return [`#### Scenario: ${name}`, "", "MODE: external", ""].join("\n");
}

function seed(repo: string): void {
  git(repo, "init", "--quiet", "-b", "main");
  plantLiveDriver(repo);
  put(repo, "gate/tools/package.json", `${JSON.stringify({ name: "gate-tools", private: true })}\n`);
  put(repo, "gate/tools/package-lock.json", `${JSON.stringify({
    name: "gate-tools",
    lockfileVersion: 3,
    packages: {
      "": { name: "gate-tools" },
      "node_modules/leftpad": { version: "1.0.0", resolved: "https://registry.npmjs.org/leftpad/-/leftpad-1.0.0.tgz", integrity: "sha512-abc" },
    },
  })}\n`);
  put(repo, "package.json", `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0" })}\n`);
  put(repo, "package-lock.json", `${JSON.stringify({ name: "fixture", lockfileVersion: 3, packages: { "": { name: "fixture" } } })}\n`);
  put(repo, "tsconfig.json", `${JSON.stringify({ compilerOptions: { strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true } })}\n`);
  put(repo, "docs/GLOSSARY.md", "# G\n\n## 2. Events\n\n## 3. Stops\n\n## 4. Checks\n\n## 4b. Detectors\n");
  put(repo, "contracts/enums.schema.json", `${JSON.stringify({ $defs: { stop_reason: { enum: [] }, check_id: { enum: [] }, guard_detector: { enum: [] } } })}\n`);
  put(repo, "contracts/events/keep.txt", "keep\n");
  put(repo, "gate/required-suites.json", `${JSON.stringify(["unit", "acceptance"])}\n`);
  put(repo, "tests/unit/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
  put(repo, "tests/acceptance/keep.test.ts", "import { expect, it } from \"vitest\";\nit(\"kept\", () => expect(1).toBe(1));\n");
}

function runnerFrom(origin: string): string {
  const runner = tmp("r13-hier-runner");
  git(origin, "clone", "--quiet", "--branch", "main", origin, runner);
  plantRunnerVitest(runner);
  commitAll(runner, "runner");
  return runner;
}

function baseExec(argv: string[]): { status: number; stdout: string; stderr: string } {
  if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
  if (argv[0] === "gitleaks") {
    const reportAt = argv.indexOf("--report-path");
    if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
    return { status: 0, stdout: "", stderr: "" };
  }
  if (argv[0] === "docker" && argv[1] === "image") return { status: 0, stdout: "sha256:local\n", stderr: "" };
  if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
  if (argv.some((arg) => arg.includes("license-checker"))) {
    return { status: 0, stdout: `${JSON.stringify({ "zod@4.6.7": { licenses: "MIT" } })}\n`, stderr: "" };
  }
  const sbom = argv.indexOf("--output-file");
  if (sbom >= 0 && argv[sbom + 1]) {
    writeFileSync(argv[sbom + 1] as string, `${JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [{ name: "zod" }] })}\n`);
  }
  return { status: 0, stdout: "", stderr: "" };
}

function suiteReport(argv: string[], clone: string, suite: string): void {
  const file = evidenceFile(argv);
  if (!file) return;
  const dir = join(clone, "tests", suite);
  const files = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".test.ts")) : [];
  writeGateReport(argv, file, {
    success: true,
    numTotalTests: files.length,
    numPassedTests: files.length,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: files.map((name) => ({
      name: `tests/${suite}/${name}`,
      assertionResults: [{ status: "passed", title: "ok", fullName: "ok", ancestorTitles: [], failureMessages: [] }],
    })),
  });
}



it("does not treat a literal separator inside one title as describe nesting", () => {
  expect(isScenarioCase("A > B", "Scenario: A > B", [])).toBe(true);
  expect(isScenarioCase("A", "Scenario: A > B", [])).toBe(false);
  expect(isScenarioCase("A", "outer", ["Scenario: A > B"])).toBe(false);
});

it("ignores an indented scenario heading for MODE external", () => {
  const origin = tmp("r13-hier-indent-origin");
  seed(origin);
  commitAll(origin, "base");
  put(origin, "docs/changes/c1-ext/specs/ext.md", ["  #### Scenario: INDENT", "", "MODE: external", ""].join("\n"));
  const sha = commitAll(origin, "indented");
  expect(scenarioIsExternalAt(origin, sha, "INDENT")).toBe(false);
});

it("reads MODE external from the active specs, never from an archived report", () => {
  const origin = tmp("r13-hier-spec-origin");
  seed(origin);
  const before = commitAll(origin, "base");
  put(origin, "docs/changes/c1-ext/specs/ext.md", spec(EXTERNAL));
  put(origin, "docs/changes/c1-ext/reports/archived.md", spec(OTHER));
  const sha = commitAll(origin, "specs");
  expect(scenarioIsExternalAt(origin, sha, EXTERNAL)).toBe(true);
  expect(scenarioIsExternalAt(origin, sha, OTHER)).toBe(false);
  // The revision before either mark existed is external for neither.
  expect(scenarioIsExternalAt(origin, before, EXTERNAL)).toBe(false);
  expect(scenarioIsExternalAt(origin, before, OTHER)).toBe(false);
});

it("excludes a scenario nested inside a describe from offline acceptance", () => {
  const origin = tmp("r13-hier-run-origin");
  seed(origin);
  put(origin, "docs/changes/c1-ext/specs/ext.md", [spec(EXTERNAL), spec(OTHER)].join("\n"));
  put(origin, "tests/acceptance/nested.test.ts", [
    "import { describe, expect, it } from \"vitest\";",
    `describe("Scenario: ${EXTERNAL}", () => {`,
    "  it(\"probe\", () => expect(1).toBe(2));",
    "});",
    `describe("outer", () => {`,
    `  it("Scenario: ${OTHER}", () => expect(1).toBe(2));`,
    "});",
    "it(\"kept\", () => expect(1).toBe(1));",
    "",
  ].join("\n"));
  const sha = commitAll(origin, "nested external scenarios");
  const candidate = tmp("r13-hier-run-candidate");
  git(origin, "clone", "--quiet", origin, candidate);
  const runner = runnerFrom(origin);
  const patterns: string[] = [];
  const ran = (() => {
    const err = { text: "" };
    const result = executeGate(candidate, sha, ["--runner", runner], {
      exec(argv: string[]) {
        const at = argv.indexOf("--testNamePattern");
        if (at >= 0 && argv.some((arg) => arg.startsWith("tests/acceptance"))) patterns.push(argv[at + 1] ?? "");
        const work = argv.find((arg) => arg.endsWith(":/work:ro"));
        const clone = work ? work.slice(0, -":/work:ro".length) : "";
        if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
          const file = evidenceFile(argv);
          if (file) writeGateReport(argv, file, {
            success: true, numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
            testResults: [{ name: "tests/acceptance/keep.test.ts", assertionResults: [{ status: "passed", title: "kept", fullName: "kept", ancestorTitles: [], failureMessages: [] }] }],
          });
          return { status: 0, stdout: "", stderr: "" };
        }
        if (argv.includes("vitest") || argv.some((arg) => arg.includes("vitest.mjs"))) {
          const suite = argv.find((arg) => /^tests\/(unit|contract|acceptance|scenario|chaos)$/.test(arg))?.split("/")[1];
          if (suite && clone) suiteReport(argv, clone, suite);
          return { status: 0, stdout: "", stderr: "" };
        }
        return baseExec(argv);
      },
      stdout: { write() { /* the receipt is the evidence */ } },
      stderr: { write(chunk: string) { err.text += chunk; } },
    }) as { code: number };
    return { ...result, err: err.text };
  })();
  expect(patterns.length, ran.err).toBeGreaterThanOrEqual(1);
  const pattern = patterns[0] ?? "";
  expect(pattern, pattern).not.toBe("");
  // The offline filter has to catch both the nested and the top-level form.
  expect(new RegExp(pattern).test(`Scenario: ${EXTERNAL} > probe`), pattern).toBe(false);
  expect(new RegExp(pattern).test(`outer > Scenario: ${OTHER}`), pattern).toBe(false);
  expect(new RegExp(pattern).test("kept"), pattern).toBe(true);
  expect(new RegExp(pattern).test(`Scenario: ${EXTERNAL}`), pattern).toBe(false);
  expect(new RegExp(pattern).test(`Scenario: ${OTHER}`), pattern).toBe(false);

  // The real Vitest, given that filter, executes none of the external cases.
  const work = tmp("r13-hier-vitest");
  mkdirSync(join(work, "tests", "acceptance"), { recursive: true });
  copyFileSync(join(candidate, "tests/acceptance/nested.test.ts"), join(work, "tests/acceptance/nested.test.ts"));
  copyFileSync(join(candidate, "tests/acceptance/keep.test.ts"), join(work, "tests/acceptance/keep.test.ts"));
  const report = join(work, "report.json");
  const vitest = join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");
  const ran2 = spawnSync(process.execPath, [vitest, "run", "tests/acceptance", "--reporter=json", `--outputFile=${report}`, "--testNamePattern", pattern], {
    cwd: work,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, CI: "1" },
  });
  const doc = JSON.parse(readFileSync(report, "utf8")) as { numTotalTests: number; numPassedTests: number; testResults: Array<{ assertionResults: Array<{ title: string; ancestorTitles: string[]; status: string }> }> };
  const rows = doc.testResults.flatMap((file) => file.assertionResults.map((row) => ({
    name: [...row.ancestorTitles, row.title].join(" > "),
    status: row.status,
  })));
  const executed = rows.filter((row) => row.status !== "skipped").map((row) => row.name);
  const skipped = rows.filter((row) => row.status === "skipped").map((row) => row.name);
  // Zero offline execution: both external forms were collected and skipped.
  expect(skipped).toContain(`Scenario: ${EXTERNAL} > probe`);
  expect(skipped).toContain(`outer > Scenario: ${OTHER}`);
  expect(executed.filter((name) => name.includes(`Scenario: ${EXTERNAL}`)), `${executed.join(" | ")} ${ran2.stderr ?? ""}`).toEqual([]);
  expect(executed.filter((name) => name.includes(`Scenario: ${OTHER}`))).toEqual([]);
  expect(executed).toEqual(["kept", "kept"]);
  expect(doc.numPassedTests).toBe(2);
}, 90_000);

it("keeps a nested external scenario out of N and R", () => {
  const origin = tmp("r13-hier-judge-origin");
  seed(origin);
  const baseSha = commitAll(origin, "base");
  put(origin, "docs/changes/c1-ext/specs/ext.md", spec(EXTERNAL));
  put(origin, "tests/acceptance/fresh.test.ts", "import { expect, it } from \"vitest\";\nit(\"fresh case\", () => expect(1).toBe(2));\n");
  const sha = commitAll(origin, "judge");
  const rows = (list: Array<{ key: string; status: string; title: string; chain: string[]; failure?: string }>) => ({
    exit: 0,
    collectionErrors: 0,
    passed: list.filter((row) => row.status === "passed").length,
    failed: list.filter((row) => row.status === "failed").length,
    skipped: 0,
    todo: 0,
    collected: list.length,
    cases: list,
  });
  const head = rows([
    { key: "ext", status: "passed", title: "probe", chain: [`Scenario: ${EXTERNAL}`] },
    { key: "fresh", status: "passed", title: "fresh case", chain: [] },
  ]);
  const base = rows([{ key: "keep", status: "passed", title: "kept", chain: [] }]);
  const red = {
    ...rows([
      { key: "keep", status: "passed", title: "kept", chain: [] },
      { key: "fresh", status: "failed", title: "fresh case", chain: [], failure: "expected 1 to be 2" },
    ]),
    exit: 1,
  };
  const judged = checkRedGreen(origin, sha, {
    base: baseSha,
    r: baseSha,
    collect(_ref: string, role: string) {
      if (role === "S") return head;
      if (role === "base") return base;
      return red;
    },
  });
  expect(judged.ok, (judged.lines ?? []).join("\n")).toBe(true);
  expect(judged.lines).toContain("N 1");
  expect(judged.lines.some((line) => line.startsWith("red-case ext"))).toBe(false);
  expect(judged.lines.some((line) => line.includes("green on baseline"))).toBe(false);
});
