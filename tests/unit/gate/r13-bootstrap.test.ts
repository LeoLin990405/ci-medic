// R13-02: an A4 bootstrap separates the audited driver archive from the trusted
// main checkout. The archive holds the driver bytes and the receipts store; it
// has no `.git`, and `main` is never read from it.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
const REPO_ROOT = resolve(dirname(fileURLToPath(new URL("../../../gate/driver/execute.mjs", import.meta.url))), "../..");

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  const copied = spawnSync("cp", ["-a", `${from}/.`, to], { encoding: "utf8" });
  if (copied.status !== 0) throw new Error((copied.stderr || copied.stdout || "cp failed").trim());
}

function commitAll(repo: string, message: string): string {
  git(repo, "add", "-A");
  const dirty = git(repo, "status", "--porcelain");
  if (dirty) git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

function productFiles(repo: string): void {
  put(repo, "package.json", `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0", dependencies: { zod: "4.6.7" } }, null, 2)}\n`);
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
  put(repo, "src/keep.ts", "export const keep = 1;\n");
  put(repo, "tests/unit/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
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

/**
 * Every case S adds is green on S and red on the red commit R, because R is a
 * tree without the implementation S delivers.
 */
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

/**
 * The A4 flow: `main` has no driver, a branch carries B0 (the test harness) and
 * S (the delivered tree). `merged` also replays C1-GATE-06a `[bootstrap-merged]`,
 * where S is merged into `main` with `--no-ff`. Either way the driver is loaded
 * from a `git archive` extraction that has no `.git`.
 */
function bootstrapBox(merged: boolean): { repo: string; sha: string; initial: string; b0: string; runner: string } {
  const repo = tmp("r13-boot-repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "README.md"), "# placeholder\n");
  writeFileSync(join(repo, "LICENSE"), "MIT License\n");
  const initial = commitAll(repo, "I: initial commit");
  writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules\n", { flag: "a" });

  git(repo, "checkout", "--quiet", "-b", "c1");
  put(repo, "package.json", `${JSON.stringify({ dependencies: { vitest: "5.1.2" } }, null, 2)}\n`);
  put(repo, "package-lock.json", `${JSON.stringify({ name: "fixture", lockfileVersion: 3, packages: { "": { name: "fixture" } } })}\n`);
  const b0 = commitAll(repo, "B0: the minimal test harness");
  // The tester's baseline is what `main` carries: no driver. A merged bootstrap
  // keeps `main` behind, so the merge is what brings it forward.
  if (!merged) git(repo, "branch", "-f", "main", "HEAD");
  productFiles(repo);
  copyTree(join(REPO_ROOT, "gate", "driver"), join(repo, "gate", "driver"));
  copyTree(join(REPO_ROOT, "gate", "tools"), join(repo, "gate", "tools"));
  put(repo, "tests/acceptance/keep.test.ts", "import { expect, it } from \"vitest\";\nit(\"kept\", () => expect(1).toBe(1));\n");
  put(repo, "tests/acceptance/fresh.test.ts", "import { expect, it } from \"vitest\";\nit(\"fresh case\", () => expect(1).toBe(2));\n");
  commitAll(repo, "S: implementation");
  let sha = git(repo, "rev-parse", "HEAD");
  if (merged) {
    git(repo, "checkout", "--quiet", "main");
    git(repo, "merge", "--quiet", "--no-ff", "-m", "merge C1", "c1");
    sha = git(repo, "rev-parse", "HEAD");
    expect(git(repo, "rev-parse", `${sha}^1`)).toBe(initial);
  }

  // The audited archive: the extracted driver tree and the receipts store, and
  // no `.git` anywhere in it.
  const runner = tmp("r13-boot-runner");
  mkdirSync(runner, { recursive: true });
  copyTree(join(repo, "gate", "driver"), join(runner, "gate", "driver"));
  copyTree(join(repo, "gate", "tools"), join(runner, "gate", "tools"));
  return { repo, sha, initial, b0, runner };
}

function bootstrapExec(calls: string[][] = []) {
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
  const flag = args.indexOf("--runner");
  const driverDir = flag >= 0 ? join(args[flag + 1] ?? "", "gate", "driver") : undefined;
  const result = executeGate(repo, sha, args, {
    exec,
    ...(driverDir ? { driverDir } : {}),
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

it("bootstraps from an audited archive with no .git and locks main from the candidate", () => {
  const { repo, sha, b0, runner } = bootstrapBox(false);
  const audited = git(repo, "rev-parse", `${sha}:gate/driver`);
  expect(audited).toMatch(/^[0-9a-f]{40}$/);
  // A4 records the surface hash from a self-check, then bootstraps with it.
  const self = gate(repo, sha, ["--self-check"], bootstrapExec());
  const selfReceipt = receiptOf(repo, sha);
  const surface = /surface sha256=([0-9a-f]{64})/.exec(selfReceipt)?.[1] ?? "";
  expect(surface, selfReceipt.slice(-2000)).toMatch(/^[0-9a-f]{64}$/);
  rmSync(join(repo, "reports"), { recursive: true, force: true });

  const calls: string[][] = [];
  const ran = gate(repo, sha, ["--bootstrap-tree", audited, "--runner", runner, "--approve-surface", surface], bootstrapExec(calls));
  const text = `${ran.err}\n${receiptOf(repo, sha)}`;
  expect(text, text.slice(-2500)).not.toContain("base unresolved");
  expect(text).not.toContain("bootstrap driver not audited");
  expect(text).not.toContain("GATE SURFACE CHANGED");
  expect(text).toContain(`base=${b0} `);
  expect(text).toContain("red-green pass");
  expect(text.trim().split("\n").at(-1), text.slice(-3000)).toBe(`GATE PASS ${sha} complete`);
  // The receipts store lives under the archive directory, which has no `.git`.
  expect(existsSync(join(runner, "runs"))).toBe(true);
  const artifacts = readdirSync(join(runner, "runs"));
  expect(artifacts.some((name) => name.endsWith(".done"))).toBe(true);
  expect(artifacts.some((name) => name.endsWith(".pid"))).toBe(false);
  expect(calls.some((argv) => argv[0] === "docker" && argv[1] === "info")).toBe(true);
}, 60_000);

it("records the merge first parent as the bootstrap receipt base", () => {
  const { repo, sha, initial, b0, runner } = bootstrapBox(true);
  const audited = git(repo, "rev-parse", `${sha}:gate/driver`);
  const calls: string[][] = [];
  const ran = gate(repo, sha, ["--bootstrap-tree", audited, "--runner", runner], bootstrapExec(calls));
  const text = `${ran.err}\n${receiptOf(repo, sha)}`;
  expect(text, text.slice(-2500)).not.toContain("base unresolved");
  // `main` on the candidate already holds the merge, so the spec baseline is
  // resolved there and the archive directory is never asked for it. R falls
  // back to the first commit that adds the harness, so the receipt names it.
  expect(text).toContain(`base=${initial} `);
  expect(text).toContain(`red-base ${b0}`);
  expect(text).toContain("red-green pass");
  expect(existsSync(join(runner, "runs"))).toBe(true);
  expect(calls.some((argv) => argv[0] === "docker" && argv[1] === "info")).toBe(true);
}, 60_000);

it("refuses bootstrap when the audited SHA has no gate/tools tree", () => {
  const { repo, sha, runner } = bootstrapBox(false);
  const audited = git(repo, "rev-parse", `${sha}:gate/driver`);
  git(repo, "checkout", "--quiet", sha);
  rmSync(join(repo, "gate", "tools"), { recursive: true, force: true });
  const missingSha = commitAll(repo, "drop tools");
  const calls: string[][] = [];
  const ran = gate(repo, missingSha, ["--bootstrap-tree", audited, "--runner", runner], bootstrapExec(calls));
  expect(ran.err).toContain("bootstrap driver not audited");
  expect(calls).toEqual([]);
});

it("refuses a bootstrap archive whose driver tree does not match the audited hash", () => {
  const { repo, sha, runner } = bootstrapBox(false);
  const calls: string[][] = [];
  const ran = gate(repo, sha, ["--bootstrap-tree", "0".repeat(40), "--runner", runner], bootstrapExec(calls));
  expect(ran.err).toContain("bootstrap driver not audited");
  expect(calls).toEqual([]);
  expect(existsSync(join(repo, "reports", "gate", sha))).toBe(false);
});

it("treats the archive tree as the audited driver even when it is not a git checkout", () => {
  const { repo, sha, runner } = bootstrapBox(false);
  const audited = git(repo, "rev-parse", `${sha}:gate/driver`);
  // A non-bootstrap formal run still refuses an archive directory as a runner.
  const calls: string[][] = [];
  const ran = gate(repo, sha, ["--runner", runner], bootstrapExec(calls));
  expect(ran.err).toContain("runner integrity check failed");
  expect(calls).toEqual([]);
  expect(audited).toMatch(/^[0-9a-f]{40}$/);
  expect(existsSync(join(runner, ".git"))).toBe(false);
});

it("refuses --test-mode on the production CLI before any run state", () => {
  const { repo, sha } = bootstrapBox(false);
  const driver = join(REPO_ROOT, "gate", "driver", "index.mjs");
  const ran = spawnSync(process.execPath, [driver, "--repo", repo, "--sha", sha, "--test-mode"], { encoding: "utf8" });
  expect(ran.status).toBe(1);
  expect(ran.stderr).toContain("test-mode refused");
  expect(existsSync(join(repo, "reports", "gate", sha))).toBe(false);
});
