// R22-04 Canon TDD test (A2 Imp #1: SQLite identity durability window):
// `readOrCreatePersistentStoreTokenAsync` with `createIfMissing: true` reading an ALREADY-PRESENT
// token MUST `fsync` the canonical data directory before returning it, closing the concurrent-startup
// window where the creator's `link` succeeded but its directory fsync has not completed yet.
// The read-only request path (`createIfMissing: false`) must stay free of directory fsync side effects.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  resolvePersistentHostStoreIdentityAsync,
  type HostStoreFsPromisesOps,
} from "../../../src/control/index.js";

function makeExistingTokenFsOps(memDir: string, tokenPath: string, winnerToken: string, events: string[]) {
  const bufData = Buffer.from(`${winnerToken}\n`, "utf8");
  const fsOps: Partial<HostStoreFsPromisesOps> = {
    lstat: async (p: string) => {
      if (p === memDir) {
        return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, size: 0 };
      }
      const e = new Error("ENOENT") as NodeJS.ErrnoException;
      e.code = "ENOENT";
      throw e;
    },
    mkdir: async () => undefined,
    realpath: async (p: string) => p,
    readdir: async () => [],
    open: async (p: string) => {
      if (p === memDir) {
        return {
          stat: async () => ({ isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, size: 0 }),
          read: async () => ({ bytesRead: 0, buffer: Buffer.alloc(0) }),
          write: async () => ({ bytesWritten: 0 }),
          sync: async () => {
            events.push("dir_sync");
          },
          close: async () => undefined,
        };
      }
      if (p === tokenPath) {
        let readLogged = false;
        return {
          stat: async () => ({
            isDirectory: () => false,
            isFile: () => true,
            isSymbolicLink: () => false,
            size: bufData.length,
          }),
          read: async (buf: Uint8Array, offset: number, length: number, position: number | null) => {
            if (!readLogged) {
              readLogged = true;
              events.push("read_existing_token");
            }
            const start = position ?? 0;
            const slice = bufData.subarray(start, start + length);
            buf.set(slice, offset);
            return { bytesRead: slice.length, buffer: buf };
          },
          write: async () => ({ bytesWritten: 0 }),
          sync: async () => undefined,
          close: async () => undefined,
        };
      }
      throw new Error(`unexpected open ${p}`);
    },
    link: async () => {
      throw new Error("link must not run when the token already exists");
    },
    unlink: async () => {
      throw new Error("unlink must not run when the token already exists");
    },
  };
  return fsOps;
}

describe("R22-04 existing SQLite identity token directory fsync on the creating startup path", () => {
  it("A2 Imp #1: createIfMissing=true reading an existing token fsyncs canonicalDataDir BEFORE returning; createIfMissing=false stays read-only", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r22-04-token-fsync-"));
    try {
      const memDir = join(tmp, "mem-existing-token");
      const tokenPath = join(memDir, ".cimedic-store-instance-id");
      const winnerToken = "c".repeat(64);

      // 1. Creating startup path over an already-present token MUST sync the directory entry.
      const eventsCreate: string[] = [];
      const identity = await resolvePersistentHostStoreIdentityAsync({
        store: "sqlite",
        dataDir: memDir,
        createIfMissing: true,
        fsOps: makeExistingTokenFsOps(memDir, tokenPath, winnerToken, eventsCreate),
      });
      expect(identity).toContain(`tok=${winnerToken}`);
      expect(
        eventsCreate.includes("dir_sync"),
        `existing-token startup read MUST fsync canonicalDataDir; events=${JSON.stringify(eventsCreate)}`,
      ).toBe(true);
      expect(eventsCreate.indexOf("dir_sync")).toBeGreaterThan(eventsCreate.indexOf("read_existing_token"));

      // 2. Read-only request path MUST NOT introduce directory fsync side effects.
      const eventsRead: string[] = [];
      const identityRead = await resolvePersistentHostStoreIdentityAsync({
        store: "sqlite",
        dataDir: memDir,
        createIfMissing: false,
        fsOps: makeExistingTokenFsOps(memDir, tokenPath, winnerToken, eventsRead),
      });
      expect(identityRead).toContain(`tok=${winnerToken}`);
      expect(eventsRead).toEqual(["read_existing_token"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});