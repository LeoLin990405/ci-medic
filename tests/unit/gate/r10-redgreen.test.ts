// R10-02: role exit codes, no host write through a candidate symlink, full S file set.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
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

function collected(cases: CaseRow[], exit = 0): Collected {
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
  };
}

function repoPair(label: string): { repo: string; base: string; head: string } {
  const repo = tmp(label);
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

async function prove(): Promise<
  (repo: string, sha: string, deps?: {
    base?: string | null;
    r?: string;
    collect?: (ref: string, role?: string) => Collected | null;
  }) => { ok: boolean; lines: string[] }
> {
  return importOrFail("gate/driver/red-green.mjs", "checkRedGreen");
}

function headCases(): CaseRow[] {
  return [
    { key: "old", title: "kept", status: "passed" },
    { key: "fresh", title: "fresh case", status: "passed" },
  ];
}

it("rejects a red role that exits 0 while the report says a new case failed", async () => {
  const check = await prove();
  const { repo, base, head } = repoPair("r10-exit0");
  const r = "b".repeat(40);
  const result = check(repo, head, {
    base,
    r,
    collect(ref) {
      if (ref === head) return collected(headCases(), 0);
      if (ref === base) return collected([{ key: "old", title: "kept", status: "passed" }], 0);
      return collected([{ key: "fresh", title: "fresh case", status: "failed", failure: "expected 1 to be 2" }], 0);
    },
  });
  expect(result.ok, result.lines.join("\n")).toBe(false);
  expect(result.lines.join("\n")).not.toContain("head: all passed");
});

it("rejects an initialization failure instead of calling it an assertion", async () => {
  const check = await prove();
  const { repo, base, head } = repoPair("r10-init");
  const r = "c".repeat(40);
  const result = check(repo, head, {
    base,
    r,
    collect(ref) {
      if (ref === head) return collected(headCases(), 0);
      if (ref === base) return collected([{ key: "old", title: "kept", status: "passed" }], 0);
      return collected([{
        key: "fresh",
        title: "fresh case",
        status: "failed",
        failure: "TypeError: Cannot access 'App' before initialization",
      }], 1);
    },
  });
  const text = result.lines.join("\n");
  expect(result.ok, text).toBe(false);
  expect(text).not.toMatch(/red-case \S+ assertion/);
});

it("rejects a base role whose process exit is not zero", async () => {
  const check = await prove();
  const { repo, base, head } = repoPair("r10-base-exit");
  const r = "d".repeat(40);
  const result = check(repo, head, {
    base,
    r,
    collect(ref) {
      if (ref === head) return collected(headCases(), 0);
      if (ref === base) return collected([{ key: "old", title: "kept", status: "passed" }], 2);
      return collected([{ key: "fresh", title: "fresh case", status: "failed", failure: "expected 1 to be 2" }], 1);
    },
  });
  expect(result.ok, result.lines.join("\n")).toBe(false);
});

it("accepts a case-locatable assertion when R exits non-zero and base exits zero", async () => {
  const check = await prove();
  const { repo, base, head } = repoPair("r10-assert");
  const r = "e".repeat(40);
  const result = check(repo, head, {
    base,
    r,
    collect(ref) {
      if (ref === head) return collected(headCases(), 0);
      if (ref === base) return collected([{ key: "old", title: "kept", status: "passed" }], 0);
      return collected([
        { key: "old", title: "kept", status: "passed" },
        { key: "fresh", title: "fresh case", status: "failed", failure: "AssertionError: expected 1 to be 2" },
      ], 1);
    },
  });
  const text = result.lines.join("\n");
  expect(result.ok, text).toBe(true);
  expect(text).toContain("red-case fresh assertion");
});

it("reports an empty acceptance set before rejecting a zero red exit", async () => {
  const check = await prove();
  const { repo, base, head } = repoPair("r10-empty-before-exit");
  const same = [{ key: "old", title: "kept", status: "passed" }];
  const result = check(repo, head, {
    base,
    r: "f".repeat(40),
    collect(ref) {
      if (ref === head || ref === base) return collected(same, 0);
      return collected(same, 0);
    },
  });
  const text = result.lines.join("\n");
  expect(result.ok, text).toBe(false);
  expect(text).toContain("acceptance set empty");
  expect(text).not.toContain("red evidence requires failed");
});

it("does not create the target of a dangling workspace symlink when no container is available", async () => {
  const check = await prove();
  const repo = tmp("r10-link");
  const outside = tmp("r10-link-out");
  const sentinel = join(outside, "sentinel");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "README.md"), "base\n");
  symlinkSync(sentinel, join(repo, "pnpm-workspace.yaml"));
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  git(repo, "checkout", "--quiet", "-b", "feature");
  mkdirSync(join(repo, "tests/acceptance"), { recursive: true });
  mkdirSync(join(repo, "tests/helpers"), { recursive: true });
  writeFileSync(join(repo, "tests/acceptance/new.test.ts"), "import { expect, it } from \"vitest\";\nit(\"new\", () => expect(1).toBe(1));\n");
  writeFileSync(join(repo, "tests/helpers/keep.ts"), "export const keep = 1;\n");
  mkdirSync(join(repo, "node_modules/vitest"), { recursive: true });
  writeFileSync(join(repo, "node_modules/vitest/vitest.mjs"), "export {}\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "acceptance");
  const sha = git(repo, "rev-parse", "HEAD");
  const result = check(repo, sha);
  expect(existsSync(sentinel), result.lines.join("\n")).toBe(false);
  expect(lstatSync(join(repo, "pnpm-workspace.yaml")).isSymbolicLink()).toBe(true);
});

