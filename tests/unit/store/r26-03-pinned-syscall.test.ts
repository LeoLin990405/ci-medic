// R26-03: after the final pin check the open/rename must not re-resolve a
// mutable shared-shard path. A swap at the syscall barrier cannot open or
// publish outside, and existing evidence bytes stay untouched. The publish
// source is an exact, helper-owned 0700 private link, never a `.br-*` entry in
// the shared shard directory (R28-02).
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r26-03-body-bytes");
const OTHER = new TextEncoder().encode("r26-03-other-payload");
const SHA = createHash("sha256").update(BODY).digest("hex");
const OTHER_SHA = createHash("sha256").update(OTHER).digest("hex");
const PREFIX = SHA.slice(0, 2);
const OTHER_PREFIX = OTHER_SHA.slice(0, 2);

interface PinHooks {
  beforePinnedSyscall?: () => void | Promise<void>;
  beforeReadSyscall?: () => void | Promise<void>;
  beforeFinalRename?: () => void | Promise<void>;
  afterStageMkdir?: (stageDir?: string) => void | Promise<void>;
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

it("R26-03 this publish's exact stage can move at the syscall without a shared-shard bridge", async () => {
  const root = warmRoot("r26-03-rename");
  const prefixDir = join(root, "blobs", PREFIX);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o755 });
  writeFileSync(join(outside, "sentinel"), "secret", { mode: 0o644 });
  let arm = false;
  let paused = false;
  let exact = "";
  let bridgeSeen: string[] = [];
  const disk = await openDisk(root, {
    async afterStageMkdir(stageDir?: string) {
      if (typeof stageDir === "string" && stageDir.length > 0) exact = stageDir;
    },
    async beforePinnedSyscall() {
      if (!arm) return;
      paused = true;
      const shard = join(root, "blobs", OTHER_PREFIX);
      bridgeSeen = readdirSync(shard).filter((name) => name.startsWith(".br-"));
      const stage = exact.length > 0 ? exact : findStage(root).name;
      renameSync(join(shard, stage), join(outside, stage));
    },
  });
  const first = await disk.stageAsync(BODY);
  await disk.publishAsync(first.sha256);
  arm = true;
  const staged = await disk.stageAsync(OTHER);
  await disk.publishAsync(staged.sha256);
  expect(paused, "commit did not pause between the final check and rename").toBe(true);
  expect(bridgeSeen, "a mutable .br-* bridge was exposed in the shared shard").toEqual([]);
  expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("secret");
  expect(readdirSync(outside).filter((name) => name === SHA || name === OTHER_SHA)).toEqual([]);
  expect(new Uint8Array(readFileSync(join(prefixDir, SHA)))).toEqual(BODY);
  expect(await disk.readAsync(SHA)).toEqual(BODY);
  const otherDir = join(root, "blobs", OTHER_PREFIX);
  expect(new Uint8Array(readFileSync(join(otherDir, OTHER_SHA)))).toEqual(OTHER);
  expect(lstatSync(join(otherDir, OTHER_SHA)).isFile()).toBe(true);
  expect(readdirSync(otherDir).filter((name) => name.startsWith(".stg-") || name.startsWith(".br-"))).toEqual([]);
  expect(readdirSync(join(root, "blobs")).filter((name) => name.startsWith(".pub-"))).toEqual([]);
});

it("R26-03 swapping this publish's exact staged leaf at the last verification point is refused", async () => {
  const root = warmRoot("r26-03-source-swap");
  const prefixDir = join(root, "blobs", PREFIX);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o755 });
  writeFileSync(join(outside, "sentinel"), "secret", { mode: 0o644 });
  let arm = false;
  let exact = "";
  let swapped = false;
  const disk = await openDisk(root, {
    async afterStageMkdir(stageDir?: string) {
      if (typeof stageDir === "string" && stageDir.length > 0 && exact === "") exact = stageDir;
    },
    async beforeFinalRename() {
      if (!arm || exact === "" || swapped) return;
      swapped = true;
      const stage = join(root, "blobs", OTHER_PREFIX, exact);
      const leaf = readdirSync(stage).find((name) => name.startsWith(".tmp-"));
      if (leaf === undefined) throw new Error("missing staged leaf");
      unlinkSync(join(stage, leaf));
      writeFileSync(join(stage, leaf), OTHER);
    },
  });
  const first = await disk.stageAsync(BODY);
  await disk.publishAsync(first.sha256);
  // Capture the exact stage this publish owns on its first install attempt.
  const probe = await disk.stageAsync(OTHER);
  try {
    await disk.publishAsync(probe.sha256);
  } catch {
    // The probe may be refused; that is not the assertion here.
  }
  exact = "";
  arm = true;
  const staged = await disk.stageAsync(OTHER);
  let thrown: unknown;
  try {
    await disk.publishAsync(staged.sha256);
  } catch (error) {
    thrown = error;
  }
  expect(swapped, "the final-verification swap never ran").toBe(true);
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("secret");
  expect(readdirSync(outside).filter((name) => name === SHA || name === OTHER_SHA)).toEqual([]);
  expect(new Uint8Array(readFileSync(join(prefixDir, SHA)))).toEqual(BODY);
  expect(await disk.readAsync(SHA)).toEqual(BODY);
});

it("R26-03 moving the prefix after the final read check never opens the planted outside leaf", async () => {
  const root = warmRoot("r26-03-read");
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
  // The pinned child links the verified leaf into its private 0700 directory
  // before the barrier, so a prefix swap still returns the verified bytes.
  const got = await disk.readAsync(SHA);
  expect(paused, "read did not pause between the final check and open").toBe(true);
  expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("secret");
  expect(new Uint8Array(readFileSync(join(`${prefixDir}.aside`, SHA)))).toEqual(BODY);
  expect(got).toEqual(BODY);
  expect(Buffer.from(got!).toString()).not.toBe("PLANTED");
});
