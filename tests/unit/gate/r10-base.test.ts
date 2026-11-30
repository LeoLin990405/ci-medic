// R10-05: surface approval and closed-surface use the trusted main base.
// A merge first parent must not hide a manifest edit, and a clone without
// local main must not fall back to the last commit.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });
import { importOrFail } from "../../helpers/importOrFail.js";
import { git } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function write(repo: string, rel: string, text: string): void {
  const abs = join(repo, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function commitAll(repo: string, message: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

it("includes a manifest edit that already exists on the merge first parent", async () => {
  const surfaceDiff = await importOrFail<
    (repo: string, sha: string, base?: string) => { changed: boolean; paths: string[]; hash: string }
  >("gate/driver/execute.mjs", "surfaceDiff");
  const surfaceMatches = await importOrFail<
    (repo: string, sha: string, token: string, base?: string) => boolean
  >("gate/driver/index.mjs", "surfaceMatches");
  const repo = tmp("r10-base-merge");
  git(repo, "init", "--quiet", "-b", "main");
  write(repo, "README.md", "base\n");
  write(repo, "gate/external.json", `${JSON.stringify({ scenarios: [{ scenario: "probe", argv: ["node", "main.js"], needs: [], timeout_s: 30 }] })}\n`);
  commitAll(repo, "base");
  git(repo, "checkout", "--quiet", "-b", "feature");
  write(repo, "gate/external.json", `${JSON.stringify({ scenarios: [{ scenario: "probe", argv: ["node", "candidate.js"], needs: [], timeout_s: 30 }] })}\n`);
  const firstParent = commitAll(repo, "manifest");
  git(repo, "checkout", "--quiet", "main");
  write(repo, "README.md", "main moved\n");
  const mainSha = commitAll(repo, "main moves");
  git(repo, "checkout", "--quiet", "feature");
  git(repo, "merge", "--no-ff", "--quiet", "main", "-m", "merge main");
  const mergeSha = git(repo, "rev-parse", "HEAD");
  expect(git(repo, "rev-parse", `${mergeSha}^1`)).toBe(firstParent);
  expect(git(repo, "diff", "--name-only", firstParent, mergeSha).split("\n")).not.toContain("gate/external.json");
  expect(git(repo, "diff", "--name-only", mainSha, mergeSha).split("\n")).toContain("gate/external.json");

  const hidden = surfaceDiff(repo, mergeSha);
  expect(hidden.paths).not.toContain("gate/external.json");
  const locked = surfaceDiff(repo, mergeSha, mainSha);
  expect(locked.paths).toContain("gate/external.json");
  expect(surfaceMatches(repo, mergeSha, hidden.hash)).toBe(false);
  expect(surfaceMatches(repo, mergeSha, hidden.hash, mainSha)).toBe(false);
  expect(surfaceMatches(repo, mergeSha, locked.hash)).toBe(true);
  expect(surfaceMatches(repo, mergeSha, locked.hash, mainSha)).toBe(true);
});

it("reports an earlier migration edit in a clone that has no local main", async () => {
  const checkClosedSurface = await importOrFail<
    (repo: string, sha: string, base?: string) => { ok: boolean; lines: string[] }
  >("gate/driver/surface.mjs", "checkClosedSurface");
  const origin = tmp("r10-base-origin");
  git(origin, "init", "--quiet", "-b", "main");
  write(origin, "migrations/001.sql", "create table t(id int);\n");
  write(origin, "README.md", "base\n");
  const mainSha = commitAll(origin, "base");
  git(origin, "checkout", "--quiet", "-b", "feature");
  write(origin, "migrations/001.sql", "create table t(id int, name text);\n");
  commitAll(origin, "edit migration");
  write(origin, "README.md", "other\n");
  const tip = commitAll(origin, "other");
  const clone = join(tmp("r10-base-clone"), "repo");
  git(origin, "clone", "--quiet", origin, clone);
  git(clone, "checkout", "--quiet", "--detach", tip);
  expect(() => git(clone, "rev-parse", "--verify", "main")).toThrow(/main/);
  expect(git(clone, "diff", "--name-only", `${tip}^`, tip).split("\n")).not.toContain("migrations/001.sql");

  const checked = checkClosedSurface(clone, tip, mainSha);
  expect(checked.ok).toBe(false);
  expect(checked.lines.join("\n")).toContain("closed surface modified: migrations/001.sql");
});
