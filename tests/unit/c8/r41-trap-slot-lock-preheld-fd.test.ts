// R41-03 (A1 #3 + A2 #2): the open-fd inode proof must bind the kernel lock to the NEWLY opened
// DatabaseSync connection's OWN fd. A process that already holds an unrelated open fd on the verified
// `.lock.flock` inode must not vouch for an impostor connection opened during a mid-open name swap:
// the pre-open fd snapshot is subtracted from the post-open scan, and the captured new fd is re-verified
// by direct fstat after BEGIN EXCLUSIVE. Darwin keeps opening the anchored flockRef (never /dev/fd/N).
import { closeSync, constants as fsConstants, existsSync, mkdirSync, openSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { acquireSlotLock, type SlotLockHooks } from "../../../src/control/adapters/cli/trap/slots.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function beginExclusiveThrows(filePath: string): boolean {
  const probe = new DatabaseSync(filePath);
  try {
    probe.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;");
    try {
      probe.exec("ROLLBACK;");
    } catch {
      // The exclusive transaction may already be rejected.
    }
    return false;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return /locked|busy/i.test(msg);
  } finally {
    try {
      probe.close();
    } catch {
      // ignore
    }
  }
}

describe("R41-03: the slot lock proof must bind the NEW SQLite connection's own fd", () => {
  it("rejects the mid-open impostor even when the process already holds another fd on the verified flock inode", () => {
    const base = tmp("r41-03-preheld");
    const slotDir = join(base, "slot");
    mkdirSync(slotDir, { recursive: true });
    const flockPath = join(slotDir, ".lock.flock");
    // Pre-create the real flock file (0o600, single-link) and HOLD an unrelated open fd on its inode
    // BEFORE acquireSlotLock runs, so an unrestricted open-fd scan always finds a matching descriptor.
    const seedFd = openSync(flockPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    closeSync(seedFd);
    const extraFd = openSync(flockPath, fsConstants.O_RDWR);
    const realAside = join(base, "real.flock");
    const impostorPath = join(base, "impostor.sqlite");
    const created = new DatabaseSync(impostorPath);
    created.exec("PRAGMA journal_mode=MEMORY;");
    created.close();
    let dbPath = "";
    let enteredCriticalSection = false;
    let originalBlocked = false;
    let impostorBlocked = false;
    const hooks = {
      onBeforeKernelLockOpen(info: { holdFd: number; dbPath: string }) {
        dbPath = info.dbPath;
        renameSync(flockPath, realAside);
        renameSync(impostorPath, flockPath);
      },
      onAfterKernelLockOpen() {
        if (!existsSync(flockPath) || !existsSync(realAside)) return;
        renameSync(flockPath, impostorPath);
        renameSync(realAside, flockPath);
      },
      onSqliteTransactionHeld() {
        enteredCriticalSection = true;
        originalBlocked = beginExclusiveThrows(flockPath);
        impostorBlocked = beginExclusiveThrows(impostorPath);
      },
    } as SlotLockHooks;
    const res = acquireSlotLock(slotDir, process.pid, () => false, hooks);
    try {
      if (process.platform === "darwin") {
        expect(dbPath, "darwin must open the anchored flockRef, never /dev/fd/N").toBe("./.lock.flock");
        expect(res.ok, "a pre-held matching fd must NOT vouch for the impostor connection").toBe(false);
        expect(enteredCriticalSection, "the impostor lock must never be trusted or entered").toBe(false);
        expect(beginExclusiveThrows(impostorPath), "the rejected impostor must not stay locked").toBe(false);
        // Honest acquisition must still succeed while the unrelated extra fd remains open.
        let honestOriginalBlocked = false;
        let honestImpostorBlocked = false;
        const honest = acquireSlotLock(slotDir, process.pid, () => false, {
          onSqliteTransactionHeld() {
            honestOriginalBlocked = beginExclusiveThrows(flockPath);
            honestImpostorBlocked = beginExclusiveThrows(impostorPath);
          },
        } as SlotLockHooks);
        try {
          expect(honest.ok, honest.message).toBe(true);
          expect(honestOriginalBlocked, "the un-swapped lock must block other openers").toBe(true);
          expect(honestImpostorBlocked, "the impostor must not hold the kernel lock").toBe(false);
        } finally {
          honest.release?.();
        }
      } else {
        // Linux opens the pinned hold fd (/proc/self/fd/N), so the name swap cannot redirect SQLite.
        expect(res.ok, res.message).toBe(true);
        expect(dbPath, res.message).toMatch(/^\/proc\/self\/fd\/\d+$/);
        expect(originalBlocked, "the verified flock inode must remain the locked database").toBe(true);
        expect(impostorBlocked, "the file swapped in under the flock name must not hold the kernel lock").toBe(false);
      }
    } finally {
      res.release?.();
      closeSync(extraFd);
    }
  }, 30_000);
});