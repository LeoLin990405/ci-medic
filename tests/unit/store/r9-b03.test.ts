// A directory swapped after hold() and before the blob tree is reopened must
// not gain or lose a file. beforeBlobOpen is that window: hold() has already
// recorded the old inodes, and openMatchedDir() has not run.
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = "r9-open!!";
const SHA = createHash("sha256").update(BODY).digest("hex");
const PREFIX = SHA.slice(0, 2);

type Level = "dataDir" | "blobs" | "prefix";
type Op = "stage" | "publish" | "read" | "remove" | "discard";

interface Disk {
  stage(bytes: Uint8Array): { sha256: string };
  publish(sha: string): Promise<void>;
  read(sha: string): Uint8Array | null;
  remove(sha: string): void;
  discard(sha: string): void;
}

interface Layout {
  live: string;
  parked: string;
  replacement: string;
  snapshot: string;
  prefix: string;
}

function privateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function layout(level: Level, root: string, next: string, hold: string): Layout {
  const originalPrefix = join(root, "blobs", PREFIX);
  privateDir(join(root, "blobs"));
  privateDir(originalPrefix);
  if (level === "dataDir") {
    const prefix = join(next, "blobs", PREFIX);
    privateDir(join(next, "blobs"));
    privateDir(prefix);
    return { live: root, parked: hold, replacement: next, snapshot: next, prefix };
  }
  if (level === "blobs") {
    const prefix = join(next, PREFIX);
    privateDir(next);
    privateDir(prefix);
    return { live: join(root, "blobs"), parked: hold, replacement: next, snapshot: next, prefix };
  }
  privateDir(next);
  return { live: originalPrefix, parked: hold, replacement: next, snapshot: next, prefix: next };
}

function filesOf(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, prefix: string): void => {
    let names: string[] = [];
    try {
      names = readdirSync(current);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(current, name);
      const rel = prefix.length === 0 ? name : `${prefix}/${name}`;
      const info = lstatSync(path);
      if (info.isDirectory()) walk(path, rel);
      else out.push(`${rel}:${String(info.size)}`);
    }
  };
  walk(dir, "");
  out.sort();
  return out;
}

function locate(dev: number, ino: number, paths: readonly string[]): string {
  for (const path of paths) {
    try {
      const info = lstatSync(path);
      if (info.dev === dev && info.ino === ino) return path;
    } catch {
      // This path was renamed away.
    }
  }
  throw new Error("replacement directory disappeared");
}

function tempLeaf(root: string): string {
  const leaf = readdirSync(join(root, "blobs", PREFIX)).find((name) => name.startsWith(".tmp-"));
  if (leaf === undefined) throw new Error("staged temp missing");
  return leaf;
}

async function open(root: string, hooks: { beforeBlobOpen?: () => void }): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: { beforeBlobOpen?: () => void }) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(root, "host-a", hooks);
}

async function check(op: Op, level: Level): Promise<void> {
  const root = tmp(`${op}-${level}`);
  const next = tmp(`${op}-${level}-next`);
  const hold = tmp(`${op}-${level}-hold`);
  const spec = layout(level, root, next, hold);
  let armed = false;
  let swapped = false;
  const disk = await open(root, {
    beforeBlobOpen() {
      if (!armed || swapped) return;
      swapped = true;
      renameSync(spec.live, spec.parked);
      renameSync(spec.replacement, spec.live);
    },
  });
  const bytes = new TextEncoder().encode(BODY);
  if (op === "publish" || op === "discard") {
    disk.stage(bytes);
    const leaf = tempLeaf(root);
    writeFileSync(join(spec.prefix, leaf), op === "discard" ? "keep-me" : BODY);
  }
  if (op === "read" || op === "remove") {
    writeFileSync(join(root, "blobs", PREFIX, SHA), BODY);
    writeFileSync(join(spec.prefix, SHA), BODY);
  }
  if (op === "stage") writeFileSync(join(spec.prefix, "sentinel"), "stay");
  const before = filesOf(spec.snapshot);
  const mark = lstatSync(spec.replacement);
  armed = true;
  if (op === "stage") {
    expect(() => disk.stage(bytes)).toThrow(expect.objectContaining({ name: "StoreUnavailable" }));
  } else if (op === "publish") {
    await expect(disk.publish(SHA)).rejects.toMatchObject({ name: "StoreUnavailable" });
  } else if (op === "read") {
    expect(() => disk.read(SHA)).toThrow(expect.objectContaining({ name: "StoreUnavailable" }));
  } else if (op === "remove") {
    expect(() => disk.remove(SHA)).toThrow(expect.objectContaining({ name: "StoreUnavailable" }));
  } else {
    // discard swallows the refusal. The proof is that the hook ran and the replacement is untouched.
    disk.discard(SHA);
  }
  expect(swapped).toBe(true);
  const landed = locate(mark.dev, mark.ino, [spec.live, spec.parked, spec.replacement]);
  expect(filesOf(landed)).toEqual(before);
}

const LEVELS = ["dataDir", "blobs", "prefix"] as const;
const OPS = ["stage", "publish", "read", "remove", "discard"] as const;

for (const op of OPS) {
  for (const level of LEVELS) {
    it(`R9-03 ${op} rejects a ${level} swap before the directory is reopened`, async () => {
      await check(op, level);
    });
  }
}
