// A prefix directory swapped after its identity check must not be used.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

it("R4-02 a swapped prefix aborts before the blob operation", async () => {
  const DiskArtifacts = await importOrFail<new (
    root: string,
    hostId?: string,
    hooks?: { beforeBlobMutate?: () => void },
  ) => { remove(sha: string): void }>("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  const root = tmp("swap");
  const outside = tmp("swap-out");
  const sha = "ab".repeat(32);
  const blobs = join(root, "blobs");
  const prefix = join(blobs, sha.slice(0, 2));
  const saved = join(blobs, `${sha.slice(0, 2)}.held`);
  mkdirSync(prefix, { recursive: true });
  chmodSync(blobs, 0o700);
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, sha), "secret");
  const disk = new DiskArtifacts(root, "host-a", {
    beforeBlobMutate() {
      renameSync(prefix, saved);
      renameSync(outside, prefix);
    },
  });
  expect(() => disk.remove(sha)).toThrow(expect.objectContaining({ name: "StoreUnavailable" }));
  expect(readFileSync(join(prefix, sha), "utf8")).toBe("secret");
});
