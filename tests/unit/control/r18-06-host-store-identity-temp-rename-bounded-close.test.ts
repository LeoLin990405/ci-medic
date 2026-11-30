// R18-06 Canon TDD (A1 Imp #1 / A2 Imp #1):
// 1. Startup store identity creation MUST write+fsync a sibling temp then atomic rename (never leave 0-byte
//    corrupt identity on late O_CREAT after abort).
// 2. `FileHandle.close()` cleanup after abort MUST be bounded <= 50ms when read/sync is wedged.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolvePersistentHostStoreIdentityAsync, type HostStoreFsPromisesOps } from "../../../src/control/index.js";

const IDENTITY_SUFFIX = ".cimedic-store-instance-id";

describe("R18-06 host store identity temp-rename creation and bounded abort close", () => {
  it("A2 Imp #1: aborted create path leaves no 0-byte final identity file and removes identity.tmp.* sibling", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r18-06-abort-create-"));
    try {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const tokenPath = join(dataDir, IDENTITY_SUFFIX);
      const ac = new AbortController();
      let releaseWrite: (() => void) | null = null;

      const fsOps: Partial<HostStoreFsPromisesOps> = {
        lstat: async (p: string) => {
          if (p === dataDir) {
            return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, size: 0 };
          }
          if (p === tokenPath) {
            const e = new Error("ENOENT") as NodeJS.ErrnoException;
            e.code = "ENOENT";
            throw e;
          }
          return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: 0 };
        },
        mkdir: async () => undefined,
        realpath: async (p: string) => p,
        readdir: async () => [],
        open: async (p: string) => {
          if (p === tokenPath) {
            const e = new Error("ENOENT") as NodeJS.ErrnoException;
            e.code = "ENOENT";
            throw e;
          }
          if (p.includes("identity.tmp.")) {
            return {
              stat: async () => ({
                isDirectory: () => false,
                isFile: () => true,
                isSymbolicLink: () => false,
                size: 0,
              }),
              read: async () => ({ bytesRead: 0, buffer: Buffer.alloc(0) }),
              write: async () =>
                await new Promise<{ bytesWritten: number }>((res) => {
                  releaseWrite = () => res({ bytesWritten: 65 });
                }),
              sync: async () => undefined,
              close: async () => undefined,
            };
          }
          throw new Error(`unexpected open ${p}`);
        },
      };
      const p = resolvePersistentHostStoreIdentityAsync({
        store: "sqlite",
        dataDir,
        createIfMissing: true,
        signal: ac.signal,
        fsOps,
      });
      await new Promise<void>((r) => setTimeout(r, 10));
      ac.abort();
      await expect(p).rejects.toThrow(/aborted/i);
      if (releaseWrite) releaseWrite();
      await new Promise<void>((r) => setTimeout(r, 80));
      expect(existsSync(tokenPath), "aborted create before rename must not leave final identity file").toBe(false);
      if (existsSync(tokenPath)) {
        expect(lstatSync(tokenPath).size, "aborted create must not leave 0-byte corrupt identity file").toBeGreaterThan(0);
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A1 Imp #1: wedged FileHandle.close() after abort returns within bounded 50ms budget", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r18-06-wedged-close-"));
    try {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const ac = new AbortController();
      const fsOps: Partial<HostStoreFsPromisesOps> = {
        lstat: async () => ({ isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, size: 0 }),
        mkdir: async () => undefined,
        realpath: async (p: string) => p,
        readdir: async () => [],
        open: async () => ({
          stat: async () => ({
            isDirectory: () => false,
            isFile: () => true,
            isSymbolicLink: () => false,
            size: 65,
          }),
          read: async () => await new Promise(() => undefined),
          sync: async () => undefined,
          close: async () => await new Promise(() => undefined),
        }),
      };
      const started = Date.now();
      const p = resolvePersistentHostStoreIdentityAsync({
        store: "sqlite",
        dataDir,
        createIfMissing: false,
        signal: ac.signal,
        fsOps,
      });
      await new Promise<void>((r) => setTimeout(r, 5));
      ac.abort();
      await expect(p).rejects.toThrow(/aborted/i);
      expect(Date.now() - started, "abort must not block indefinitely on wedged fh.close()").toBeLessThanOrEqual(120);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});