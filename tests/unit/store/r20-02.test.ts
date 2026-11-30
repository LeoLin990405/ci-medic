// R20-02: a shard/prefix directory must be created anchored to the verified
// parent directory handle, so a concurrent same-UID swap of the parent between
// verification and mkdir cannot create a directory outside the verified data
// root. The old code verified the parent fd, restored the cwd, then called an
// async mkdir on an absolute path, so a swap in that window landed the new
// directory in the swapped parent.
import { existsSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
}

async function openDisk(dir: string, hooks?: { beforeChildMkdir?: () => void }): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: { beforeChildMkdir?: () => void }) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(dir, "host-a", hooks);
}

it("R20-02 a parent swap between verification and mkdir creates no directory outside the verified root", async () => {
  const dataRoot = tmp("r20-02-swap");
  const blobs = join(dataRoot, "blobs");
  const decoy = join(dataRoot, "decoy");
  mkdirSync(blobs, { recursive: true, mode: 0o700 });
  mkdirSync(decoy, { recursive: true, mode: 0o700 });
  let swapped = false;
  const disk = await openDisk(dataRoot, {
    // Barrier: the parent is verified and the cwd restored, then a concurrent
    // same-UID process swaps it for a different directory before the child is
    // created.
    beforeChildMkdir() {
      if (swapped) return;
      swapped = true;
      renameSync(blobs, join(dataRoot, "blobs-orig"));
      renameSync(decoy, blobs);
    },
  });
  // A cold body forces ensurePrivateChildAsync to create its prefix directory
  // under the (about to be swapped) blobs root.
  let thrown: unknown;
  try {
    await disk.stageAsync(new TextEncoder().encode("r20-02-swap-body"));
  } catch (error) {
    thrown = error;
  }
  // The creation is refused, and nothing landed inside the swapped target.
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect(readdirSync(blobs)).toEqual([]);
  // The verified parent itself was preserved under its original name.
  expect(existsSync(join(dataRoot, "blobs-orig"))).toBe(true);
}, 20_000);
