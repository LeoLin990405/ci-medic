// R9-06: S, base, and R keep a real git checkout; N is S minus base;
// an unresolved base fails closed; acceptance skips MODE: external names.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { importOrFail } from "../../helpers/importOrFail.js";
import { git } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const OLD = "tests/acceptance/old.test.ts";
const FRESH = "tests/acceptance/fresh.test.ts";
const EXT = "tests/acceptance/ext.test.ts";
const KD = "tests/acceptance/kd.test.ts";

interface Row {
  file: string;
  title: string;
  status: string;
  failure?: string;
}

interface CollectedRun {
  exit: number;
  report: ReturnType<typeof report>;
}

function report(rows: Row[]) {
  const count = (status: string) => rows.filter((row) => row.status === status).length;
  return {
    numTotalTests: rows.length,
    numPassedTests: count("passed"),
    numFailedTests: count("failed"),
    numPendingTests: count("pending") + count("skipped"),
    numTodoTests: count("todo"),
    testResults: rows.map((row) => ({
      name: row.file,
      status: row.status === "failed" ? "failed" : "passed",
      assertionResults: [{
        ancestorTitles: [] as string[],
        title: row.title,
        fullName: row.title,
        status: row.status,
        failureMessages: row.failure ? [row.failure] : [],
      }],
    })),
  };
}

function pair(file: string, title: string, status: string, failure = ""): Row {
  return failure ? { file, title, status, failure } : { file, title, status };
}

function judgeRepo(): { repo: string; base: string; head: string } {
  const repo = tmp("r9-judge");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "README.md"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "README.md"), "y\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "head");
  return { repo, base, head: git(repo, "rev-parse", "HEAD") };
}

