// R30-01: publish/read `.pub-*` and `.rd-*` operations must run on the
// verified directory handle, and cleanup may remove only objects this call
// created. A pre-existing empty `.rd-*` collision survives a failed read, and a
// shard swapped at the final syscall cannot receive a file outside the verified
// inode.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r30-01-body");
const OTHER = new TextEncoder().encode("r30-01-other");
const OTHER_SHA = createHash("sha256").update(OTHER).digest("hex");

interface Hooks {
  beforePinnedSyscall?: () => void | Promise<void>;
}

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
  readAsync(sha: string): Promise<Uint8Array | null>;
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

async function openDisk(dir: string, hooks?: Hooks): Promise<Disk> {
  const DiskArtifacts = await importOrFail<new (dir: string, hostId?: string, hooks?: Hooks) => Disk>(
    "src/infra/store/postgres/disk.ts",
    "DiskArtifacts",
  );
  return new DiskArtifacts(dir, "host-a", hooks as never);
}

it("R30-01 a pre-existing empty .rd-* collision is not removed by a failed read", async () => {
  const root = dataDir("r30-01-rd-collision");
  const blobs = join(root, "blobs");
  const disk = await openDisk(root);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const fixed = `.rd-${process.pid}-r30empty`;
  mkdirSync(join(blobs, fixed), { mode: 0o700 });
  expect(readdirSync(join(blobs, fixed))).toEqual([]);
  process.env["C2_OFFLOOP_RD_FIXED"] = fixed;
  let thrown: unknown;
  try {
    await disk.readAsync(staged.sha256).catch((error: unknown) => { thrown = error; });
  } finally {
    delete process.env["C2_OFFLOOP_RD_FIXED"];
  }
  expect(thrown, "a colliding .rd-* name was reused instead of refused").toBeDefined();
  expect(existsSync(join(blobs, fixed)), "the pre-existing empty .rd-* collision was deleted").toBe(true);
  expect(lstatSync(join(blobs, fixed)).isDirectory()).toBe(true);
  expect(readdirSync(join(blobs, fixed))).toEqual([]);
}, 20_000);

it("R30-01 a shard swapped at the final syscall receives no file outside the verified inode", async () => {
  const root = dataDir("r30-01-shard-swap");
  const blobs = join(root, "blobs");
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o755 });
  writeFileSync(join(outside, "sentinel"), "secret", { mode: 0o644 });
  let arm = false;
  let paused = false;
  const disk = await openDisk(root, {
    async beforePinnedSyscall() {
      if (!arm) return;
      paused = true;
      const prefix = join(blobs, OTHER_SHA.slice(0, 2));
      renameSync(prefix, `${prefix}.aside`);
      symlinkSync(outside, prefix);
    },
  });
  const first = await disk.stageAsync(BODY);
  await disk.publishAsync(first.sha256);
  const staged = await disk.stageAsync(OTHER);
  arm = true;
  let thrown: unknown;
  try {
    await disk.publishAsync(staged.sha256).catch((error: unknown) => { thrown = error; });
  } finally {
    arm = false;
  }
  expect(paused, "publish did not pause between the final check and the syscall").toBe(true);
  expect(existsSync(join(outside, OTHER_SHA)), "the swapped shard received a file outside the verified inode").toBe(false);
  expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("secret");
  expect(await disk.readAsync(first.sha256), "the existing canonical SHA was disturbed").toEqual(BODY);
  if (thrown !== undefined) {
    expect(["StoreUnavailable", "ArtifactCorrupt"]).toContain((thrown as { name?: string }).name);
  }
}, 20_000);
