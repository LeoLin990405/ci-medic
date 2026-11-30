// R33-05: --prepare-only (and every pinned-cwd publish) pins the parent dirfd first, opens the
// lock relative to it, records the held-lock inode BEFORE verifying, and treats a missing or
// changed lock entry as a hard mismatch. A second publisher must never acquire a different inode.
import { existsSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { publishUtf8ViaPinnedCwd } from "../../../src/intake/application/pinned-cwd-publish.js";

describe("R33-05 pinned-cwd prepare-only lock identity", () => {
  it("fails closed when the lock entry disappears after it was recorded", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r33-05-prep-"));
    try {
      const out = join(parent, "prepared.json");
      const lock = join(parent, ".publish-lock-prepared.json");
      expect(() =>
        publishUtf8ViaPinnedCwd(parent, out, ".stage-r33-05", "{}\n", 0o600, {
          afterLockRecordedForTest: () => {
            unlinkSync(lock);
          },
        }),
      ).toThrow(/lock/i);
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  }, 20_000);

  it("excludes a second publisher while the first holds the lock inode", () => {
    const parent = mkdtempSync(join(tmpdir(), "cimedic-r33-05-busy-"));
    try {
      const out = join(parent, "prepared.json");
      let busy = false;
      publishUtf8ViaPinnedCwd(parent, out, ".stage-r33-05-busy", "ONE\n", 0o600, {
        afterLockRecordedForTest: () => {
          try {
            publishUtf8ViaPinnedCwd(parent, out, ".stage-r33-05-busy2", "TWO\n", 0o600);
          } catch (err) {
            busy = /busy/i.test(err instanceof Error ? err.message : String(err));
          }
        },
      });
      expect(busy, "the second publisher must fail busy while the first holds the flock").toBe(true);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  }, 20_000);
});
