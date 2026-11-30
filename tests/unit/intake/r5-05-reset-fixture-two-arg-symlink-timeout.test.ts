// R5-05 Canon TDD tests (A1 C8 / A2 #2: C7-FIX-02, C7-FIX-02a [twice]):
// 1. Frozen 2-arg public API `resetFixture(name, scenario)` works without a 3rd options argument,
//    resolving CIMEDIC_DATA_DIR and repo fixtures/ defaults and returning exclusive 0700 clean copies.
// 2. Symlinked dataDir AND symlinked parent/ancestor of dataDir fail BEFORE any mkdirSync, rmSync,
//    or git invocation (0 git calls, 0 directories created in symlink target).
// 3. Default Git invocations enforce bounded per-call timeout (15s default, injectable for fast test)
//    and total reset budget (60s default), failing promptly on a hung git binary with 0 residue.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resetFixture, type ResetFixtureResult } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());

describe("R5-05 2-arg resetFixture, dataDir ancestor symlink validation, and bounded Git timeout", () => {
  it("A1 C8 / A2 #2: frozen 2-arg resetFixture('shop', 'off-by-one') resolves CIMEDIC_DATA_DIR and yields distinct 0700 clean copies", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r5-05-twoarg-"));
    const dataDir = join(tmp, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    const prevDataDir = process.env["CIMEDIC_DATA_DIR"];
    const prevFixturesRoot = process.env["CIMEDIC_FIXTURES_ROOT"];
    process.env["CIMEDIC_DATA_DIR"] = dataDir;
    process.env["CIMEDIC_FIXTURES_ROOT"] = join(getSharedIssuedFixtureRepoRoot(), "fixtures");

    try {
      const twoArgReset = resetFixture as unknown as (name: string, scenario: string) => ResetFixtureResult;
      const a = twoArgReset("shop", "off-by-one");
      const b = twoArgReset("shop", "off-by-one");

      expect(a.path).not.toBe(b.path);
      expect(a.path.startsWith(join(dataDir, "fixtures-work", "shop", "off-by-one"))).toBe(true);
      expect(b.path.startsWith(join(dataDir, "fixtures-work", "shop", "off-by-one"))).toBe(true);
      expect(a.base_commit).toMatch(/^[0-9a-f]{40}$/);
      expect(a.base_tree).toMatch(/^[0-9a-f]{40}$/);
      expect(a.base_commit).toBe(b.base_commit);
      expect(a.base_tree).toBe(b.base_tree);

      for (const copy of [a, b]) {
        expect(statSync(copy.path).mode & 0o777).toBe(0o700);
        const st = spawnSync("git", ["status", "--porcelain"], { cwd: copy.path, encoding: "utf8" });
        expect(st.status).toBe(0);
        expect(st.stdout.trim()).toBe("");
        const rem = spawnSync("git", ["remote"], { cwd: copy.path, encoding: "utf8" });
        expect(rem.status).toBe(0);
        expect(rem.stdout.trim()).toBe("");
      }
    } finally {
      if (prevDataDir === undefined) delete process.env["CIMEDIC_DATA_DIR"];
      else process.env["CIMEDIC_DATA_DIR"] = prevDataDir;
      if (prevFixturesRoot === undefined) delete process.env["CIMEDIC_FIXTURES_ROOT"];
      else process.env["CIMEDIC_FIXTURES_ROOT"] = prevFixturesRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("A2 #2: rejects symlinked dataDir AND symlinked ancestor parent of dataDir BEFORE any mkdir, rm, or git call", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r5-05-ancsym-"));
    try {
      // Case 1: dataDir itself is a symlink to outsideA
      const outsideA = join(tmp, "outsideA");
      mkdirSync(outsideA, { recursive: true });
      const symDataDir = join(tmp, "data-link");
      symlinkSync(outsideA, symDataDir);

      // Case 2: parent of dataDir is a symlink to outsideB (dataDir child doesn't even exist yet!)
      const outsideB = join(tmp, "outsideB");
      mkdirSync(outsideB, { recursive: true });
      const symParent = join(tmp, "parent-link");
      symlinkSync(outsideB, symParent);
      const nestedDataDir = join(symParent, "data");

      for (const [label, targetDataDir, outside] of [
        ["symlinked dataDir", symDataDir, outsideA],
        ["symlinked ancestor of dataDir", nestedDataDir, outsideB],
      ] as const) {
        let gitCalls = 0;
        expect(
          () =>
            resetFixture("shop", "off-by-one", {
              repoRoot: getSharedIssuedFixtureRepoRoot(),
              dataDir: targetDataDir,
              runGit: () => {
                gitCalls += 1;
                return { status: 0, stdout: "", stderr: "" };
              },
            }),
          label,
        ).toThrow(/symlink/i);
        expect(gitCalls, `${label}: 0 git calls`).toBe(0);
        expect(readdirSync(outside), `${label}: 0 directories created in outside target`).toEqual([]);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1 C8: bounded Git timeout terminates hung git cleanly within budget and leaves 0 published or .tmp residue", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r5-05-gittimeout-"));
    const dataDir = join(tmp, "data");
    const slowBinDir = join(tmp, "slow-bin");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(slowBinDir, { recursive: true });

    const slowGit = join(slowBinDir, "git");
    writeFileSync(slowGit, `#!/bin/sh\nsleep 8\n`);
    chmodSync(slowGit, 0o755);

    try {
      const t0 = Date.now();
      let caught: unknown;
      try {
        resetFixture("shop", "off-by-one", {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          dataDir,
          gitBin: slowGit,
          gitTimeoutMs: 250,
          totalBudgetMs: 700,
        } as Record<string, unknown> as Parameters<typeof resetFixture>[2]);
      } catch (err) {
        caught = err;
      }
      const elapsed = Date.now() - t0;

      expect(caught).toBeInstanceOf(Error);
      expect(elapsed, "hung git must be aborted promptly by timeout, not wait 8s").toBeLessThan(3_500);
      expect((caught as Error).message).toMatch(/ETIMEDOUT|timed? ?out|signal|SIGTERM|SIGKILL|budget/i);

      const scenarioWorkRoot = join(dataDir, "fixtures-work", "shop", "off-by-one");
      if (existsSync(scenarioWorkRoot)) {
        expect(readdirSync(scenarioWorkRoot)).toEqual([]);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