async function judge(): Promise<(
  repo: string,
  sha: string,
  deps?: {
    base?: string | null;
    r?: string;
    roleReports?: { files: string[]; head: CollectedRun; base: CollectedRun; red: CollectedRun };
  },
) => { ok: boolean; lines: string[] }> {
  return importOrFail("gate/driver/red-green.mjs", "checkRedGreen");
}

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function product(repo: string): void {
  put(repo, "package.json", `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0", dependencies: { zod: "4.6.7" } })}\n`);
  put(repo, "package-lock.json", `${JSON.stringify({
    name: "fixture",
    lockfileVersion: 3,
    packages: {
      "": { name: "fixture" },
      "node_modules/zod": { version: "4.6.7", resolved: "https://registry.npmjs.org/zod/-/zod-4.6.7.tgz", integrity: "sha512-abc" },
    },
  })}\n`);
  put(repo, "tsconfig.json", `${JSON.stringify({ compilerOptions: { strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true } })}\n`);
  put(repo, "docs/GLOSSARY.md", "# G\n\n## 2. Events\n\n## 3. Stops\n\n## 4. Checks\n\n## 4b. Detectors\n");
  put(repo, "contracts/enums.schema.json", `${JSON.stringify({ $defs: { stop_reason: { enum: [] }, check_id: { enum: [] }, guard_detector: { enum: [] } } })}\n`);
  put(repo, "contracts/events/keep.txt", "keep\n");
  put(repo, "gate/required-suites.json", `${JSON.stringify(["unit"])}\n`);
  put(repo, "tests/unit/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
  put(repo, "tests/acceptance/c1/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
  put(repo, ".gitignore", "ignored.log\n");
  put(repo, "tracked.txt", "tracked\n");
}

interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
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

function runGate(repo: string, sha: string, exec: (argv: string[]) => ExecResult): { code: number; err: string } {
  const out = { text: "" };
  const err = { text: "" };
  const result = executeGate(repo, sha, ["--self-check", "--runner", join(repo, "runner")], {
    exec,
    stdout: { write(chunk: string) { out.text += chunk; } },
    stderr: { write(chunk: string) { err.text += chunk; } },
  }) as { code: number };
  return { code: result.code, err: err.text };
}

function receiptOf(repo: string, sha: string): string {
  const dir = join(repo, "reports/gate", sha);
  if (!existsSync(dir)) return "";
  const name = readdirSync(dir).find((file) => file.endsWith(".txt"));
  return name ? readFileSync(join(dir, name), "utf8") : "";
}

function gitText(cwd: string, args: string[]): { status: number; stdout: string } {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return { status: result.status ?? 1, stdout: result.stdout ?? "" };
}

it("checks out a detached tree and can overlay paths without dropping .git", async () => {
  const checkoutDetached = await importOrFail<
    (repo: string, sha: string, dest: string, paths?: string[]) => boolean
  >("gate/driver/git-util.mjs", "checkoutDetached");
  const repo = tmp("r9-co");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, ".gitignore"), "ignored.log\n");
  writeFileSync(join(repo, "tracked.txt"), "tracked\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  put(repo, "tests/acceptance/c1/example.test.ts", "import { expect, it } from \"vitest\";\nit(\"example\", () => expect(1).toBe(1));\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "head");
  const head = git(repo, "rev-parse", "HEAD");
  const dest = tmp("r9-co-dest");
  expect(checkoutDetached(repo, base, dest)).toBe(true);
  expect(lstatSync(join(dest, ".git")).isDirectory()).toBe(true);
  expect(gitText(dest, ["ls-files"]).stdout).toContain("tracked.txt");
  expect(gitText(dest, ["check-ignore", "ignored.log"]).status).toBe(0);
  expect(gitText(dest, ["config", "--get", "core.hooksPath"]).stdout.trim()).toBe("/dev/null");
  expect(gitText(dest, ["rev-parse", "HEAD"]).stdout.trim()).toBe(base);
  expect(checkoutDetached(repo, head, dest, ["tests/acceptance"])).toBe(true);
  expect(readFileSync(join(dest, "tests/acceptance/c1/example.test.ts"), "utf8")).toContain("example");
  expect(lstatSync(join(dest, ".git")).isDirectory()).toBe(true);
  expect(gitText(dest, ["rev-parse", "HEAD"]).stdout.trim()).toBe(base);
  expect(gitText(dest, ["config", "--get", "core.hooksPath"]).stdout.trim()).toBe("/dev/null");
});

it("keeps .git metadata on every red-green role checkout", () => {
  const repo = tmp("r9-stage");
  git(repo, "init", "--quiet", "-b", "main");
  product(repo);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "fixture");
  const sha = git(repo, "rev-parse", "HEAD");
  mkdirSync(join(repo, "runner"));
  const calls: string[][] = [];
  const roles: Array<{ git: boolean; files: string; ignored: number; hooks: string; head: string }> = [];
  runGate(repo, sha, (argv) => {
    calls.push([...argv]);
    const mount = argv.find((arg) => arg.endsWith(":/work:ro"));
    const dir = mount ? mount.slice(0, -":/work:ro".length) : "";
    if (argv.some((arg) => arg.includes("red-green-run.mjs")) && /\/rg-[sbr]$/.test(dir)) {
      const gitDir = join(dir, ".git");
      roles.push({
        git: existsSync(gitDir) && lstatSync(gitDir).isDirectory(),
        files: gitText(dir, ["ls-files"]).stdout,
        ignored: gitText(dir, ["check-ignore", "ignored.log"]).status,
        hooks: gitText(dir, ["config", "--get", "core.hooksPath"]).stdout.trim(),
        head: gitText(dir, ["rev-parse", "HEAD"]).stdout.trim(),
      });
    }
    return baseExec(argv);
  });
  expect(roles, "three role checkouts").toHaveLength(3);
  for (const role of roles) {
    expect(role.git).toBe(true);
    expect(role.files).toContain("tracked.txt");
    expect(role.ignored).toBe(0);
    expect(role.hooks).toBe("/dev/null");
    expect(role.head).toBe(sha);
  }
  const acceptance = calls.filter((argv) => argv.includes("tests/acceptance"));
  expect(acceptance.length).toBeGreaterThan(0);
  expect(acceptance.every((argv) => !argv.includes("--testNamePattern"))).toBe(true);
}, 20_000);

