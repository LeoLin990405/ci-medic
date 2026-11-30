// R23-02: external candidate --out must validate full ancestor chain and fail closed on upper symlinks.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { writeStaticFixturesLock } from "../../../src/intake/application/fixtures-lock.js";
import { REPO_ROOT } from "../../helpers/repo.js";

describe("R23-02 fixtures-lock external --out full-ancestor validation", () => {
  it("A2 #2: upper ancestor symlink redirects mkdir/publish with 0 files created in sentinel", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r23-02-ext-"));
    try {
      const sentinel = join(tmp, "sentinel");
      mkdirSync(sentinel);
      const upper = join(tmp, "upper");
      mkdirSync(upper);
      const link = join(upper, "redirect");
      symlinkSync(sentinel, link);
      const outPath = join(link, "nested", "TRUSTED.lock.candidate");
      expect(() =>
        writeStaticFixturesLock({
          repoRoot: resolve(REPO_ROOT),
          fixturesRoot: join(REPO_ROOT, "fixtures"),
          outPath,
        }),
      ).toThrow();
      expect(readdirSync(sentinel)).toEqual([]);
      expect(!existsSync(join(sentinel, "nested")) || readdirSync(join(sentinel, "nested")).length === 0).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});