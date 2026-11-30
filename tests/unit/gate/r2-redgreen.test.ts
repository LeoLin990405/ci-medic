// R2: red-green identity comes from collected cases, and the vitest child is isolated.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { git } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

it("does not offer a host node permission command", async () => {
  const isolationArgv = await importOrFail<
    (input: { dest: string; scratch: string; modules: string; driverDir: string }) => string[] | null
  >("gate/driver/red-green.mjs", "isolationArgv");
  const argv = isolationArgv({
    dest: "/work/dest",
    scratch: "/work/scratch",
    modules: "/work/modules",
    driverDir: "/work/driver",
  });
  expect(argv).toBeNull();
});

it("rejects a summary that does not match the assertion rows", async () => {
  const reportCountsMatch = await importOrFail<(report: unknown) => boolean>(
    "gate/driver/report-counts.mjs",
    "reportCountsMatch",
  );
  expect(reportCountsMatch({
    numTotalTests: 1,
    numPassedTests: 1,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [{ assertionResults: [{ status: "failed", title: "nope" }] }],
  })).toBe(false);
  expect(reportCountsMatch({
    numTotalTests: 2,
    numPassedTests: 1,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 1,
    testResults: [{ assertionResults: [{ status: "passed" }, { status: "todo" }] }],
  })).toBe(true);
});

it("identifies a case by file, describe chain, and title", async () => {
  const caseIdentity = await importOrFail<
    (file: string, test: { ancestorTitles?: string[]; title?: string }) => { key: string; chain: string[]; title: string }
  >("gate/driver/red-green.mjs", "caseIdentity");
  const id = caseIdentity("tests/acceptance/probe.test.ts", {
    ancestorTitles: ["outer", "inner 2"],
    title: "case 2",
  });
  expect(id.chain).toEqual(["outer", "inner 2"]);
  expect(id.title).toBe("case 2");
  expect(id.key).toContain("tests/acceptance/probe.test.ts");
  expect(id.key).toContain("inner 2");
});

it("does not report head passed when the acceptance diff is empty or git diff fails", async () => {
  const checkRedGreen = await importOrFail<
    (repo: string, sha: string) => { ok: boolean; lines: string[] }
  >("gate/driver/red-green.mjs", "checkRedGreen");
  const repo = tmp("r2-rg-empty");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "README.md"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  writeFileSync(join(repo, "README.md"), "y\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "no tests");
  const sha = git(repo, "rev-parse", "HEAD");
  const empty = checkRedGreen(repo, sha);
  expect(empty.ok).toBe(false);
  expect(empty.lines.join("\n")).toContain("acceptance set empty");
  expect(empty.lines.join("\n")).not.toContain("head: all passed");

  const missing = checkRedGreen(repo, "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
  expect(missing.ok).toBe(false);
  expect(missing.lines.join("\n")).not.toContain("head: all passed");
});
