// R22-01: staged temp creation and failure cleanup stay inside the directory
// inode that was verified. Swapping the parent between that check and the
// create, or between the create and a failed re-check, must not create,
// write, or delete anything in the directory that took its place.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r22-01-body");
const SHA = createHash("sha256").update(BODY).digest("hex");
const PREFIX = SHA.slice(0, 2);
const SENTINEL = "sentinel-r22-01";

const control = vi.hoisted(() => ({
  armCreate: false,
  armInstall: false,
  swapped: false,
  sentinelPath: "",
  swapCreate: (): void => undefined,
  onInstall(leaf: string, dir: string): void {
    void leaf;
    void dir;
  },
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("node:fs");
  return {
    ...actual,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      const target = String(args[0]);
      if (control.armCreate && target.includes(`${PREFIX}/.tmp-`)) {
        control.armCreate = false;
        control.swapCreate();
      }
      return actual.openSync(...args);
    }) as typeof actual.openSync,
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("node:child_process");
  return {
    ...actual,
    spawn: ((...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args);
      const send = child.send.bind(child);
      child.send = ((message: unknown, sendHandle?: unknown, options?: unknown, callback?: unknown) => {
        const msg = message as { cmd?: unknown; leaf?: unknown; dir?: unknown };
        if (control.armInstall && msg.cmd === "install" && typeof msg.leaf === "string" && typeof msg.dir === "string") {
          control.armInstall = false;
          const leaf = msg.leaf;
          const dir = msg.dir;
          setTimeout(() => { control.onInstall(leaf, dir); }, 400);
        }
        return send(message, sendHandle, options, callback);
      }) as typeof child.send;
      return child;
    }) as typeof actual.spawn,
  };
});

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
}

async function openDisk(dir: string, hooks?: { beforeAnchoredCreate?: () => void }): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: { beforeAnchoredCreate?: () => void }) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(dir, "host-a", hooks);
}

function tree(label: string): { root: string; blobs: string; external: string; parked: string } {
  const root = tmp(label);
  const blobs = join(root, "blobs");
  const external = join(root, "external");
  mkdirSync(join(blobs, PREFIX), { recursive: true, mode: 0o700 });
  mkdirSync(join(external, PREFIX), { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  chmodSync(blobs, 0o700);
  chmodSync(external, 0o700);
  chmodSync(join(blobs, PREFIX), 0o700);
  chmodSync(join(external, PREFIX), 0o700);
  writeFileSync(join(external, PREFIX, "keep-me"), SENTINEL);
  return { root, blobs, external, parked: join(root, "blobs-parked") };
}

function swap(blobs: string, external: string, parked: string): void {
  if (control.swapped) return;
  control.swapped = true;
  renameSync(blobs, parked);
  renameSync(external, blobs);
}

it("R22-01 a parent swap between the directory check and temp create writes nothing in the replacement", async () => {
  const paths = tree("r22-01-create");
  control.swapped = false;
  control.armCreate = true;
  control.swapCreate = () => { swap(paths.blobs, paths.external, paths.parked); };
  const disk = await openDisk(paths.root, {
    beforeAnchoredCreate() {
      swap(paths.blobs, paths.external, paths.parked);
    },
  });
  try {
    await disk.stageAsync(BODY).catch(() => undefined);
  } finally {
    control.armCreate = false;
  }
  expect(control.swapped, "the parent was never swapped").toBe(true);
  const landed = join(paths.root, "blobs", PREFIX);
  const names = readdirSync(landed);
  expect(names.filter((name) => name.startsWith(".tmp-"))).toEqual([]);
  expect(names).toContain("keep-me");
  expect(readFileSync(join(landed, "keep-me"), "utf8")).toBe(SENTINEL);
  expect(existsSync(join(landed, SHA))).toBe(false);
});

it("R22-01 a parent swap during install cleanup deletes nothing in the replacement", async () => {
  const paths = tree("r22-01-cleanup");
  const disk = await openDisk(paths.root);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  control.swapped = false;
  control.sentinelPath = "";
  control.onInstall = (leaf: string) => {
    writeFileSync(join(paths.external, PREFIX, leaf), SENTINEL);
    control.sentinelPath = join(paths.root, "blobs", PREFIX, leaf);
    swap(paths.blobs, paths.external, paths.parked);
  };
  control.armInstall = true;
  process.env["C2_OFFLOOP_STALL_MS"] = "2000";
  const again = await disk.stageAsync(BODY);
  try {
    await disk.publishAsync(again.sha256).catch(() => undefined);
  } finally {
    delete process.env["C2_OFFLOOP_STALL_MS"];
    control.armInstall = false;
  }
  expect(control.swapped, "install cleanup ran without the parent swap").toBe(true);
  expect(control.sentinelPath).not.toBe("");
  expect(existsSync(control.sentinelPath)).toBe(true);
  expect(readFileSync(control.sentinelPath, "utf8")).toBe(SENTINEL);
  const names = readdirSync(join(paths.root, "blobs", PREFIX));
  expect(names.filter((name) => name !== "keep-me" && !name.startsWith(".tmp-") && name !== SHA && !name.startsWith(".stg-"))).toEqual([]);
  expect(readFileSync(join(paths.root, "blobs", PREFIX, "keep-me"), "utf8")).toBe(SENTINEL);
}, 20_000);
