// R22-02: the publication child must not install a staged file that was swapped
// or rewritten between the write and the atomic rename. The blob that was
// already published stays in place and still matches its SHA-256.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r22-02-body");
const MUTATED = new TextEncoder().encode("r22-02-MUTATED-BYTES");
const SHA = createHash("sha256").update(BODY).digest("hex");
const PREFIX = SHA.slice(0, 2);

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
  readAsync(sha: string): Promise<Uint8Array | null>;
}

async function openDisk(dir: string, hooks?: { beforeStagedCommit?: () => void }): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: { beforeStagedCommit?: () => void }) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(dir, "host-a", hooks);
}

function warmRoot(label: string): string {
  const root = tmp(label);
  const prefixDir = join(root, "blobs", PREFIX);
  mkdirSync(prefixDir, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  chmodSync(join(root, "blobs"), 0o700);
  chmodSync(prefixDir, 0o700);
  return root;
}

it("R22-02 a swapped staged temp at the child install boundary is rejected and the published blob still matches SHA-256", async () => {
  const root = warmRoot("r22-02-swap");
  const prefixDir = join(root, "blobs", PREFIX);
  let ran = false;
  let armed = false;
  const disk = await openDisk(root, {
    beforeStagedCommit() {
      if (!armed) return;
      ran = true;
      // Mutate every staging leaf. A leftover `.stg-*` must not let the active
      // candidate escape the inode check (R22-02).
      for (const stage of readdirSync(prefixDir).filter((name) => name.startsWith(".stg-"))) {
        for (const leaf of readdirSync(join(prefixDir, stage)).filter((name) => name.startsWith(".tmp-"))) {
          const path = join(prefixDir, stage, leaf);
          unlinkSync(path);
          writeFileSync(path, MUTATED);
        }
      }
    },
  });
  const first = await disk.stageAsync(BODY);
  await disk.publishAsync(first.sha256);
  armed = true;
  const staged = await disk.stageAsync(BODY);
  let thrown: unknown;
  try {
    await disk.publishAsync(staged.sha256);
  } catch (error) {
    thrown = error;
  }
  expect(ran, "the child install boundary did not pause").toBe(true);
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  const published = readFileSync(join(prefixDir, SHA));
  expect(createHash("sha256").update(published).digest("hex")).toBe(SHA);
  expect(new Uint8Array(published)).toEqual(BODY);
  expect(new Uint8Array(published)).not.toEqual(MUTATED);
  expect(await disk.readAsync(SHA)).toEqual(BODY);
});
