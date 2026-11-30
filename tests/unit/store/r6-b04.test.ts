// A directory swap after the last anchor check must not reach another tree.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = "aaaaaaa!";

function blobs(root: string): void {
  mkdirSync(join(root, "blobs"), { recursive: true });
  chmodSync(join(root, "blobs"), 0o700);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function swap(prefix: string, saved: string, outside: string): void {
  renameSync(prefix, saved);
  renameSync(outside, prefix);
}

interface Disk {
  remove(sha: string): void;
  read(sha: string): Uint8Array | null;
  stage(bytes: Uint8Array): { sha256: string };
  publish(sha: string): Promise<void>;
}

async function open(root: string, hooks: { afterBlobAnchorCheck?: () => void }): Promise<Disk> {
  const DiskArtifacts = await importOrFail<new (root: string, hostId?: string, hooks?: { afterBlobAnchorCheck?: () => void }) => Disk>(
    "src/infra/store/postgres/disk.ts",
    "DiskArtifacts",
  );
  return new DiskArtifacts(root, "host-a", hooks);
}

it("R6-04 a swap after the anchor check does not read the planted file", async () => {
  const root = tmp("read-late");
  blobs(root);
  const body = "real-blob";
  const sha = sha256(body);
  const prefix = join(root, "blobs", sha.slice(0, 2));
  const saved = join(root, "blobs", `${sha.slice(0, 2)}.held`);
  const outside = tmp("read-late-out");
  mkdirSync(prefix, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(prefix, sha), body);
  writeFileSync(join(outside, sha), "secret");
  let armed = false;
  const disk = await open(root, {
    afterBlobAnchorCheck() {
      if (!armed) return;
      armed = false;
      swap(prefix, saved, outside);
    },
  });
  armed = true;
  expect(() => disk.read(sha)).toThrow(expect.objectContaining({ name: "StoreUnavailable" }));
  expect(readFileSync(join(prefix, sha), "utf8")).toBe("secret");
  expect(readFileSync(join(saved, sha), "utf8")).toBe(body);
});

it("R6-04 a swap after the anchor check does not publish into the planted tree", async () => {
  const root = tmp("publish-late");
  blobs(root);
  const sha = sha256(BODY);
  const prefix = join(root, "blobs", sha.slice(0, 2));
  const saved = join(root, "blobs", `${sha.slice(0, 2)}.held`);
  const outside = tmp("publish-late-out");
  mkdirSync(prefix, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, sha), "secret");
  let armed = false;
  const disk = await open(root, {
    afterBlobAnchorCheck() {
      if (!armed) return;
      armed = false;
      swap(prefix, saved, outside);
    },
  });
  disk.stage(new TextEncoder().encode(BODY));
  armed = true;
  await expect(disk.publish(sha)).rejects.toMatchObject({ name: "StoreUnavailable" });
  expect(readFileSync(join(prefix, sha), "utf8")).toBe("secret");
});

it("R6-04 a swap after the anchor check does not remove the planted file", async () => {
  const root = tmp("remove-late");
  blobs(root);
  const sha = "ab".repeat(32);
  const prefix = join(root, "blobs", sha.slice(0, 2));
  const saved = join(root, "blobs", `${sha.slice(0, 2)}.held`);
  const outside = tmp("remove-late-out");
  mkdirSync(prefix, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(prefix, sha), "real");
  writeFileSync(join(outside, sha), "secret");
  let armed = false;
  const disk = await open(root, {
    afterBlobAnchorCheck() {
      if (!armed) return;
      armed = false;
      swap(prefix, saved, outside);
    },
  });
  armed = true;
  expect(() => disk.remove(sha)).toThrow(expect.objectContaining({ name: "StoreUnavailable" }));
  expect(readFileSync(join(prefix, sha), "utf8")).toBe("secret");
  expect(readFileSync(join(saved, sha), "utf8")).toBe("real");
});

it("R6-04 a swap after the anchor check does not sweep the planted tree", async () => {
  const root = tmp("sweep-late");
  blobs(root);
  const sha = "cd".repeat(32);
  const prefix = join(root, "blobs", sha.slice(0, 2));
  const saved = join(root, "blobs", `${sha.slice(0, 2)}.held`);
  const outside = tmp("sweep-late-out");
  const leaf = ".tmp-host-a-999999-deadbeef-abcd";
  mkdirSync(prefix, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(prefix, leaf), "real");
  writeFileSync(join(outside, leaf), "secret");
  let armed = false;
  const disk = await open(root, {
    afterBlobAnchorCheck() {
      if (!armed) return;
      armed = false;
      swap(prefix, saved, outside);
    },
  });
  armed = true;
  expect(() => disk.read(sha)).toThrow(expect.objectContaining({ name: "StoreUnavailable" }));
  expect(readFileSync(join(prefix, leaf), "utf8")).toBe("secret");
  expect(readFileSync(join(saved, leaf), "utf8")).toBe("real");
});
