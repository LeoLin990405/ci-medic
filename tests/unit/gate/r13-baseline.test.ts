// R13-03: replace refs cannot forge the audited object view, the spec baseline
// is resolved once from the locked S and the trusted main, and an unresolved
// base leaves no run state behind.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { gitArgv, gitEnv, gitText } from "../../../gate/driver/git-util.mjs";
import { git } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { plantLiveDriver, plantRunnerVitest } from "./plant-driver.js";
import { evidenceFile, writeGateReport } from "./signed-report.js";

const tmp = useTmpDirs();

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
  put(repo, "gate/required-suites.json", `${JSON.stringify(["unit"])}\n`);
  put(repo, "src/keep.ts", "export const keep = 1;\n");
  put(repo, "tests/unit/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
  put(repo, "tests/acceptance/keep.test.ts", "import { expect, it } from \"vitest\";\nit(\"kept\", () => expect(1).toBe(1));\n");
  put(repo, "tests/helpers/keep-helper.ts", "export const keep = 1;\n");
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

function acceptanceOf(dir: string): string[] {
  const root = join(dir, "tests", "acceptance");
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (current: string, rel: string) => {
    for (const entry of readdirSync(current)) {
      const next = rel ? `${rel}/${entry}` : entry;
      if (entry.endsWith(".test.ts")) out.push(`tests/acceptance/${next}`);
      else if (!entry.includes(".")) walk(join(current, entry), next);
    }
  };
  walk(root, "");
  return out.sort();
}

function roleReport(argv: string[], files: string[], status: number): number {
  const file = evidenceFile(argv);
  const rows = files.map((rel) => {
    const red = status !== 0;
    return {
      name: rel,
      assertionResults: [{
        status: red ? "failed" : "passed",
        title: "case",
        fullName: "case",
        ancestorTitles: [],
        failureMessages: red ? ["expected 1 to be 2"] : [],
      }],
    };
  });
  if (file) {
    const failed = rows.filter((row) => row.assertionResults[0]?.status === "failed").length;
    writeGateReport(argv, file, {
      success: failed === 0,
      numTotalTests: rows.length,
      numPassedTests: rows.length - failed,
      numFailedTests: failed,
      numPendingTests: 0,
      numTodoTests: 0,
      testResults: rows,
    });
  }
  return status;
}

function gateExec(calls: string[][] = []) {
  return (argv: string[]): { status: number; stdout: string; stderr: string } => {
    calls.push([...argv]);
    const work = argv.find((arg) => arg.endsWith(":/work:ro"));
    const clone = work ? work.slice(0, -":/work:ro".length) : "";
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      const name = argv[3] ?? "";
      return { status: roleReport(argv, acceptanceOf(clone), name.includes("-rg-r") ? 1 : 0), stdout: "", stderr: "" };
    }
    if (argv.includes("vitest") || argv.some((arg) => arg.includes("vitest.mjs"))) {
      const suite = argv.find((arg) => /^tests\/(unit|contract|acceptance|scenario|chaos)$/.test(arg))?.split("/")[1];
      if (suite && clone) suiteReport(argv, clone, suite);
      return { status: 0, stdout: "", stderr: "" };
    }
    return baseExec(argv);
  };
}

