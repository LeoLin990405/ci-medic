// R7-07: scenario scan reads spec directories only, in the worktree and in git.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { git } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

it("ignores an archived scenario in both the worktree and the commit", async () => {
  const checkScenarioMap = await importOrFail<
    (repo: string, report: string, opts?: { sha?: string }) => { ok: boolean; lines: string[] }
  >("gate/driver/scenario.mjs", "checkScenarioMap");
  const repo = tmp("r7-scenario");
  git(repo, "init", "--quiet", "-b", "main");
  const archived = join(repo, "docs/changes/c8-ship/reports/superseded-v2/specs");
  mkdirSync(archived, { recursive: true });
  writeFileSync(join(archived, "old.md"), "#### Scenario: ArchivedOld\n\nMODE: local\n");
  mkdirSync(join(repo, "docs/changes/demo/specs"), { recursive: true });
  writeFileSync(join(repo, "docs/changes/demo/specs/live.md"), "#### Scenario: LiveSpec\n\nMODE: local\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "specs");
  const sha = git(repo, "rev-parse", "HEAD");
  const report = join(repo, "report.json");
  writeFileSync(report, JSON.stringify({ testResults: [] }));
  for (const opts of [{}, { sha }]) {
    const result = checkScenarioMap(repo, report, opts);
    const text = result.lines.join("\n");
    expect(text).toContain("unmapped: LiveSpec");
    expect(text).not.toContain("ArchivedOld");
  }
});
