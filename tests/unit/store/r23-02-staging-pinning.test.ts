// R23-02: staging has to stay inside the pinned blob directory. A symlink planted
// in place of `.stg-*` must not receive chmod or a write, a candidate swapped
// after verification must not replace a published blob, and a short write must
// not leave the staging directory behind.
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r23-02-body");
const MUTATED = new TextEncoder().encode("r23-02-MUTATED-BYTES");
const SHA = createHash("sha256").update(BODY).digest("hex");
const PREFIX = SHA.slice(0, 2);

interface DiskHooks {
  afterStageMkdir?: () => void | Promise<void>;
  beforeFinalRename?: () => void | Promise<void>;
}

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
  readAsync(sha: string): Promise<Uint8Array | null>;
}

async function openDisk(dir: string, hooks?: DiskHooks): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: DiskHooks) => Disk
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

function stageName(prefixDir: string): string {
  const stage = readdirSync(prefixDir).find((name) => name.startsWith(".stg-"));
  if (stage === undefined) throw new Error("missing staging directory");
  return stage;
}

it("R23-02 swapping the staging directory for a symlink does not chmod or write outside the data root", async () => {
  const root = warmRoot("r23-02-symlink");
  const prefixDir = join(root, "blobs", PREFIX);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o755 });
  writeFileSync(join(outside, "sentinel"), "secret", { mode: 0o644 });
  chmodSync(outside, 0o755);
  const modeBefore = lstatSync(outside).mode & 0o777;
  let swapped = false;
  const disk = await openDisk(root, {
    afterStageMkdir() {
      swapped = true;
      const stage = stageName(prefixDir);
      renameSync(join(prefixDir, stage), join(prefixDir, `${stage}.real`));
      symlinkSync(outside, join(prefixDir, stage));
    },
  });
  const staged = await disk.stageAsync(BODY);
  let thrown: unknown;
  try {
    await disk.publishAsync(staged.sha256);
  } catch (error) {
    thrown = error;
  }
  expect(swapped, "staging mkdir did not pause before chmod").toBe(true);
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect(lstatSync(outside).mode & 0o777, "chmod followed the staging symlink").toBe(modeBefore);
  expect(readdirSync(outside)).toEqual(["sentinel"]);
  expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("secret");
});

it("R23-02 swapping the candidate after verification does not replace the published blob", async () => {
  const root = warmRoot("r23-02-commit");
  const prefixDir = join(root, "blobs", PREFIX);
  let armed = false;
  const disk = await openDisk(root, {
    beforeFinalRename() {
      if (!armed) return;
      // Mutate every staging leaf so an orphan `.stg-*` cannot mask the swap.
      for (const stage of readdirSync(prefixDir).filter((name) => name.startsWith(".stg-"))) {
        for (const leaf of readdirSync(join(prefixDir, stage)).filter((name) => name.startsWith(".tmp-"))) {
          const path = join(prefixDir, stage, leaf);
          // Replace the directory entry the rename would publish. The still-open
          // descriptor keeps the verified bytes; this name must not be committed.
          renameSync(path, `${path}.aside`);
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
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  const published = readFileSync(join(prefixDir, SHA));
  expect(createHash("sha256").update(published).digest("hex")).toBe(SHA);
  expect(new Uint8Array(published)).toEqual(BODY);
  expect(new Uint8Array(published)).not.toEqual(MUTATED);
  expect(await disk.readAsync(SHA)).toEqual(BODY);
});

it("R23-02 a partial staging write removes the staging directory", async () => {
  const root = warmRoot("r23-02-short");
  const prefixDir = join(root, "blobs", PREFIX);
  const disk = await openDisk(root);
  const staged = await disk.stageAsync(BODY);
  process.env["C2_OFFLOOP_SHORT"] = "1";
  let thrown: unknown;
  try {
    await disk.publishAsync(staged.sha256);
  } catch (error) {
    thrown = error;
  } finally {
    delete process.env["C2_OFFLOOP_SHORT"];
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect(readdirSync(prefixDir).filter((name) => name.startsWith(".stg-"))).toEqual([]);
});