function gate(repo: string, sha: string, args: string[], exec: (argv: string[]) => { status: number; stdout: string; stderr: string }) {
  const err = { text: "" };
  const result = executeGate(repo, sha, args, {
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

function runnerFrom(origin: string, at?: string): string {
  const runner = tmp("r13-base-runner");
  // `runnerIntact` requires the checkout to sit on `main`, whatever the source
  // repository's HEAD happens to be.
  git(origin, "clone", "--quiet", "--branch", "main", origin, runner);
  if (at) git(runner, "checkout", "--quiet", "-B", "main", at);
  plantRunnerVitest(runner);
  commitAll(runner, "runner");
  return runner;
}

it("runs every trusted git call with object replacement disabled", () => {
  expect(gitArgv(["status"])[0]).toBe("--no-replace-objects");
  expect(gitArgv(["rev-parse", "HEAD"]).slice(0, 2)).toEqual(["--no-replace-objects", "-c"]);
  expect(gitEnv().GIT_NO_REPLACE_OBJECTS).toBe("1");
});

/**
 * A forged commit whose tree already contains S's surface change, wired in as
 * the replacement for the audited base. `git status` still compares a clean
 * index against S, but `git diff base S` collapses to nothing.
 */
function forgeBase(candidate: string, base: string, sha: string): string {
  git(candidate, "checkout", "--quiet", "--detach", base);
  const listed = git(candidate, "ls-tree", "-r", "--name-only", sha);
  for (const rel of listed.split("\n").filter(Boolean)) {
    if (rel === "gate/required-suites.json") {
      put(candidate, rel, git(candidate, "show", `${sha}:${rel}`));
    }
  }
  const forged = commitAll(candidate, "forged: base already carries the surface change");
  git(candidate, "replace", base, forged);
  git(candidate, "checkout", "--quiet", "--detach", sha);
  return forged;
}

it("reads the audited base even when the candidate installs a replace ref", () => {
  const origin = tmp("r13-replace-origin");
  seed(origin);
  const base = commitAll(origin, "base");
  const candidate = tmp("r13-replace-candidate");
  git(origin, "clone", "--quiet", origin, candidate);
  put(candidate, "gate/required-suites.json", `${JSON.stringify(["unit", "contract"])}\n`);
  const sha = commitAll(candidate, "surface change");
  forgeBase(candidate, base, sha);
  expect(git(candidate, "rev-parse", "HEAD")).toBe(sha);
  expect(git(candidate, "status", "--porcelain")).toBe("");
  expect(git(candidate, "replace", "--list")).not.toBe("");
  // The driver's own object view still sees the audited bytes of both ends.
  expect(gitText(candidate, sha, "gate/required-suites.json")).toBe(`${JSON.stringify(["unit", "contract"])}\n`);
  expect(gitText(candidate, base, "gate/required-suites.json")).toBe(`${JSON.stringify(["unit"])}\n`);
});

it("reports the audited surface even when a replace ref hides it", () => {
  const origin = tmp("r13-replace-gate-origin");
  seed(origin);
  const base = commitAll(origin, "base");
  const candidate = tmp("r13-replace-gate-candidate");
  git(origin, "clone", "--quiet", origin, candidate);
  put(candidate, "gate/required-suites.json", `${JSON.stringify(["unit", "contract"])}\n`);
  const sha = commitAll(candidate, "surface change");
  forgeBase(candidate, base, sha);
  const runner = runnerFrom(origin);
  const ran = gate(candidate, sha, ["--runner", runner], gateExec());
  const text = `${ran.err}\n${receiptOf(candidate, sha)}`;
  expect(text).toContain("GATE SURFACE CHANGED");
  expect(text).toContain("gate/required-suites.json");
  expect(text).not.toContain("base unresolved");
}, 45_000);

it("keeps N, R, and the receipt base invariant when the checkout HEAD moves", () => {
  const origin = tmp("r13-head-origin");
  seed(origin);
  const base = commitAll(origin, "base");
  const candidate = tmp("r13-head-candidate");
  git(origin, "clone", "--quiet", origin, candidate);
  put(candidate, "src/keep.ts", "export const keep = 2;\n");
  put(candidate, "tests/acceptance/fresh.test.ts", "import { expect, it } from \"vitest\";\nit(\"fresh case\", () => expect(1).toBe(2));\n");
  const sha = commitAll(candidate, "S");
  put(candidate, "src/keep.ts", "export const keep = 3;\n");
  const later = commitAll(candidate, "HEAD moves past S");
  expect(later).not.toBe(sha);
  // The trusted runner already holds S, so merge-base collapses onto S.
  const runner = runnerFrom(candidate, sha);
  expect(git(runner, "rev-parse", "main")).toBe(sha);

  const receipts: string[] = [];
  for (const head of [sha, later]) {
    git(candidate, "checkout", "--quiet", "--detach", head);
    const ran = gate(candidate, sha, ["--runner", runner], gateExec());
    const text = `${ran.err}\n${receiptOf(candidate, sha)}`;
    expect(text, text.slice(-2500)).not.toContain("base unresolved");
    receipts.push(text);
  }
  const head = (text: string) => text.split("\n").find((line) => line.startsWith("gate sha=")) ?? "";
  const lines = (text: string) => text.split("\n").filter((line) => /^(N |R |red-case |red-base )/.test(line));
  expect(head(receipts[0] ?? "")).toBe(head(receipts[1] ?? ""));
  // Frozen formula: when trusted `main` already contains S, merge-base(S, main)
  // is S itself, never S^1. The receipt base locks onto S.
  expect(head(receipts[0] ?? "")).toContain(`base=${sha} `);
  expect(lines(receipts[0] ?? "")).toEqual(lines(receipts[1] ?? ""));
  // base = S leaves no fresh acceptance delta (N = 0). The frozen red-green rule
  // keeps "N = 0 is not a pass", so the step reports the empty set rather than
  // inventing a pass; both HEAD positions still produce the identical receipt.
  expect(receipts[0] ?? "").toContain("acceptance set empty");
  expect(lines(receipts[0] ?? "").some((line) => line.startsWith("N "))).toBe(false);
}, 90_000);

it("uses the merge first parent as the one spec baseline", () => {
  const origin = tmp("r13-merge-origin");
  seed(origin);
  commitAll(origin, "base");
  git(origin, "checkout", "--quiet", "-b", "feature");
  put(origin, "src/keep.ts", "export const keep = 2;\n");
  const firstParent = commitAll(origin, "feature");
  // The new acceptance case and a surface change arrive on the second parent,
  // so the merge is what introduces both and the first parent is the baseline.
  git(origin, "checkout", "--quiet", "main");
  put(origin, "NOTES.md", "main moved\n");
  put(origin, "gate/required-suites.json", `${JSON.stringify(["unit", "contract"])}\n`);
  put(origin, "tests/acceptance/fresh.test.ts", "import { expect, it } from \"vitest\";\nit(\"fresh case\", () => expect(1).toBe(2));\n");
  const mainSha = commitAll(origin, "main moves");
  git(origin, "checkout", "--quiet", "feature");
  git(origin, "merge", "--quiet", "--no-ff", "main", "-m", "merge main");
  const sha = git(origin, "rev-parse", "HEAD");
  expect(git(origin, "rev-parse", `${sha}^1`)).toBe(firstParent);
  expect(git(origin, "merge-base", sha, "main")).toBe(mainSha);
  const candidate = tmp("r13-merge-candidate");
  git(origin, "clone", "--quiet", origin, candidate);
  const runner = runnerFrom(origin);
  const ran = gate(candidate, sha, ["--runner", runner], gateExec());
  const text = `${ran.err}\n${receiptOf(candidate, sha)}`;
  const head = text.split("\n").find((line) => line.startsWith("gate sha=")) ?? "";
  expect(text).not.toContain("base unresolved");
  expect(head, text.slice(-3000)).toContain(`base=${firstParent} `);
  expect(head).not.toContain(`base=${mainSha} `);
  // The surface diff, the red-green R, and the receipt all name the same base.
  expect(text).toContain("GATE SURFACE CHANGED");
  expect(text).toContain("gate/required-suites.json");
  expect(text.split("\n").filter((line) => /^R /.test(line))).toEqual([`R ${firstParent}`]);
  expect(text.split("\n").filter((line) => /^N /.test(line))).toEqual(["N 1"]);
}, 60_000);

it("leaves no run state when the base cannot be resolved", () => {
  const origin = tmp("r13-unresolved-origin");
  seed(origin);
  const sha = commitAll(origin, "base");
  const runner = runnerFrom(origin);
  // The audited SHA does not exist in the candidate repository.
  const missing = "0".repeat(40);
  const isolatedTmp = join(tmpdir(), `r13-unresolved-${randomBytes(6).toString("hex")}`);
  mkdirSync(isolatedTmp, { recursive: true });
  const prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = isolatedTmp;
  const before = new Set(readdirSync(isolatedTmp).filter((name) => name.startsWith("c1-gate-")));
  const calls: string[][] = [];
  try {
    const ran = gate(origin, missing, ["--runner", runner], gateExec(calls));
    const after = new Set(readdirSync(isolatedTmp).filter((name) => name.startsWith("c1-gate-")));
    expect(ran.err).toMatch(/base unresolved|commit unresolved/);
    // Nothing was allocated: no container, no pid file, no scratch directory.
    expect(calls).toEqual([]);
    expect(existsSync(join(runner, "runs"))).toBe(false);
    expect(existsSync(join(origin, "reports"))).toBe(false);
    expect([...after].filter((name) => !before.has(name))).toEqual([]);
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
    rmSync(isolatedTmp, { recursive: true, force: true });
  }
  expect(sha).toMatch(/^[0-9a-f]{40}$/);
});
