// R29-01: the publish install and the `.rd-*` read/cleanup are bound to
// verified directory handles. A final-boundary swap of `.pub-*`, of the shard
// parent, or of a `.rd-*` intermediate must never overwrite an existing SHA
// evidence file and must never delete a file inside a symlink target.
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r29-01-body");
const MUTATED = new TextEncoder().encode("r29-01-mutated");
const EXTERNAL = new TextEncoder().encode("r29-01-external");

interface Hooks {
  beforePinnedSyscall?: () => void | Promise<void>;
  beforeReadSyscall?: () => void | Promise<void>;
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

function pubDirs(blobs: string): string[] {
  return readdirSync(blobs).filter((name) => name.startsWith(".pub-"));
}

function rdDirs(blobs: string): string[] {
  return readdirSync(blobs).filter((name) => name.startsWith(".rd-"));
}

function outsideFile(root: string, name = "outside"): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

it("R29-01 a final .pub-* swap cannot overwrite an existing valid SHA file", async () => {
  const root = dataDir("r29-01-pub-overwrite");
  const blobs = join(root, "blobs");
  let swap = false;
  let moved = "";
  const disk = await openDisk(root, {
    async beforePinnedSyscall() {
      if (!swap) return;
      const pub = pubDirs(blobs)[0];
      if (pub === undefined) throw new Error("publish never exposed a .pub-* directory");
      // Move the helper-owned source link aside and put a same-named file with
      // different bytes in its place. A path rename over the canonical SHA
      // would publish these bytes and destroy readable evidence.
      moved = join(root, `moved-${pub}`);
      renameSync(join(blobs, pub), moved);
      mkdirSync(join(blobs, pub), { mode: 0o700 });
      const name = readdirSync(moved)[0];
      if (name === undefined) throw new Error("the swapped .pub-* directory was empty");
      writeFileSync(join(blobs, pub, name), MUTATED, { mode: 0o400 });
    },
  });
  const first = await disk.stageAsync(BODY);
  await disk.publishAsync(first.sha256);
  swap = true;
  const second = await disk.stageAsync(BODY);
  let thrown: unknown;
  try {
    await disk.publishAsync(second.sha256);
  } catch (error) {
    thrown = error;
  }
  // Failure or reuse is fine; the canonical file must still be the verified
  // bytes. The old absolute rename replaced it with MUTATED.
  expect(new Uint8Array(readFileSync(join(blobs, first.sha256.slice(0, 2), first.sha256)))).toEqual(BODY);
  expect(await disk.readAsync(first.sha256)).toEqual(BODY);
  if (thrown !== undefined) expect((thrown as { name?: string }).name).toBe("StoreUnavailable");
}, 20_000);

it("R29-01 a final .pub-* symlink swap never moves a file out of its target", async () => {
  const root = dataDir("r29-01-pub-symlink");
  const blobs = join(root, "blobs");
  const outside = outsideFile(root);
  let swap = false;
  const disk = await openDisk(root, {
    async beforePinnedSyscall() {
      if (!swap) return;
      const pub = pubDirs(blobs)[0];
      if (pub === undefined) throw new Error("publish never exposed a .pub-* directory");
      const name = readdirSync(join(blobs, pub))[0];
      if (name === undefined) throw new Error("the helper-owned .pub-* directory was empty");
      writeFileSync(join(outside, name), EXTERNAL, { mode: 0o400 });
      renameSync(join(blobs, pub), join(root, `moved-${pub}`));
      symlinkSync(outside, join(blobs, pub));
    },
  });
  const staged = await disk.stageAsync(BODY);
  swap = true;
  let thrown: unknown;
  try {
    await disk.publishAsync(staged.sha256);
  } catch (error) {
    thrown = error;
  }
  const target = join(outside, staged.sha256);
  expect(existsSync(target), "the external file named by the symlink target was moved or deleted").toBe(true);
  expect(new Uint8Array(readFileSync(target))).toEqual(EXTERNAL);
  // Nothing from the external directory may become readable evidence.
  expect(await disk.readAsync(staged.sha256).catch(() => null)).not.toEqual(EXTERNAL);
  if (thrown !== undefined) expect((thrown as { name?: string }).name).toBe("StoreUnavailable");
}, 20_000);

it("R29-01 a .rd-* intermediate symlink swap leaves the external file untouched", async () => {
  const root = dataDir("r29-01-rd-symlink");
  const blobs = join(root, "blobs");
  const outside = outsideFile(root);
  const disk = await openDisk(root);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  let swap = false;
  const reading = await openDisk(root, {
    async beforeReadSyscall() {
      if (!swap) return;
      const rd = rdDirs(blobs)[0];
      if (rd === undefined) throw new Error("read never exposed a .rd-* directory");
      writeFileSync(join(outside, staged.sha256), EXTERNAL, { mode: 0o400 });
      renameSync(join(blobs, rd), join(root, `moved-${rd}`));
      symlinkSync(outside, join(blobs, rd));
    },
  });
  swap = true;
  let thrown: unknown;
  try {
    await reading.readAsync(staged.sha256);
  } catch (error) {
    thrown = error;
  }
  expect(existsSync(join(outside, staged.sha256)), "cleanup followed .rd-* into the symlink target and deleted its file").toBe(true);
  expect(new Uint8Array(readFileSync(join(outside, staged.sha256)))).toEqual(EXTERNAL);
  expect((thrown as { name?: string } | undefined)?.name).toBe("ArtifactCorrupt");
}, 20_000);

it("R29-01 a fixed .rd-* creation collision is refused without following the existing entry", async () => {
  const root = dataDir("r29-01-rd-collision");
  const blobs = join(root, "blobs");
  const outside = outsideFile(root);
  const disk = await openDisk(root);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const fixed = `.rd-${process.pid}-fixedcollision`;
  writeFileSync(join(outside, staged.sha256), EXTERNAL, { mode: 0o400 });
  symlinkSync(outside, join(blobs, fixed));
  process.env["C2_OFFLOOP_RD_FIXED"] = fixed;
  let outcome: { bytes: Uint8Array | null; name: string };
  try {
    outcome = await disk.readAsync(staged.sha256).then(
      (bytes) => ({ bytes, name: "" }),
      (error: unknown) => ({ bytes: null, name: (error as { name?: string }).name ?? "unknown" }),
    );
  } finally {
    delete process.env["C2_OFFLOOP_RD_FIXED"];
  }
  expect(outcome.name, "a pre-existing .rd-* name was reused instead of refused").not.toBe("");
  expect(existsSync(join(outside, staged.sha256)), "the colliding symlink target was followed and modified").toBe(true);
  expect(new Uint8Array(readFileSync(join(outside, staged.sha256)))).toEqual(EXTERNAL);
}, 20_000);

it("R29-01 a successful publish leaves no .pub-* or .rd-* residue", async () => {
  const root = dataDir("r29-01-residue");
  const blobs = join(root, "blobs");
  const disk = await openDisk(root);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  expect(await disk.readAsync(staged.sha256)).toEqual(BODY);
  expect(pubDirs(blobs)).toEqual([]);
  expect(rdDirs(blobs)).toEqual([]);
  expect(lstatSync(join(blobs, staged.sha256.slice(0, 2), staged.sha256)).isFile()).toBe(true);
}, 20_000);
