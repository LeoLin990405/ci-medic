// R21-04: a warm publish must not mutate the process working directory, the
// readback must refuse a leaf larger than the artifact cap before allocating,
// and the install must publish the bytes that were hashed. A later rewrite of
// the temp name, or a parent swap at the final boundary, must not replace or
// escape the verified evidence.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r21-04-body");
const MUTATED = new TextEncoder().encode("r21-04-MUT!!");
const SHA = createHash("sha256").update(BODY).digest("hex");
const PREFIX = SHA.slice(0, 2);
const TOO_BIG = Number.MAX_SAFE_INTEGER;

const control = vi.hoisted(() => ({
  inflate: false,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("node:fs");
  const fstatImpl = actual.fstatSync;
  return {
    ...actual,
    fstatSync: (...args: Parameters<typeof fstatImpl>): ReturnType<typeof fstatImpl> => {
      const info = fstatImpl(...args);
      if (control.inflate && info.isFile()) {
        control.inflate = false;
        return new Proxy(info, {
          get(target, prop, receiver) {
            if (prop === "size") return TOO_BIG;
            const value = Reflect.get(target, prop, receiver) as unknown;
            return typeof value === "function" ? (value as (...inner: unknown[]) => unknown).bind(target) : value;
          },
        }) as ReturnType<typeof fstatImpl>;
      }
      return info;
    },
    fstat: (fd: number, callback: (error: Error | null, info?: ReturnType<typeof fstatImpl>) => void) => {
      try {
        const info = fstatImpl(fd);
        if (control.inflate && info.isFile()) {
          control.inflate = false;
          callback(null, new Proxy(info, {
            get(target, prop, receiver) {
              if (prop === "size") return TOO_BIG;
              const value = Reflect.get(target, prop, receiver) as unknown;
              return typeof value === "function" ? (value as (...inner: unknown[]) => unknown).bind(target) : value;
            },
          }) as ReturnType<typeof fstatImpl>);
          return;
        }
        callback(null, info);
      } catch (error) {
        callback(error as Error);
      }
    },
  };
});

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
  readAsync(sha: string): Promise<Uint8Array | null>;
}

async function openDisk(dir: string, hooks?: { beforeFinalInstall?: () => void }): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: { beforeFinalInstall?: () => void }) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(dir, "host-a", hooks);
}

function warmRoot(label: string): string {
  const root = tmp(label);
  const prefixDir = join(root, "blobs", PREFIX);
  mkdirSync(prefixDir, { recursive: true, mode: 0o700 });
  chmodSync(join(root, "blobs"), 0o700);
  chmodSync(prefixDir, 0o700);
  return root;
}

function tempLeaf(root: string): string {
  const prefixDir = join(root, "blobs", PREFIX);
  const name = readdirSync(prefixDir).find((entry) => entry.startsWith(".tmp-"));
  if (name === undefined) throw new Error("missing temp leaf");
  return join(prefixDir, name);
}

it("R21-04 two warm publishes do not change the process working directory", async () => {
  const rootA = warmRoot("r21-04-cwd-a");
  const rootB = warmRoot("r21-04-cwd-b");
  const diskA = await openDisk(rootA);
  const diskB = await openDisk(rootB);
  const cwd = process.cwd();
  const chdir = vi.spyOn(process, "chdir");
  try {
    const stagedA = await diskA.stageAsync(BODY);
    const stagedB = await diskB.stageAsync(BODY);
    await Promise.all([
      diskA.publishAsync(stagedA.sha256),
      diskB.publishAsync(stagedB.sha256),
    ]);
    expect(chdir).not.toHaveBeenCalled();
    expect(process.cwd()).toBe(cwd);
    expect(await diskA.readAsync(SHA)).toEqual(BODY);
    expect(await diskB.readAsync(SHA)).toEqual(BODY);
  } finally {
    chdir.mockRestore();
  }
});

it("R21-04 a readback larger than the artifact cap fails before allocation and keeps prior evidence", async () => {
  const root = warmRoot("r21-04-cap");
  const disk = await openDisk(root);
  const first = await disk.stageAsync(BODY);
  await disk.publishAsync(first.sha256);
  const staged = await disk.stageAsync(BODY);
  control.inflate = true;
  let thrown: unknown;
  try {
    await disk.publishAsync(staged.sha256);
  } catch (error) {
    thrown = error;
  } finally {
    control.inflate = false;
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect(await disk.readAsync(SHA)).toEqual(BODY);
});

it("R21-04 the final install publishes the hashed bytes, not a temp name rewritten at the boundary", async () => {
  const root = warmRoot("r21-04-bytes");
  let tempPath = "";
  let ran = false;
  const disk = await openDisk(root, {
    beforeFinalInstall() {
      if (tempPath === "") return;
      ran = true;
      writeFileSync(tempPath, MUTATED);
    },
  });
  const first = await disk.stageAsync(BODY);
  await disk.publishAsync(first.sha256);
  const staged = await disk.stageAsync(BODY);
  tempPath = tempLeaf(root);
  await disk.publishAsync(staged.sha256);
  expect(ran).toBe(true);
  expect(await disk.readAsync(SHA)).toEqual(BODY);
});

it("R21-04 a parent swap at the final boundary leaves prior evidence in place and writes nothing outside", async () => {
  const root = warmRoot("r21-04-swap");
  const blobs = join(root, "blobs");
  const external = join(root, "external");
  const parked = join(root, "blobs-parked");
  mkdirSync(external, { mode: 0o700 });
  chmodSync(external, 0o700);
  let armed = false;
  const disk = await openDisk(root, {
    beforeFinalInstall() {
      if (!armed) return;
      renameSync(blobs, parked);
      renameSync(external, blobs);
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
  expect(new Uint8Array(readFileSync(join(parked, PREFIX, SHA)))).toEqual(BODY);
  expect(existsSync(join(blobs, PREFIX, SHA))).toBe(false);
});
