// R26-01: per-request install/unlink children must exit and leave the host
// ledger after every settle path; a spent budget must not spawn.
import { chmodSync, mkdirSync } from "node:fs";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r26-01-body");

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string, confirm?: () => Promise<void>, signal?: AbortSignal, deadline?: number): Promise<void>;
  inspectGenerationAsync(sha: string): Promise<{ dev: number; ino: number; close(): void } | null>;
  removeGenerationAsync(sha: string, candidate: { dev: number; ino: number; close(): void } | null): Promise<void>;
}

interface IoStats {
  children: number;
  ledgers: number;
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

async function openDisk(dir: string): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(dir, "host-a");
}

async function stats(): Promise<IoStats> {
  return importOrFail<() => IoStats>("src/infra/store/postgres/anchored-io.ts", "anchoredIoStats").then((fn) => fn());
}

it("R26-01 sequential publish and GC unlink return child and ledger counts to baseline", async () => {
  const dir = dataDir("r26-01-reap");
  const disk = await openDisk(dir);
  // Warm the shared write helper once; install/unlink one-shots must still return
  // to that baseline after every settle (R26-01).
  const warm = await disk.stageAsync(BODY);
  await disk.publishAsync(warm.sha256);
  const warmHandle = await disk.inspectGenerationAsync(warm.sha256);
  await disk.removeGenerationAsync(warm.sha256, warmHandle);
  const baseline = await stats();
  for (let i = 0; i < 4; i += 1) {
    const staged = await disk.stageAsync(new TextEncoder().encode(`r26-01-${i}`));
    await disk.publishAsync(staged.sha256);
    const handle = await disk.inspectGenerationAsync(staged.sha256);
    expect(handle).not.toBeNull();
    await disk.removeGenerationAsync(staged.sha256, handle);
  }
  const after = await stats();
  expect(after.children, "one-shot children still alive after settle").toBe(baseline.children);
  expect(after.ledgers, "ledgers still retain settled children").toBe(baseline.ledgers);
}, 40_000);

it("R26-01 a spent budget rejects before spawning a child", async () => {
  const dir = dataDir("r26-01-budget");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  const before = await stats();
  let thrown: unknown;
  try {
    await disk.publishAsync(staged.sha256, undefined, undefined, Date.now() - 1);
  } catch (error) {
    thrown = error;
  }
  const after = await stats();
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect(after.children, "spent budget still spawned a child").toBe(before.children);
  expect(after.ledgers, "spent budget still added a ledger").toBe(before.ledgers);
}, 20_000);