it("evaluates acceptance files that the diff did not modify", async () => {
  const check = await prove();
  const repo = tmp("r10-full-s");
  git(repo, "init", "--quiet", "-b", "main");
  mkdirSync(join(repo, "tests/acceptance"), { recursive: true });
  writeFileSync(join(repo, "tests/acceptance/keep.test.ts"), "import { expect, it } from \"vitest\";\nit(\"keep\", () => expect(1).toBe(1));\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  git(repo, "checkout", "--quiet", "-b", "feature");
  writeFileSync(join(repo, "README.md"), "unrelated\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "readme");
  const sha = git(repo, "rev-parse", "HEAD");
  const result = check(repo, sha);
  expect(result.lines.join("\n")).not.toContain("acceptance set empty");
});

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

it("drops acceptance and helper files that S removed when overlaying R", () => {
  const repo = tmp("r10-overlay");
  git(repo, "init", "--quiet", "-b", "main");
  put(repo, "package.json", `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0" })}\n`);
  put(repo, "package-lock.json", `${JSON.stringify({
    name: "fixture",
    lockfileVersion: 3,
    packages: { "": { name: "fixture" } },
  })}\n`);
  put(repo, "tsconfig.json", "{}\n");
  put(repo, "docs/GLOSSARY.md", "# G\n\n## 2. Events\n\n## 3. Stops\n\n## 4. Checks\n\n## 4b. Detectors\n");
  put(repo, "contracts/enums.schema.json", `${JSON.stringify({ $defs: { stop_reason: { enum: [] }, check_id: { enum: [] }, guard_detector: { enum: [] } } })}\n`);
  put(repo, "contracts/events/keep.txt", "keep\n");
  put(repo, "gate/required-suites.json", `${JSON.stringify(["unit"])}\n`);
  put(repo, "tests/unit/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
  put(repo, "tests/acceptance/keep.test.ts", "import { expect, it } from \"vitest\";\nit(\"keep\", () => expect(1).toBe(1));\n");
  put(repo, "tests/acceptance/stale.test.ts", "import { expect, it } from \"vitest\";\nit(\"stale\", () => expect(1).toBe(1));\n");
  put(repo, "tests/helpers/keep-helper.ts", "export const keep = 1;\n");
  put(repo, "tests/helpers/stale-helper.ts", "export const stale = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  git(repo, "checkout", "--quiet", "-b", "feature");
  execFileSync("git", ["rm", "-q", "tests/acceptance/stale.test.ts", "tests/helpers/stale-helper.ts"], { cwd: repo });
  git(repo, "commit", "--quiet", "-m", "drop stale");
  const sha = git(repo, "rev-parse", "HEAD");
  mkdirSync(join(repo, "runner"));
  const seen: Array<{ keep: boolean; stale: boolean; keepHelper: boolean; staleHelper: boolean }> = [];
  executeGate(repo, sha, ["--self-check", "--runner", join(repo, "runner")], {
    exec(argv: string[]) {
      const mount = argv.find((arg) => arg.endsWith(":/work:ro"));
      const dir = mount ? mount.slice(0, -":/work:ro".length) : "";
      if (argv.some((arg) => arg.includes("red-green-run.mjs")) && dir.endsWith("/rg-r")) {
        seen.push({
          keep: existsSync(join(dir, "tests/acceptance/keep.test.ts")),
          stale: existsSync(join(dir, "tests/acceptance/stale.test.ts")),
          keepHelper: existsSync(join(dir, "tests/helpers/keep-helper.ts")),
          staleHelper: existsSync(join(dir, "tests/helpers/stale-helper.ts")),
        });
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
    stdout: { write() { /* captured by the driver */ } },
    stderr: { write() { /* captured by the driver */ } },
  });
  expect(seen, "R overlay was not launched").toHaveLength(1);
  expect(seen[0]).toEqual({ keep: true, stale: false, keepHelper: true, staleHelper: false });
}, 30_000);
