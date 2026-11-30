// R20-04 Canon TDD regression tests (A2 #3 + A1 Imp #1: C7-API-11 shutdown bound, C7-KILL-03b [resume]):
// 1. After `fsp.link` succeeds, parent directory MUST be `fsync`ed immediately BEFORE temp-file `unlink`.
// 2. Temp-file `unlink(tmpPath)` on BOTH normal AND `finally` error paths MUST be wrapped with
//    `AbortSignal` + bounded cleanup timeout (detaching & swallowing late rejections) so hanging
//    `unlink` never blocks startup timeout or `SIGTERM`.
// 3. Concurrent callers hitting `EEXIST` on `fsp.link` MUST `fsync` the parent directory BEFORE
//    returning the read identity.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  resolvePersistentHostStoreIdentityAsync,
  type HostStoreFsPromisesOps,
} from "../../../src/control/index.js";

describe("R20-04 SQLite identity temp-file unlink abort/bound and EEXIST parent-dir fsync", () => {
  it("A2 #3 / A1 Imp #1: link succeeds + fsync dir runs BEFORE unlink; hanging unlink cancels immediately on AbortSignal and swallows late rejection", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r20-04-unlink-abort-"));
    try {
      const memDir = join(tmp, "mem-unlink-abort");
      const tokenPath = join(memDir, ".cimedic-store-instance-id");
      const ac = new AbortController();
      const events: string[] = [];
      let rejectHangingUnlink: ((err: Error) => void) | null = null;
      let unlinkEntered!: () => void;
      const waitUnlinkEntered = new Promise<void>((r) => {
        unlinkEntered = r;
      });
      const files = new Map<string, Buffer>();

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
            const e = new Error("ENOENT") as NodeJS.ErrnoException;
            e.code = "ENOENT";
            throw e;
          }
          if (p.includes("identity.tmp.")) {
            let written = Buffer.alloc(0);
            return {
              stat: async () => ({ isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: written.length }),
              read: async () => ({ bytesRead: 0, buffer: Buffer.alloc(0) }),
              write: async (data: string | Uint8Array) => {
                const chunk = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
                written = Buffer.concat([written, chunk]);
                files.set(p, written);
                return { bytesWritten: chunk.length };
              },
              sync: async () => {
                events.push("tmp_sync");
              },
              close: async () => undefined,
            };
          }
          throw new Error(`unexpected open ${p}`);
        },
        link: async (src: string, dst: string) => {
          events.push("link");
          files.set(dst, files.get(src) ?? Buffer.alloc(0));
        },
        unlink: async () => {
          events.push("unlink_start");
          unlinkEntered();
          await new Promise<void>((_res, rej) => {
            rejectHangingUnlink = rej;
          });
        },
      };

      const p = resolvePersistentHostStoreIdentityAsync({
        store: "sqlite",
        dataDir: memDir,
        createIfMissing: true,
        signal: ac.signal,
        fsOps,
      });

      await waitUnlinkEntered;
      // Parent directory MUST already have been fsynced BEFORE unlink started!
      expect(events, "fsync(parentDir) MUST occur immediately after link BEFORE temp unlink").toEqual([
        "tmp_sync",
        "link",
        "dir_sync",
        "unlink_start",
      ]);

      // Abort (simulating startup timeout or SIGTERM) while unlink hangs indefinitely -> MUST reject promptly!
      const t0 = Date.now();
      ac.abort();
      const outcome = await Promise.race([
        p.then(
          (val) => ({ settled: true as const, ok: true as const, val }),
          (err) => ({ settled: true as const, ok: false as const, err }),
        ),
        new Promise<{ settled: false }>((r) => setTimeout(() => r({ settled: false }), 150)),
      ]);
      const elapsedMs = Date.now() - t0;

      expect(outcome.settled, `hanging unlink MUST cancel promptly on AbortSignal (elapsed=${elapsedMs}ms)`).toBe(true);
      if (outcome.settled) {
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) {
          expect(String(outcome.err)).toMatch(/aborted/i);
        }
      }

      // Late rejection of the detached unlink promise MUST be swallowed (0 unhandled rejections).
      rejectHangingUnlink?.(new Error("LATE_EIO_UNLINK_AFTER_ABORT"));
      await new Promise<void>((r) => setTimeout(r, 20));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A2 #3: finally error-path unlink cancels immediately on AbortSignal and stays bounded without hanging forever", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r20-04-finally-unlink-"));
    try {
      const memDir = join(tmp, "mem-finally-unlink");
      const tokenPath = join(memDir, ".cimedic-store-instance-id");
      const ac = new AbortController();
      let unlinkCalls = 0;
      let rejectLateUnlink: ((err: Error) => void) | null = null;

      const fsOps: Partial<HostStoreFsPromisesOps> = {
        lstat: async () => ({ isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, size: 0 }),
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
              stat: async () => ({ isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: 0 }),
              read: async () => ({ bytesRead: 0, buffer: Buffer.alloc(0) }),
              write: async () => {
                ac.abort();
                const e = new Error("ENOSPC_TMP_WRITE") as NodeJS.ErrnoException;
                e.code = "ENOSPC";
                throw e;
              },
              sync: async () => undefined,
              close: async () => undefined,
            };
          }
          throw new Error(`unexpected open ${p}`);
        },
        link: async () => undefined,
        unlink: async () => {
          unlinkCalls += 1;
          await new Promise<void>((_res, rej) => {
            rejectLateUnlink = rej;
          });
        },
      };

      const p = resolvePersistentHostStoreIdentityAsync({
        store: "sqlite",
        dataDir: memDir,
        createIfMissing: true,
        signal: ac.signal,
        fsOps,
      });

      const outcome = await Promise.race([
        p.then(
          () => ({ settled: true as const, ok: true as const }),
          (err) => ({ settled: true as const, ok: false as const, err }),
        ),
        new Promise<{ settled: false }>((r) => setTimeout(() => r({ settled: false }), 150)),
      ]);

      expect(outcome.settled, "finally error-path unlink MUST NOT hang when signal is aborted").toBe(true);
      expect(unlinkCalls).toBe(1);
      rejectLateUnlink?.(new Error("LATE_FINALLY_UNLINK_EIO"));
      await new Promise<void>((r) => setTimeout(r, 20));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1 Imp #1: concurrent reader hitting EEXIST on fsp.link MUST fsync parent directory BEFORE returning the published identity", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r20-04-eexist-fsync-"));
    try {
      const memDir = join(tmp, "mem-eexist-fsync");
      const tokenPath = join(memDir, ".cimedic-store-instance-id");
      const winnerToken = "a".repeat(64);
      const events: string[] = [];
      let tokenExists = false;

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
            if (!tokenExists) {
              const e = new Error("ENOENT") as NodeJS.ErrnoException;
              e.code = "ENOENT";
              throw e;
            }
            const bufData = Buffer.from(`${winnerToken}\n`, "utf8");
            return {
              stat: async () => ({
                isDirectory: () => false,
                isFile: () => true,
                isSymbolicLink: () => false,
                size: bufData.length,
              }),
              read: async (buf: Uint8Array, offset: number, length: number, position: number | null) => {
                events.push("read_winner_token");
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
          if (p.includes("identity.tmp.")) {
            return {
              stat: async () => ({ isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: 65 }),
              read: async () => ({ bytesRead: 0, buffer: Buffer.alloc(0) }),
              write: async () => ({ bytesWritten: 65 }),
              sync: async () => undefined,
              close: async () => undefined,
            };
          }
          throw new Error(`unexpected open ${p}`);
        },
        link: async () => {
          // Simulate concurrent starter winning the race right before this link executes!
          tokenExists = true;
          events.push("link_eexist");
          const e = new Error("EEXIST") as NodeJS.ErrnoException;
          e.code = "EEXIST";
          throw e;
        },
        unlink: async () => {
          events.push("unlink_tmp");
        },
      };

      const identity = await resolvePersistentHostStoreIdentityAsync({
        store: "sqlite",
        dataDir: memDir,
        createIfMissing: true,
        fsOps,
      });

      expect(identity).toBeTruthy();
      expect(
        events.includes("dir_sync"),
        `EEXIST concurrent reader MUST fsync parent dir before returning identity; events=${JSON.stringify(events)}`,
      ).toBe(true);
      expect(events.indexOf("dir_sync")).toBeGreaterThan(events.indexOf("link_eexist"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A2 #3: hanging post-link unlink without AbortSignal is bounded by cleanup timeout, detaches late rejection, and returns published identity", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r20-04-unlink-bounded-"));
    try {
      const memDir = join(tmp, "mem-unlink-bounded");
      const tokenPath = join(memDir, ".cimedic-store-instance-id");
      const files = new Map<string, Buffer>();
      let rejectLateUnlink: ((err: Error) => void) | null = null;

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
              sync: async () => undefined,
              close: async () => undefined,
            };
          }
          if (p === tokenPath) {
            const e = new Error("ENOENT") as NodeJS.ErrnoException;
            e.code = "ENOENT";
            throw e;
          }
          if (p.includes("identity.tmp.")) {
            let written = Buffer.alloc(0);
            return {
              stat: async () => ({ isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: written.length }),
              read: async () => ({ bytesRead: 0, buffer: Buffer.alloc(0) }),
              write: async (data: string | Uint8Array) => {
                const chunk = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
                written = Buffer.concat([written, chunk]);
                files.set(p, written);
                return { bytesWritten: chunk.length };
              },
              sync: async () => undefined,
              close: async () => undefined,
            };
          }
          throw new Error(`unexpected open ${p}`);
        },
        link: async (src: string, dst: string) => {
          files.set(dst, files.get(src) ?? Buffer.alloc(0));
        },
        unlink: async () => {
          await new Promise<void>((_res, rej) => {
            rejectLateUnlink = rej;
          });
        },
      };

      const p = resolvePersistentHostStoreIdentityAsync({
        store: "sqlite",
        dataDir: memDir,
        createIfMissing: true,
        fsOps,
      });

      const outcome = await Promise.race([
        p.then((val) => ({ settled: true as const, val })),
        new Promise<{ settled: false }>((r) => setTimeout(() => r({ settled: false }), 500)),
      ]);
      expect(outcome.settled, "hanging post-link unlink MUST time out within bounded cleanup budget").toBe(true);
      if (outcome.settled) {
        expect(outcome.val).toBeTruthy();
      }

      rejectLateUnlink?.(new Error("LATE_BOUNDED_UNLINK_EIO"));
      await new Promise<void>((r) => setTimeout(r, 20));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
