// R11-05: one red-green judgment. R must exit non-zero, N=0 is not a pass,
// and a bootstrap receipt names red-base when R is not the receipt base.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { importOrFail } from "../../helpers/importOrFail.js";
import { git } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { evidenceFile, writeGateReport } from "./signed-report.js";

const tmp = useTmpDirs();
const OLD = "tests/acceptance/old.test.ts";
const FRESH = "tests/acceptance/fresh.test.ts";

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function commitAll(repo: string, message: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

function judgeRepo(): { repo: string; base: string; head: string } {
  const repo = tmp("r11-judge");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "README.md"), "x\n");
  const base = commitAll(repo, "base");
  writeFileSync(join(repo, "README.md"), "y\n");
  return { repo, base, head: commitAll(repo, "head") };
}

function pair(file: string, title: string, status: string, failure = "") {
  return {
    name: file,
    status: status === "failed" ? "failed" : "passed",
    assertionResults: [{
      ancestorTitles: [] as string[],
      title,
      fullName: title,
      status,
      failureMessages: failure ? [failure] : [],
    }],
  };
}

function report(rows: ReturnType<typeof pair>[]) {
  const failed = rows.filter((row) => row.assertionResults[0]?.status === "failed").length;
  return {
    numTotalTests: rows.length,
    numPassedTests: rows.length - failed,
    numFailedTests: failed,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: rows,
  };
}

async function checkRedGreen() {
  return importOrFail<
    (repo: string, sha: string, deps?: {
      base?: string;
      r?: string;
      roleReports?: {
        files: string[];
        head: { exit: number; report: ReturnType<typeof report> };
        base: { exit: number; report: ReturnType<typeof report> };
        red: { exit: number; report: ReturnType<typeof report> };
      };
      collect?: (ref: string, role?: string) => {
        exit: number;
        collectionErrors: number;
        passed: number;
        failed: number;
        skipped: number;
        todo: number;
        collected: number;
        cases: Array<{ key: string; title: string; status: string; failure?: string }>;
      };
    }) => { ok: boolean; lines: string[] }
  >("gate/driver/red-green.mjs", "checkRedGreen");
}

it("rejects a public red role that exits 0 while its report says the new case failed", async () => {
  const check = await checkRedGreen();
  const { repo, base, head } = judgeRepo();
  const result = check(repo, head, {
    base,
    r: "c".repeat(40),
    roleReports: {
      files: [OLD, FRESH],
      head: { exit: 0, report: report([pair(OLD, "kept", "passed"), pair(FRESH, "fresh case", "passed")]) },
      base: { exit: 0, report: report([pair(OLD, "kept", "passed")]) },
      red: {
        exit: 0,
        report: report([
          pair(OLD, "kept", "passed"),
          pair(FRESH, "fresh case", "failed", "expected 1 to be 2"),
        ]),
      },
    },
  });
  const text = result.lines.join("\n");
  expect(result.ok, text).toBe(false);
  expect(text).toContain("red evidence requires failed");
  expect(text).not.toContain("head: all passed");
});

it("rejects an empty public acceptance set", async () => {
  const check = await checkRedGreen();
  const { repo, base, head } = judgeRepo();
  const same = report([pair(OLD, "kept", "passed")]);
  const result = check(repo, head, {
    base,
    r: "d".repeat(40),
    roleReports: {
      files: [OLD],
      head: { exit: 0, report: same },
      base: { exit: 0, report: same },
      red: { exit: 1, report: same },
    },
  });
  const text = result.lines.join("\n");
  expect(result.ok, text).toBe(false);
  expect(text).toContain("acceptance set empty");
  expect(text).not.toContain("head: all passed");
});

function collected(cases: Array<{ key: string; title: string; status: string; failure?: string }>, exit: number) {
  const failed = cases.filter((row) => row.status === "failed").length;
  return {
    exit,
    collectionErrors: 0,
    passed: cases.length - failed,
    failed,
    skipped: 0,
    todo: 0,
    collected: cases.length,
    cases,
  };
}