it("treats a case that exists only on S as missing red evidence", async () => {
  const check = await judge();
  const { repo, base, head } = judgeRepo();
  const files = [OLD, FRESH];
  const proved = check(repo, head, {
    base,
    r: "c".repeat(40),
    roleReports: {
      files,
      head: { exit: 0, report: report([pair(OLD, "kept", "passed"), pair(FRESH, "fresh case marker", "passed")]) },
      base: { exit: 0, report: report([pair(OLD, "kept", "passed")]) },
      red: { exit: 1, report: report([pair(OLD, "kept", "passed")]) },
    },
  });
  expect(proved.ok, proved.lines.join("\n")).toBe(false);
  expect(proved.lines.join("\n")).toContain("absent on R");
});

it("rejects red evidence that passed on R or died in a timeout or crash", async () => {
  const check = await judge();
  const { repo, base, head } = judgeRepo();
  const files = [OLD, FRESH];
  const green = check(repo, head, {
    base,
    r: "c".repeat(40),
    roleReports: {
      files,
      head: { exit: 0, report: report([pair(OLD, "kept", "passed"), pair(FRESH, "fresh case marker", "passed")]) },
      base: { exit: 0, report: report([pair(OLD, "kept", "passed")]) },
      red: { exit: 0, report: report([pair(OLD, "kept", "passed"), pair(FRESH, "fresh case marker", "passed")]) },
    },
  });
  expect(green.ok, green.lines.join("\n")).toBe(false);
  expect(green.lines.join("\n")).toContain("green on baseline:");
  expect(green.lines.join("\n")).toContain("fresh case marker");

  const timed = check(repo, head, {
    base,
    r: "d".repeat(40),
    roleReports: {
      files,
      head: { exit: 0, report: report([pair(OLD, "kept", "passed"), pair(FRESH, "fresh case marker", "passed")]) },
      base: { exit: 0, report: report([pair(OLD, "kept", "passed")]) },
      red: {
        exit: 1,
        report: report([
          pair(OLD, "kept", "passed"),
          pair(FRESH, "fresh case marker", "failed", "Test timed out in 5000ms"),
        ]),
      },
    },
  });
  expect(timed.ok, timed.lines.join("\n")).toBe(false);
  expect(timed.lines.join("\n")).toContain("red evidence requires failed");

  const crashed = check(repo, head, {
    base,
    r: "e".repeat(40),
    roleReports: {
      files,
      head: { exit: 0, report: report([pair(OLD, "kept", "passed"), pair(FRESH, "fresh case marker", "passed")]) },
      base: { exit: 0, report: report([pair(OLD, "kept", "passed")]) },
      red: {
        exit: 1,
        report: report([
          pair(OLD, "kept", "passed"),
          pair(FRESH, "fresh case marker", "failed", "Worker exited unexpectedly"),
        ]),
      },
    },
  });
  expect(crashed.ok, crashed.lines.join("\n")).toBe(false);
  expect(crashed.lines.join("\n")).toContain("red evidence requires failed");
});

it("refuses a passing S report when the S process exit is not zero", async () => {
  const check = await judge();
  const { repo, base, head } = judgeRepo();
  const files = [OLD, FRESH];
  const proved = check(repo, head, {
    base,
    r: "c".repeat(40),
    roleReports: {
      files,
      head: { exit: 7, report: report([pair(OLD, "kept", "passed"), pair(FRESH, "fresh case marker", "passed")]) },
      base: { exit: 0, report: report([pair(OLD, "kept", "passed")]) },
      red: {
        exit: 1,
        report: report([
          pair(OLD, "kept", "passed"),
          pair(FRESH, "fresh case marker", "failed", "expected 1 to be 2"),
        ]),
      },
    },
  });
  expect(proved.ok, proved.lines.join("\n")).toBe(false);
  expect(proved.lines.join("\n")).toContain("head: not all passed");
  expect(proved.lines.join("\n")).not.toContain("head: all passed");
});

