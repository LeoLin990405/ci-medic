// Real directory boundaries for blob files. No database.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

interface Disk {
  put(bytes: Uint8Array): { sha256: string; bytes: number } | Promise<{ sha256: string; bytes: number }>;
  read(sha: string): Uint8Array | null;
}

async function attempt(fn: () => unknown): Promise<unknown> {
  return await fn();
}

async function open(dataDir: string): Promise<Disk> {
  const DiskArtifacts = await importOrFail<new (root: string) => Disk>("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(dataDir);
}

function shaOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function blobFile(dataDir: string, sha: string): string {
  return join(dataDir, "blobs", sha.slice(0, 2), sha);
}

it("C2-ART-01 blobs stay under a private 0700 directory owned by this user", async () => {
  const dataDir = tmp("b02-root");
  const disk = await open(dataDir);
  const text = "hello";
  const sha = shaOf(text);
  await attempt(() => disk.put(new TextEncoder().encode(text)));
  const root = join(dataDir, "blobs");
  const info = lstatSync(root) as { mode: number; uid?: number; isSymbolicLink(): boolean; isDirectory(): boolean };
  expect(info.isSymbolicLink()).toBe(false);
  expect(info.isDirectory()).toBe(true);
  expect(info.mode & 0o777).toBe(0o700);
  const uid = (process as { getuid?: () => number }).getuid?.();
  if (uid !== undefined && info.uid !== undefined) expect(info.uid).toBe(uid);
  expect(existsSync(blobFile(dataDir, sha))).toBe(true);
  expect(existsSync(join(dataDir, sha.slice(0, 2), sha.slice(2, 4), sha))).toBe(false);
  expect(readFileSync(blobFile(dataDir, sha), "utf8")).toBe(text);
});

it("C2-ART-02 a wide blobs directory is refused with exit 78", async () => {
  const dataDir = tmp("b02-wide");
  mkdirSync(join(dataDir, "blobs"), { recursive: true });
  chmodSync(join(dataDir, "blobs"), 0o777);
  const disk = await open(dataDir);
  await expect(attempt(() => disk.put(new TextEncoder().encode("hello")))).rejects.toMatchObject({
    message: "blobs directory permissions too wide",
    exitCode: 78,
  });
  expect(existsSync(join(dataDir, shaOf("hello").slice(0, 2)))).toBe(false);
});

it("C2-ART-02 a parent symlink is not followed", async () => {
  const dataDir = tmp("b02-link");
  const outside = tmp("b02-outside");
  const text = "hello";
  const sha = shaOf(text);
  mkdirSync(join(dataDir, "blobs"), { recursive: true });
  chmodSync(join(dataDir, "blobs"), 0o700);
  symlinkSync(outside, join(dataDir, "blobs", sha.slice(0, 2)));
  const disk = await open(dataDir);
  await expect(attempt(() => disk.put(new TextEncoder().encode(text)))).rejects.toMatchObject({ name: "ArtifactCorrupt" });
  expect(readdirSync(outside)).toEqual([]);

  const linkedRoot = tmp("b02-linked-root");
  const real = tmp("b02-real-root");
  symlinkSync(real, join(linkedRoot, "data"));
  const through = await open(join(linkedRoot, "data"));
  await expect(attempt(() => through.put(new TextEncoder().encode(text)))).rejects.toMatchObject({ name: "ArtifactCorrupt" });
  expect(existsSync(join(real, "blobs", sha.slice(0, 2), sha))).toBe(false);
});

it("C2-ART-03 a corrupt file is rewritten and a fixed .tmp name does not block the next put", async () => {
  const dataDir = tmp("b02-heal");
  const text = "hello";
  const sha = shaOf(text);
  const file = blobFile(dataDir, sha);
  mkdirSync(join(dataDir, "blobs", sha.slice(0, 2)), { recursive: true });
  chmodSync(join(dataDir, "blobs"), 0o700);
  writeFileSync(file, "corrupt");
  writeFileSync(`${file}.tmp`, "blocker");
  const disk = await open(dataDir);
  await attempt(() => disk.put(new TextEncoder().encode(text)));
  expect(readFileSync(file, "utf8")).toBe(text);
  expect(disk.read(sha)).toEqual(new TextEncoder().encode(text));
  const names = readdirSync(join(dataDir, "blobs", sha.slice(0, 2)));
  expect(names.some((name) => name.endsWith(".tmp"))).toBe(false);
  expect(names.some((name) => name.startsWith(".tmp-"))).toBe(false);
});

it("C2-ART-03 a dead host temp is removed and a live temp is kept", async () => {
  const dataDir = tmp("b02-tmp");
  mkdirSync(join(dataDir, "blobs", "zz"), { recursive: true });
  chmodSync(join(dataDir, "blobs"), 0o700);
  const dead = join(dataDir, "blobs", "zz", ".tmp-host-999999-dead");
  const live = join(dataDir, "blobs", "zz", `.tmp-host-${process.pid}-live`);
  const other = join(dataDir, "blobs", "zz", ".tmp-hb-999999-dead");
  writeFileSync(dead, "dead");
  writeFileSync(live, "live");
  writeFileSync(other, "other");
  const disk = await open(dataDir);
  await attempt(() => disk.put(new TextEncoder().encode("sweep")));
  expect(existsSync(dead)).toBe(false);
  expect(existsSync(live)).toBe(true);
  expect(existsSync(other)).toBe(true);
});
