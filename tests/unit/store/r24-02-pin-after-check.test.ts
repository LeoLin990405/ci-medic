// R24-02: after the final directory pin, moving the staging directory or the
// prefix must be rejected. A mid-buffer short write must leave no stage behind.
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r24-02-body-bytes");
const OTHER = new TextEncoder().encode("r24-02-other-payload");
const SHA = createHash("sha256").update(BODY).digest("hex");
const OTHER_SHA = createHash("sha256").update(OTHER).digest("hex");
const PREFIX = SHA.slice(0, 2);

interface PinHooks {
  afterPinnedCheck?: () => void | Promise<void>;
  afterReadPin?: () => void | Promise<void>;
  afterShortWrite?: () => void | Promise<void>;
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

function stageName(prefixDir: string): string {
  const stage = readdirSync(prefixDir).find((name) => name.startsWith(".stg-"));
  if (stage === undefined) throw new Error("missing staging directory");
  return stage;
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

it("R24-02 moving the staging directory after the final pin does not write outside or replace evidence", async () => {
  const root = warmRoot("r24-02-pin");
  const prefixDir = join(root, "blobs", PREFIX);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o755 });
  writeFileSync(join(outside, "sentinel"), "secret", { mode: 0o644 });
  let arm = false;
  let pinned = false;
  const disk = await openDisk(root, {
    afterPinnedCheck() {
      if (!arm) return;
      pinned = true;
      const stage = findStage(root);
      renameSync(join(stage.dir, stage.name), join(outside, stage.name));
    },
  });
  const first = await disk.stageAsync(BODY);
  await disk.publishAsync(first.sha256);
  arm = true;
  const staged = await disk.stageAsync(OTHER);
  let thrown: unknown;
  try {
    await disk.publishAsync(staged.sha256);
  } catch (error) {
    thrown = error;
  }
  expect(pinned, "commit did not pause after the final directory pin").toBe(true);
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("secret");
  expect(readdirSync(outside).filter((name) => name === SHA || name === OTHER_SHA)).toEqual([]);
  expect(new Uint8Array(readFileSync(join(prefixDir, SHA)))).toEqual(BODY);
  expect(await disk.readAsync(SHA)).toEqual(BODY);
});

it("R24-02 moving the prefix after the read pin does not follow the new path", async () => {
  const root = warmRoot("r24-02-read");
  const prefixDir = join(root, "blobs", PREFIX);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o755 });
  writeFileSync(join(outside, "sentinel"), "secret", { mode: 0o644 });
  writeFileSync(join(outside, SHA), "PLANTED");
  let arm = false;
  let pinned = false;
  const disk = await openDisk(root, {
    afterReadPin() {
      if (!arm) return;
      pinned = true;
      const aside = `${prefixDir}.aside`;
      renameSync(prefixDir, aside);
      symlinkSync(outside, prefixDir);
    },
  });
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  arm = true;
  let thrown: unknown;
  try {
    await disk.readAsync(SHA);
  } catch (error) {
    thrown = error;
  }
  expect(pinned, "read did not pause after the directory pin").toBe(true);
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("secret");
  expect(new Uint8Array(readFileSync(join(`${prefixDir}.aside`, SHA)))).toEqual(BODY);
});

it("R24-02 a mid-buffer short write removes the staging directory", async () => {
  const root = warmRoot("r24-02-short");
  const prefixDir = join(root, "blobs", PREFIX);
  let wrote = -1;
  const disk = await openDisk(root, {
    afterShortWrite() {
      const stage = stageName(prefixDir);
      const leaf = readdirSync(join(prefixDir, stage)).find((name) => name.startsWith(".tmp-"));
      if (leaf === undefined) throw new Error("missing partial leaf");
      wrote = lstatSync(join(prefixDir, stage, leaf)).size;
    },
  });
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
  expect(wrote, "short write did not pause after a mid-buffer write").toBeGreaterThan(0);
  expect(wrote).toBeLessThan(BODY.byteLength);
  expect(readdirSync(prefixDir).filter((name) => name.startsWith(".stg-"))).toEqual([]);
});
