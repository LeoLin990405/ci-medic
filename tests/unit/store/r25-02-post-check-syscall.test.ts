// R25-02: the swap barrier must sit between the last pin/check and the open or
// rename syscall. Host ensurePrivateChildAsync must not hold process.chdir
// across an await during concurrent cold mkdir.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r25-02-body-bytes");
const OTHER = new TextEncoder().encode("r25-02-other-payload");
const SHA = createHash("sha256").update(BODY).digest("hex");
const OTHER_SHA = createHash("sha256").update(OTHER).digest("hex");
const PREFIX = SHA.slice(0, 2);

interface PinHooks {
  beforePinnedSyscall?: () => void | Promise<void>;
  beforeReadSyscall?: () => void | Promise<void>;
  beforeChildMkdir?: () => void;
}

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
  readAsync(sha: string): Promise<Uint8Array | null>;
}

async function openDisk(dir: string, hooks?: PinHooks): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: PinHooks) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(dir, "host-a", hooks as never);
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

function findStage(root: string): { dir: string; name: string } {
  const blobs = join(root, "blobs");
  for (const prefix of readdirSync(blobs)) {
    if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
    const dir = join(blobs, prefix);
    const stage = readdirSync(dir).find((name) => name.startsWith(".stg-"));
    if (stage !== undefined) return { dir, name: stage };
  }
  throw new Error("missing staging directory");
}

it("R25-02 moving the stage after the final check and before rename writes nothing outside", async () => {
  const root = warmRoot("r25-02-rename");
  const prefixDir = join(root, "blobs", PREFIX);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o755 });
  writeFileSync(join(outside, "sentinel"), "secret", { mode: 0o644 });
  let arm = false;
  let paused = false;
  const disk = await openDisk(root, {
    async beforePinnedSyscall() {
      if (!arm) return;
      paused = true;
      const stage = findStage(root);
      renameSync(join(stage.dir, stage.name), join(outside, stage.name));
    },
  });
  const first = await disk.stageAsync(BODY);
  await disk.publishAsync(first.sha256);
  arm = true;
  const staged = await disk.stageAsync(OTHER);
  // Hard-link of the verified inode into the pin happens before the barrier, so
  // a stage swap cannot publish outside and the correct leaf is installed.
  await disk.publishAsync(staged.sha256);
  expect(paused, "commit did not pause between the final check and rename").toBe(true);
  expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("secret");
  expect(readdirSync(outside).filter((name) => name === SHA || name === OTHER_SHA)).toEqual([]);
  expect(new Uint8Array(readFileSync(join(prefixDir, SHA)))).toEqual(BODY);
  expect(await disk.readAsync(SHA)).toEqual(BODY);
  expect(new Uint8Array(readFileSync(join(root, "blobs", OTHER_SHA.slice(0, 2), OTHER_SHA)))).toEqual(OTHER);
});

it("R25-02 moving the prefix after the final read check does not open outside the root", async () => {
  const root = warmRoot("r25-02-read");
  const prefixDir = join(root, "blobs", PREFIX);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o755 });
  writeFileSync(join(outside, "sentinel"), "secret", { mode: 0o644 });
  writeFileSync(join(outside, SHA), "PLANTED");
  let arm = false;
  let paused = false;
  const disk = await openDisk(root, {
    async beforeReadSyscall() {
      if (!arm) return;
      paused = true;
      const aside = `${prefixDir}.aside`;
      renameSync(prefixDir, aside);
      symlinkSync(outside, prefixDir);
    },
  });
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  arm = true;
  // Pinned open stays on the held directory inode, so a prefix swap at the
  // syscall still returns the verified bytes and never the planted outside leaf.
  const got = await disk.readAsync(SHA);
  expect(paused, "read did not pause between the final check and open").toBe(true);
  expect(got).toEqual(BODY);
  expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("secret");
  expect(new Uint8Array(readFileSync(join(`${prefixDir}.aside`, SHA)))).toEqual(BODY);
});

it("R25-02 cold mkdir does not chdir the host process across an await", async () => {
  const root = tmp("r25-02-chdir");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const disk = await openDisk(root);
  const real = process.chdir.bind(process);
  let hostChdir = 0;
  const spy = vi.spyOn(process, "chdir").mockImplementation(((path: string) => {
    hostChdir += 1;
    return real(path);
  }) as typeof process.chdir);
  try {
    await disk.stageAsync(BODY);
    expect(hostChdir, "host process.chdir during cold mkdir").toBe(0);
  } finally {
    spy.mockRestore();
  }
});
