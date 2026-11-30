// R21-03: shard creation, the child reopen, fchmod, and fsync must happen in
// one pinned parent context. After the helper returns, the main thread reopens
// the child by path and fchmods that fd. A swap of the parent around that open
// makes fchmod land on a directory outside the tree while lstat("..") still
// sees the original parent.
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join, sep } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r21-03-body");
const PREFIX = createHash("sha256").update(BODY).digest("hex").slice(0, 2);

const control = vi.hoisted(() => ({
  blobs: "",
  external: "",
  parked: "",
  prefix: "",
  swapped: false,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("node:fs");
  const openImpl = actual.openSync;
  return {
    ...actual,
    openSync: (...args: Parameters<typeof openImpl>): ReturnType<typeof openImpl> => {
      const path = args[0];
      const flags = args[1];
      const directoryOpen = typeof flags === "number" && (flags & actual.constants.O_DIRECTORY) !== 0;
      const childPath = typeof path === "string" && control.prefix.length > 0
        && path.endsWith(`${sep}blobs${sep}${control.prefix}`);
      if (directoryOpen && childPath && !control.swapped) {
        control.swapped = true;
        // The helper already created the real prefix. Point the path at the
        // external tree for this open only, then put the names back so the
        // following lstat of ".." still names the original parent.
        actual.renameSync(control.blobs, control.parked);
        actual.renameSync(control.external, control.blobs);
        try {
          return openImpl(...args);
        } finally {
          actual.renameSync(control.blobs, control.external);
          actual.renameSync(control.parked, control.blobs);
        }
      }
      return openImpl(...args);
    },
  };
});

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
}

function modeOf(path: string): number {
  return lstatSync(path).mode & 0o777;
}

it("R21-03 a parent swap after the helper returns does not fchmod a directory outside the tree", async () => {
  const dataRoot = tmp("r21-03-swap");
  const blobs = join(dataRoot, "blobs");
  const external = join(dataRoot, "external");
  const outsidePrefix = join(external, PREFIX);
  mkdirSync(blobs, { recursive: true, mode: 0o700 });
  chmodSync(blobs, 0o700);
  mkdirSync(outsidePrefix, { recursive: true, mode: 0o755 });
  chmodSync(external, 0o700);
  chmodSync(outsidePrefix, 0o755);
  control.blobs = blobs;
  control.external = external;
  control.parked = join(dataRoot, "blobs-parked");
  control.prefix = PREFIX;
  control.swapped = false;
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  const disk = new DiskArtifacts(dataRoot, "host-a");
  const staged = await disk.stageAsync(BODY);
  expect(staged.sha256.startsWith(PREFIX)).toBe(true);
  // The external prefix was 0755. fchmod of the fd opened across the swap
  // tightens it; the anchored create must leave it alone. The real prefix
  // is still created at 0700.
  expect(modeOf(outsidePrefix)).toBe(0o755);
  expect(modeOf(join(blobs, PREFIX))).toBe(0o700);
});
