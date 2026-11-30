// R15-02: generation handles must keep an open fd so a stale GC sees nlink 0 after
// inode reuse and does not unlink bytes a newer upload owns.
import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

interface Generation {
  dev: number;
  ino: number;
  fd?: number;
  close?: () => void;
}

interface Disk {
  put(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  read(sha: string): Uint8Array | null;
  inspectGeneration(sha: string): Generation | null;
  removeGeneration(sha: string, candidate: Generation | null): void;
}

type DiskCtor = new (root: string, hostId?: string) => Disk;

async function open(root: string): Promise<Disk> {
  const DiskArtifacts = await importOrFail<DiskCtor>("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(root, "host-a");
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function blobPath(root: string, sha: string): string {
  return join(root, "blobs", sha.slice(0, 2), sha);
}

it("R15-02 a stale GC with an open generation fd leaves bytes intact after inode reuse", async () => {
  const root = tmp("r15-02-reuse");
  const disk = await open(root);
  const bytes = new TextEncoder().encode("r15-02 inode reuse payload");
  const sha = sha256(bytes);
  await disk.put(bytes);
  const gen = disk.inspectGeneration(sha);
  if (gen === null || gen.fd === undefined) throw new Error("generation fd missing");
  const path = blobPath(root, sha);
  unlinkSync(path);
  await disk.put(bytes);
  expect(fstatSync(gen.fd).nlink).toBe(0);
  expect(lstatSync(path).ino).not.toBe(gen.ino);
  disk.removeGeneration(sha, gen);
  expect(disk.read(sha)).toEqual(bytes);
  try {
    gen.close?.();
  } catch {
    closeSync(gen.fd);
  }
});