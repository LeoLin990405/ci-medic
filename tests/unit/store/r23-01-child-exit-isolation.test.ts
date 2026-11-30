// R23-01: a timed-out helper's exit must not reject the next helper's requests.
// The parent used to clear one shared pending map from whichever child exited.
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const heldExits: Array<() => void> = [];
let captureExit = false;

vi.mock("node:child_process", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("node:child_process");
  return {
    ...actual,
    spawn(command: string, args?: readonly string[], options?: { stdio?: unknown; serialization?: "json" | "advanced" }): ReturnType<typeof actual.spawn> {
      const child = actual.spawn(command, args as string[] | undefined, options);
      const emit = child.emit.bind(child);
      child.emit = ((event: string, ...args: unknown[]): boolean => {
        if (captureExit && (event === "exit" || event === "error")) {
          heldExits.push(() => { emit(event, ...args); });
          return true;
        }
        return emit(event, ...args);
      }) as typeof child.emit;
      return child;
    },
  };
});

function releaseExits(): void {
  captureExit = false;
  const queued = heldExits.splice(0);
  for (const deliver of queued) deliver();
}

function dataDir(label: string): { dir: string; dev: number; ino: number } {
  // Lock helpers chdir into the blobs root and write the R25-03 volume marker
  // at `../.c2-blob-initialized`. Keep that parent inside this test's tmp dir
  // so the marker cannot land in the shared OS temp directory.
  const root = tmp(label);
  const dir = join(root, "blobs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const info = lstatSync(dir);
  return { dir, dev: info.dev, ino: info.ino };
}

it("R23-01 a delayed lock-helper exit does not reject the next helper's acquire", async () => {
  const { dir, dev, ino } = dataDir("r23-01-lock");
  const acquireBlobLock = await importOrFail<
    (dir: string, dev: number, ino: number, blockMs: number, budgetMs: number) => Promise<{ ok: boolean; busy: boolean }>
  >("src/infra/store/postgres/blob-lock.ts", "acquireBlobLock");
  const releaseBlobLock = await importOrFail<
    (dir: string, commit: boolean, budgetMs: number) => Promise<void>
  >("src/infra/store/postgres/blob-lock.ts", "releaseBlobLock");
  captureExit = true;
  process.env["C2_OFFLOOP_HANG"] = "1";
  const first = acquireBlobLock(dir, dev, ino, 0, 40);
  try {
    const failed = await first.then(() => "ok", (error: unknown) => error);
    expect((failed as { name?: string }).name).toBe("StoreUnavailable");
    delete process.env["C2_OFFLOOP_HANG"];
    const second = acquireBlobLock(dir, dev, ino, 0, 2_000);
    releaseExits();
    const taken = await second;
    expect(taken.ok, "the next helper was rejected by the previous child's exit").toBe(true);
    expect(taken.busy).toBe(false);
    await releaseBlobLock(dir, true, 2_000);
  } finally {
    delete process.env["C2_OFFLOOP_HANG"];
    releaseExits();
  }
});

it("R23-01 a delayed io-helper exit does not reject the next helper's write", async () => {
  const { dir, dev, ino } = dataDir("r23-01-io");
  const anchoredInstall = await importOrFail<
    (
      dir: string,
      dev: number,
      ino: number,
      stageLeaf: string,
      finalLeaf: string,
      bytes: Uint8Array,
      options?: { onStaged?: () => Promise<void> },
    ) => Promise<boolean>
  >("src/infra/store/postgres/anchored-io.ts", "anchoredInstall");
  const anchoredWrite = await importOrFail<
    (dir: string, dev: number, ino: number, leaf: string, bytes: Uint8Array) => Promise<boolean>
  >("src/infra/store/postgres/anchored-io.ts", "anchoredWrite");
  const realSetTimeout = globalThis.setTimeout;
  let shorten = true;
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
    const delay = shorten && typeof ms === "number" && ms >= 15_000 ? 40 : ms;
    return realSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout);
  captureExit = true;
  let releaseHook = (): void => {};
  const first = anchoredInstall(dir, dev, ino, "staged-leaf", "final-leaf", new TextEncoder().encode("r23-01-a"), {
    onStaged: () => new Promise<void>((resolve) => { releaseHook = resolve; }),
  });
  try {
    const failed = await first.then(() => "ok", (error: unknown) => error);
    expect((failed as { name?: string }).name).toBe("StoreUnavailable");
    shorten = false;
    const second = anchoredWrite(dir, dev, ino, "next-leaf", new TextEncoder().encode("r23-01-b"));
    releaseExits();
    await expect(second, "the next io helper was rejected by the previous child's exit").resolves.toBe(true);
  } finally {
    releaseHook();
    spy.mockRestore();
    releaseExits();
  }
});
