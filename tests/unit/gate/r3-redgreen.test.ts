// R3-GATE-01 and R3-GATE-02: no host-node fallback, and N is the full identity difference.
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

function collected(cases: CaseRow[], exit = 0): Collected {
  const passed = cases.filter((row) => row.status === "passed").length;
  const failed = cases.filter((row) => row.status === "failed").length;
  const skipped = cases.filter((row) => row.status === "skipped").length;
  const todo = cases.filter((row) => row.status === "todo").length;
  return {
    exit,
    collectionErrors: 0,
    passed,
    failed,
    skipped,
    todo,
    collected: cases.length,
    cases,
  };
}

it("fails closed instead of building a host permission command", async () => {
  const isolationArgv = await importOrFail<
    (input: { dest: string; scratch: string; modules: string; driverDir: string }) => string[] | null
  >("gate/driver/red-green.mjs", "isolationArgv");
  expect(isolationArgv({
    dest: "/work/dest",
    scratch: "/work/scratch",
    modules: "/work/modules",
    driverDir: "/work/driver",
  })).toBeNull();
});

it("proves N from the full base and head identity sets", async () => {
  const checkRedGreen = await importOrFail<
    (repo: string, sha: string, deps?: {
      base?: string | null;
      r?: string;
      collect?: (ref: string) => Collected | null;
    }) => { ok: boolean; lines: string[] }
  >("gate/driver/red-green.mjs", "checkRedGreen");
  const repo = tmp("r3-rg");
  git(repo, "init", "--quiet", "-b", "main");
  writeFileSync(join(repo, "README.md"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "README.md"), "y\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "head");
  const head = git(repo, "rev-parse", "HEAD");
  const r = "b".repeat(40);
  const collect = (ref: string): Collected => {
    if (ref === base) return collected([{ key: "old", status: "passed" }]);
    if (ref === head) {
      return collected([
        { key: "old", status: "passed" },
        { key: "red-case", status: "passed" },
      ]);
    }
    return collected([{ key: "red-case", status: "failed", failure: "expected 1 to be 2" }], 1);
  };
  const proved = checkRedGreen(repo, head, { base, r, collect });
  expect(proved.ok, proved.lines.join("\n")).toBe(true);
  expect(proved.lines.join("\n")).toContain("red-case");

  const unclean = checkRedGreen(repo, head, {
    base,
    r,
    collect(ref) {
      if (ref === r) {
        return collected([{ key: "red-case", status: "failed", failure: "Cannot find module './missing'" }], 1);
      }
      return collect(ref);
    },
  });
  expect(unclean.ok).toBe(false);
  expect(unclean.lines.join("\n")).toMatch(/unclean red/);

  const unresolved = checkRedGreen(repo, head, { base: null, r, collect });
  expect(unresolved.ok).toBe(false);
  expect(unresolved.lines.join("\n")).toContain("base unresolved");
});
