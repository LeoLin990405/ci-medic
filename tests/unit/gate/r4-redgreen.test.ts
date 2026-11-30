// R4-01 / R4-02: one prove() over full identity sets. A test missing on R is not an assertion.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { git, node } from "../../helpers/proc.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

interface CaseRow {
  key: string;
  status: string;
  failure?: string;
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

it("rejects a new identity that is absent on R and a head count that does not add up", async () => {
  const checkRedGreen = await importOrFail<
    (repo: string, sha: string, deps?: {
      base?: string | null;
      r?: string;
      collect?: (ref: string) => Collected | null;
    }) => { ok: boolean; lines: string[] }
  >("gate/driver/red-green.mjs", "checkRedGreen");
  const repo = tmp("r4-rg");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "README.md"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "README.md"), "y\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "head");
  const head = git(repo, "rev-parse", "HEAD");
  const r = "c".repeat(40);
  const headCases = [
    { key: "old", status: "passed" },
    { key: "red-case", status: "passed" },
  ];
  const absent = checkRedGreen(repo, head, {
    base,
    r,
    collect(ref) {
      if (ref === head) return collected(headCases);
      if (ref === base) return collected([{ key: "old", status: "passed" }]);
      return collected([], 1);
    },
  });
  expect(absent.ok, absent.lines.join("\n")).toBe(false);
  expect(absent.lines.join("\n")).toContain("absent on R");
  expect(absent.lines.join("\n")).not.toContain("head: all passed");

  const mismatch = checkRedGreen(repo, head, {
    base,
    r,
    collect(ref) {
      if (ref === r) return collected([{ key: "red-case", status: "failed", failure: "expected 1 to be 2" }], 1);
      if (ref === base) return collected([{ key: "old", status: "passed" }]);
      return collected(headCases, 0, { collected: headCases.length + 1 });
    },
  });
  expect(mismatch.ok, mismatch.lines.join("\n")).toBe(false);
  expect(mismatch.lines.join("\n")).toContain("head: not all passed");
});

it("does not exit 0 from the in-container runner only because a report file exists", () => {
  const root = tmp("r4-rg-run");
  const modules = join(root, "modules");
  const report = join(root, "report.json");
  writeFileSync(join(root, "pkg.json"), "{}\n");
  const threads = join(modules, "vitest/dist/workers");
  const nodeDir = join(modules, "vitest/dist");
  mkdirSync(threads, { recursive: true });
  writeFileSync(join(threads, "threads.js"), "export {}\n");
  writeFileSync(join(nodeDir, "node.js"), [
    "export async function startVitest(_mode, _files, opts) {",
    "  const { writeFileSync } = await import('node:fs');",
    "  writeFileSync(opts.outputFile, JSON.stringify({ success: false, numFailedTests: 1 }));",
    "  return { exitCode: 1 };",
    "}",
    "",
  ].join("\n"));
  const ran = node(repoPath("gate/driver/red-green-run.mjs"), [
    "--root", root,
    "--report", report,
    "--modules", modules,
    "tests/acceptance/ok.test.ts",
  ], { cwd: root });
  expect(ran.code, ran.stderr).not.toBe(0);
});