it("records red-base on a formal judgment when the red run is not the receipt base", async () => {
  const check = await checkRedGreen();
  const { repo, base, head } = judgeRepo();
  const red = "e".repeat(40);
  const result = check(repo, head, {
    base,
    r: red,
    collect(ref) {
      if (ref === head) {
        return collected([
          { key: "old", title: "kept", status: "passed" },
          { key: "fresh", title: "fresh case", status: "passed" },
        ], 0);
      }
      if (ref === base) return collected([{ key: "old", title: "kept", status: "passed" }], 0);
      return collected([
        { key: "old", title: "kept", status: "passed" },
        { key: "fresh", title: "fresh case", status: "failed", failure: "expected 1 to be 2" },
      ], 1);
    },
  });
  const text = result.lines.join("\n");
  expect(result.ok, text).toBe(true);
  expect(text).toContain(`red-base ${red}`);
});

function receiptOf(repo: string, sha: string): string {
  const dir = join(repo, "reports/gate", sha);
  if (!existsSync(dir)) return "";
  const name = readdirSync(dir).find((file) => file.endsWith(".txt"));
  return name ? readFileSync(join(dir, name), "utf8") : "";
}

function hostReport(argv: string[]): string {
  return evidenceFile(argv);
}

it("writes red-base into a bootstrap receipt when R is not the base", () => {
  const repo = tmp("r11-bootstrap");
  git(repo, "init", "--quiet", "-b", "main");
  put(repo, "tsconfig.json", "{}\n");
  put(repo, "docs/GLOSSARY.md", "# G\n\n## 2. Events\n\n## 3. Stops\n\n## 4. Checks\n\n## 4b. Detectors\n");
  put(repo, "contracts/enums.schema.json", `${JSON.stringify({ $defs: { stop_reason: { enum: [] }, check_id: { enum: [] }, guard_detector: { enum: [] } } })}\n`);
  put(repo, "contracts/events/keep.txt", "keep\n");
  put(repo, "gate/required-suites.json", `${JSON.stringify(["unit"])}\n`);
  put(repo, "tests/unit/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
  put(repo, "tests/acceptance/keep.test.ts", "import { expect, it } from \"vitest\";\nit(\"keep\", () => expect(1).toBe(1));\n");
  put(repo, "tests/helpers/keep-helper.ts", "export const keep = 1;\n");
  const base = commitAll(repo, "base");
  git(repo, "checkout", "--quiet", "-b", "feature");
  put(repo, "package.json", `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0" })}\n`);
  put(repo, "package-lock.json", `${JSON.stringify({ name: "fixture", lockfileVersion: 3, packages: { "": { name: "fixture" } } })}\n`);
  const redBase = commitAll(repo, "package");
  put(repo, "README.md", "later\n");
  const sha = commitAll(repo, "later");
  git(repo, "checkout", "--quiet", "main");
  const runner = tmp("r11-bootstrap-runner");
  const body = JSON.stringify(report([pair("tests/acceptance/keep.test.ts", "keep", "passed")]));
  executeGate(repo, sha, ["--self-check", "--runner", runner], {
    exec(argv: string[]) {
      if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
        const file = hostReport(argv);
        if (file) writeGateReport(argv, file, body);
      }
      if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
      if (argv[0] === "gitleaks") {
        const reportAt = argv.indexOf("--report-path");
        if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
        return { status: 0, stdout: "", stderr: "" };
      }
      if (argv[0] === "docker" && argv[1] === "image") return { status: 0, stdout: "sha256:local\n", stderr: "" };
      if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
      return { status: 0, stdout: "", stderr: "" };
    },
    stdout: { write() { /* the receipt is the evidence */ } },
    stderr: { write() { /* refusal text is not the receipt */ } },
  });
  const receipt = receiptOf(repo, sha);
  expect(receipt).toContain(`red-base ${redBase}`);
  expect(receipt).not.toContain(`red-base ${base}`);
}, 30_000);