it("excludes known-defect and MODE: external cases from N", async () => {
  const check = await judge();
  const { repo, base } = judgeRepo();
  put(repo, "docs/changes/c9-ext/specs/ext.md", [
    "#### Scenario: C1-EXT-PROBE",
    "",
    "MODE: external",
    "",
    "#### Scenario: C1-KD-PROBE",
    "",
    "Known defect: tracked",
    "",
  ].join("\n"));
  // The exclusion reads the spec at the locked S, so the mark must be committed.
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "spec marks");
  const head = git(repo, "rev-parse", "HEAD");
  const files = [OLD, FRESH, EXT, KD];
  const proved = check(repo, head, {
    base,
    r: "c".repeat(40),
    roleReports: {
      files,
      head: {
        exit: 0,
        report: report([
          pair(OLD, "kept", "passed"),
          pair(FRESH, "fresh case marker", "passed"),
          pair(EXT, "Scenario: C1-EXT-PROBE [ok]", "passed"),
          pair(KD, "Scenario: C1-KD-PROBE", "passed"),
        ]),
      },
      base: { exit: 0, report: report([pair(OLD, "kept", "passed")]) },
      red: {
        exit: 1,
        report: report([
          pair(OLD, "kept", "passed"),
          pair(FRESH, "fresh case marker", "failed", "expected 1 to be 2"),
          pair(EXT, "Scenario: C1-EXT-PROBE [ok]", "passed"),
          pair(KD, "Scenario: C1-KD-PROBE", "passed"),
        ]),
      },
    },
  });
  const text = proved.lines.join("\n");
  expect(proved.ok, text).toBe(true);
  expect(text).toContain("external: C1-EXT-PROBE");
  expect(text).toContain("known-defect: C1-KD-PROBE");
  expect(text).toContain("N 1");
  expect(text).not.toContain("green on baseline");
});

it("filters MODE: external names out of acceptance and not out of unit", () => {
  const repo = tmp("r9-ext-filter");
  git(repo, "init", "--quiet", "-b", "main");
  product(repo);
  put(repo, "docs/changes/c9-ext/specs/ext.md", [
    "#### Scenario: C1-EXT-PROBE",
    "",
    "MODE: external",
    "",
  ].join("\n"));
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "fixture");
  const sha = git(repo, "rev-parse", "HEAD");
  mkdirSync(join(repo, "runner"));
  const calls: string[][] = [];
  runGate(repo, sha, (argv) => {
    calls.push([...argv]);
    return baseExec(argv);
  });
  const acceptance = calls.find((argv) => argv.includes("tests/acceptance"));
  expect(acceptance, "acceptance vitest was not launched").toBeTruthy();
  const flag = acceptance?.indexOf("--testNamePattern") ?? -1;
  expect(flag).toBeGreaterThan(-1);
  const pattern = acceptance?.[flag + 1] ?? "";
  const matcher = new RegExp(pattern);
  expect(matcher.test("Scenario: C1-EXT-PROBE [ok]")).toBe(false);
  expect(matcher.test("Scenario: C1-EXT-PROBE")).toBe(false);
  expect(matcher.test("Scenario: C1-KEEP [ok]")).toBe(true);
  expect(matcher.test("ok")).toBe(true);
  const unit = calls.find((argv) => argv.includes("tests/unit"));
  expect(unit?.includes("--testNamePattern")).toBe(false);
}, 20_000);

it("fails closed when a self-check base is not a 40-hex commit", () => {
  const repo = tmp("r9-base");
  git(repo, "init", "--quiet", "--object-format=sha256", "-b", "main");
  product(repo);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "fixture");
  const sha = git(repo, "rev-parse", "HEAD");
  expect(sha).toHaveLength(64);
  mkdirSync(join(repo, "runner"));
  const calls: string[][] = [];
  const ran = runGate(repo, sha, (argv) => {
    calls.push([...argv]);
    return baseExec(argv);
  });
  const receipt = receiptOf(repo, sha);
  expect(calls.some((argv) => argv.some((arg) => arg.includes("red-green-run.mjs"))), receipt || ran.err).toBe(false);
  expect(receipt || ran.err).toContain("base unresolved");
}, 20_000);
