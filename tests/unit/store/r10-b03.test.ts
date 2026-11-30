// R10-03: a directory that is created for the first time is created by
// reopening its parent by path. The reopen must return the directory that was
// just vetted and recorded. A different inode is a swap: nothing may be
// created or chmodded inside the replacement.
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

type Level = "launch" | "data" | "blobs";
type Op = "stage" | "put";

interface Disk {
  put(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  stage(bytes: Uint8Array): { sha256: string; bytes: number };
}

interface Hooks {
  /** Runs after the parent was vetted and recorded, immediately before it is reopened by path. */
  beforeCreateChildOpen?: () => void;
}

interface Layout {
  /** The data_dir handed to DiskArtifacts. */
  data: string;
  /** The directory the hook swaps out. It is the parent of the directory being created. */
  live: string;
  parked: string;
  replacement: string;
}

function privateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

// launch: <live>/data is created. data: <data>/blobs is created.
// blobs: <data>/blobs/<aa> is created. Everything else already exists.
function layout(level: Level, label: string): Layout {
  const parked = tmp(`${label}-parked`);
  const replacement = tmp(`${label}-replacement`);
  privateDir(replacement);
  if (level === "launch") {
    const live = tmp(`${label}-live`);
    return { data: join(live, "data"), live, parked, replacement };
  }
  const data = tmp(`${label}-data`);
  privateDir(data);
  if (level === "data") return { data, live: data, parked, replacement };
  const live = join(data, "blobs");
  privateDir(live);
  return { data, live, parked, replacement };
}

/** Every entry below `dir` as `relative:octal mode`, so a new directory or a chmod shows. */
function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, prefix: string): void => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      const info = lstatSync(path);
      const rel = prefix.length === 0 ? name : `${prefix}/${name}`;
      out.push(`${rel}:${(info.mode & 0o777).toString(8)}`);
      if (info.isDirectory()) walk(path, rel);
    }
  };
  walk(dir, "");
  return out;
}

function body(seed: string): { bytes: Uint8Array; sha: string } {
  const text = `r10-03 ${seed}`;
  return { bytes: new TextEncoder().encode(text), sha: createHash("sha256").update(text).digest("hex") };
}

async function run(disk: Disk, op: Op, bytes: Uint8Array): Promise<unknown> {
  if (op === "put") return disk.put(bytes).then(() => "put", (error: unknown) => error);
  try {
    disk.stage(bytes);
    return "staged";
  } catch (error) {
    return error;
  }
}

async function open(data: string, hooks: Hooks): Promise<Disk> {
  const DiskArtifacts = await importOrFail<new (dir: string, hostId?: string, hooks?: Hooks) => Disk>(
    "src/infra/store/postgres/disk.ts",
    "DiskArtifacts",
  );
  return new DiskArtifacts(data, "host-a", hooks);
}

for (const level of ["launch", "data", "blobs"] as const) {
  for (const op of ["stage", "put"] as const) {
    it(`R10-03 ${op} refuses a ${level} directory swapped before its child is created`, async () => {
      const spec = layout(level, `r10-${op}-${level}`);
      let swapped = false;
      const disk = await open(spec.data, {
        beforeCreateChildOpen() {
          if (swapped) return;
          swapped = true;
          renameSync(spec.live, spec.parked);
          renameSync(spec.replacement, spec.live);
        },
      });
      const before = tree(spec.replacement);
      const mark = lstatSync(spec.replacement);
      expect(await run(disk, op, body("victim").bytes)).toMatchObject({ name: "StoreUnavailable" });
      expect(swapped, "the hook ran between the parent check and the reopen").toBe(true);
      // The replacement now sits at the live path. Find it by inode, not by name.
      const landed = [spec.live, spec.replacement, spec.parked].find((path) => {
        try {
          const info = lstatSync(path);
          return info.dev === mark.dev && info.ino === mark.ino;
        } catch {
          return false;
        }
      });
      expect(landed, "the replacement directory still exists").toBeDefined();
      expect(tree(landed ?? spec.replacement)).toEqual(before);
      expect(lstatSync(landed ?? spec.replacement).mode & 0o777).toBe(0o700);

      // Control: the same hook position without a swap must not refuse.
      const controlHooks = { runs: 0 };
      const control = layout(level, `r10-${op}-${level}-control`);
      const quiet = await open(control.data, {
        beforeCreateChildOpen() {
          controlHooks.runs += 1;
        },
      });
      expect(await run(quiet, op, body("control").bytes)).toBe(op === "put" ? "put" : "staged");
      expect(controlHooks.runs).toBeGreaterThan(0);
    });
  }
}
