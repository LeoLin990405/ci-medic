// R18-05 Canon TDD (A1 C4: C7-FIX-01 fixture boundary, D-7):
// `--static-only --sync-manifests` MUST refuse hardlinked manifests (`llink > 1`) fail-closed AND MUST NOT
// truncate manifests in place; same-dir atomic temp write with parent `(dev, ino)` verification preserves
// byte-identical external hardlink sentinel bytes when syncing valid manifests.
import {
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { removeReadOnlyTree, writeStaticFixturesLock } from "../../../src/intake/index.js";

const REPO_ROOT = resolve(process.cwd());

describe("R18-05 hardlink manifest refusal and atomic sync-manifests rewrite", () => {
  it("A1 C4: writeStaticFixturesLock syncManifestBaseCommits refuses hardlinked cimedic.json (nlink > 1)", () => {
    const repoCopy = mkdtempSync(join(tmpdir(), "cimedic-r18-05-hlink-refuse-"));
    try {
      cpSync(REPO_ROOT, repoCopy, {
        recursive: true,
        filter: (src) => {
          const b = src.split("/").pop() ?? "";
          return !["node_modules", ".git", "data", "runs"].includes(b);
        },
      });
      const manifest = join(repoCopy, "fixtures", "shop", "cimedic.json");
      const sentinel = join(repoCopy, "external-manifest-sentinel.json");
      writeFileSync(sentinel, readFileSync(manifest, "utf8"), { mode: 0o600 });
      unlinkSync(manifest);
      linkSync(sentinel, manifest);
      expect(lstatSync(manifest).nlink).toBe(2);
      expect(() =>
        writeStaticFixturesLock({
          repoRoot: repoCopy,
          syncManifestBaseCommits: true,
        }),
      ).toThrow(/hardlink|nlink|refused/i);
    } finally {
      removeReadOnlyTree(repoCopy);
    }
  }, 60_000);

  it("A1 C4: syncManifestBaseCommits preserves external hardlink sentinel bytes via same-dir atomic rewrite", () => {
    const repoCopy = mkdtempSync(join(tmpdir(), "cimedic-r18-05-sync-bytes-"));
    try {
      cpSync(REPO_ROOT, repoCopy, {
        recursive: true,
        filter: (src) => {
          const b = src.split("/").pop() ?? "";
          return !["node_modules", ".git", "data", "runs"].includes(b);
        },
      });
      const manifest = join(repoCopy, "fixtures", "shop", "cimedic.json");
      const beforeManifest = readFileSync(manifest, "utf8");
      const manifestInoBefore = statSync(manifest).ino;
      const sentinel = join(repoCopy, "external-sentinel-bytes.json");
      writeFileSync(sentinel, "SENTINEL_BYTES_MUST_SURVIVE\n", { mode: 0o600 });
      const outPath = join(repoCopy, "fixtures", "TRUSTED.lock.candidate");
      writeStaticFixturesLock({
        repoRoot: repoCopy,
        outPath,
        syncManifestBaseCommits: true,
      });
      expect(existsSync(outPath)).toBe(true);
      expect(readFileSync(sentinel, "utf8")).toBe("SENTINEL_BYTES_MUST_SURVIVE\n");
      expect(statSync(manifest).ino).not.toBe(statSync(sentinel).ino);
      expect(statSync(manifest).ino, "sync-manifests MUST replace manifest via atomic same-dir rewrite").not.toBe(
        manifestInoBefore,
      );
      expect(readFileSync(manifest, "utf8").length).toBeGreaterThanOrEqual(beforeManifest.length);
    } finally {
      removeReadOnlyTree(repoCopy);
    }
  }, 60_000);
});