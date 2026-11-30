// R23-05: GC keeps the cross-process lock across the final generation check and
// the unlink. A publisher that arrives after that check waits, and its new
// bytes are still there when GC finishes.
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r23-05-body");
const NEXT = new TextEncoder().encode("r23-05-next-generation");

interface GenerationHandle {
  dev: number;
  ino: number;
  close(): void;
}

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
  readAsync(sha: string): Promise<Uint8Array | null>;
  inspectGenerationAsync(sha: string): Promise<GenerationHandle | null>;
  removeGenerationAsync(sha: string, candidate: GenerationHandle | null): Promise<void>;
}

async function openDisk(dir: string, hooks?: { afterGenerationCheck?: () => void }): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: { afterGenerationCheck?: () => void }) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(dir, "host-a", hooks);
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

it("R23-05 a publisher waits out GC unlink and keeps the new artifact", async () => {
  const dir = dataDir("r23-05-overlap");
  const blobs = join(dir, "blobs");
  let waited = -1;
  let probe: Promise<void> = Promise.resolve();
  let publish: Promise<void> = Promise.resolve();
  let armed = false;
  const disk = await openDisk(dir, {
    afterGenerationCheck() {
      if (armed) return;
      armed = true;
      const info = lstatSync(blobs);
      probe = (async () => {
        const acquireBlobLock = await importOrFail<
          (dir: string, dev: number, ino: number, blockMs: number, budgetMs: number) => Promise<{ ok: boolean; busy: boolean }>
        >("src/infra/store/postgres/blob-lock.ts", "acquireBlobLock");
        const releaseBlobLock = await importOrFail<
          (dir: string, commit: boolean, budgetMs: number) => Promise<void>
        >("src/infra/store/postgres/blob-lock.ts", "releaseBlobLock");
        const started = Date.now();
        for (;;) {
          const taken = await acquireBlobLock(blobs, info.dev, info.ino, 0, 1_000);
          if (taken.ok) {
            waited = Date.now() - started;
            await releaseBlobLock(blobs, false, 1_000);
            return;
          }
          if (!taken.busy) throw new Error("blob lock failed instead of waiting");
          if (Date.now() - started > 2_000) throw new Error("blob lock wait exceeded 2s");
        }
      })();
      publish = disk2.publishAsync(stagedNext.sha256);
    },
  });
  const disk2 = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const stagedNext = await disk2.stageAsync(NEXT);
  const handle = await disk.inspectGenerationAsync(staged.sha256);
  expect(handle).not.toBeNull();
  process.env["C2_OFFLOOP_UNLINK_STALL_MS"] = "300";
  try {
    await disk.removeGenerationAsync(staged.sha256, handle);
    await probe;
    await publish;
    expect(armed, "GC did not reach the generation check").toBe(true);
    expect(waited, "the publisher's lock acquire did not wait out the unlink").toBeGreaterThanOrEqual(250);
    expect(await disk2.readAsync(stagedNext.sha256)).toEqual(NEXT);
    expect(await disk.readAsync(staged.sha256)).toBeNull();
  } finally {
    delete process.env["C2_OFFLOOP_UNLINK_STALL_MS"];
  }
}, 20_000);
