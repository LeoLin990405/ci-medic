// R42-02 (A1 #2 + A2 Imp #2): the slot kernel-lock open-fd inode proof must fail closed when EITHER the
// pre-open or the post-open /dev/fd scan cannot complete. A failed pre-open scan must never degrade to an
// empty set that lets the publisher's OWN lockFd vouch for an impostor connection: acquisition is rejected
// immediately with 0 critical-section entries. The post-open candidate set must also explicitly exclude
// lockFd, so a scan that only sees the hold fd can never prove a NEW SQLite connection.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { acquireSlotLock, type SlotLockHooks } from "../../../src/control/adapters/cli/trap/slots.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function makeSlotDir(name: string): string {
  const slotDir = join(tmp(name), "slot");
  mkdirSync(slotDir, { recursive: true });
  return slotDir;
}

describe("R42-02: a failed /dev/fd scan on either side of the SQLite open rejects the slot lock", () => {
  it("rejects acquisition when the PRE-open scan fails even though the POST-open scan succeeds", () => {
    const slotDir = makeSlotDir("r42-02-pre-fail");
    let enteredCriticalSection = false;
    let dbOpened = false;
    const hooks = {
      onAfterKernelLockOpen() {
        dbOpened = true;
      },
      onSqliteTransactionHeld() {
        enteredCriticalSection = true;
      },
      scanInodeFds(info: { dev: bigint; ino: bigint; phase: "pre-open" | "post-open" }): Set<number> {
        if (info.phase === "pre-open") throw new Error("simulated /dev/fd read failure (pre-open)");
        // Post-open scan "succeeds" and sees the hold fd: without fail-closed pre-scan handling this
        // would be treated as a newly opened SQLite fd on the verified inode.
        return new Set<number>();
      },
    } as SlotLockHooks;
    const res = acquireSlotLock(slotDir, process.pid, () => false, hooks);
    expect(res.ok, "a failed pre-open scan must reject lock acquisition").toBe(false);
    expect(res.message, res.message).toMatch(/pre-open.*scan failed|scan failed.*pre-open/i);
    expect(dbOpened, "no SQLite connection may be opened after a failed pre-open scan").toBe(false);
    expect(enteredCriticalSection, "the critical section must never be entered").toBe(false);
    expect(existsSync(join(slotDir, ".lock")), "no .lock may be published").toBe(false);
  }, 30_000);

  it("rejects acquisition when the POST-open scan fails after a successful pre-open scan", () => {
    const slotDir = makeSlotDir("r42-02-post-fail");
    let enteredCriticalSection = false;
    const hooks = {
      onSqliteTransactionHeld() {
        enteredCriticalSection = true;
      },
      scanInodeFds(info: { dev: bigint; ino: bigint; phase: "pre-open" | "post-open" }): Set<number> {
        if (info.phase === "post-open") throw new Error("simulated /dev/fd read failure (post-open)");
        return new Set<number>();
      },
    } as SlotLockHooks;
    const res = acquireSlotLock(slotDir, process.pid, () => false, hooks);
    expect(res.ok, "a failed post-open scan must reject lock acquisition").toBe(false);
    expect(res.message, res.message).toMatch(/post-open.*scan failed|scan failed.*post-open/i);
    expect(enteredCriticalSection, "the critical section must never be entered").toBe(false);
    expect(existsSync(join(slotDir, ".lock")), "no .lock may be published").toBe(false);
  }, 30_000);

  it("never lets lockFd itself vouch for the connection: a post-open scan seeing ONLY the hold fd is rejected", () => {
    const slotDir = makeSlotDir("r42-02-lockfd-excluded");
    let holdFd = -1;
    let enteredCriticalSection = false;
    const hooks = {
      onBeforeKernelLockOpen(info: { holdFd: number; dbPath: string }) {
        holdFd = info.holdFd;
      },
      onSqliteTransactionHeld() {
        enteredCriticalSection = true;
      },
      scanInodeFds(info: { dev: bigint; ino: bigint; phase: "pre-open" | "post-open" }): Set<number> {
        if (info.phase === "pre-open") return new Set<number>();
        // The post-open scan "sees" only the publisher's own hold fd on the verified inode. The NEW
        // connection opened nothing provable, so acquisition must fail closed.
        return new Set<number>([holdFd]);
      },
    } as SlotLockHooks;
    const res = acquireSlotLock(slotDir, process.pid, () => false, hooks);
    expect(res.ok, "lockFd must be excluded from the new-connection candidate set").toBe(false);
    expect(res.message, res.message).toMatch(/opened no new fd/i);
    expect(enteredCriticalSection, "the critical section must never be entered").toBe(false);
    // The rejected attempt must not wedge the slot: an honest acquisition still succeeds afterwards.
    let honestEntered = false;
    const honest = acquireSlotLock(slotDir, process.pid, () => false, {
      onSqliteTransactionHeld() {
        honestEntered = true;
      },
    } as SlotLockHooks);
    try {
      expect(honest.ok, honest.message).toBe(true);
      expect(honestEntered).toBe(true);
    } finally {
      honest.release?.();
    }
  }, 30_000);

  it("honest acquisition with real scans on both sides still enters the critical section", () => {
    const slotDir = makeSlotDir("r42-02-honest");
    let enteredCriticalSection = false;
    const res = acquireSlotLock(slotDir, process.pid, () => false, {
      onSqliteTransactionHeld() {
        enteredCriticalSection = true;
      },
    } as SlotLockHooks);
    try {
      expect(res.ok, res.message).toBe(true);
      expect(enteredCriticalSection).toBe(true);
    } finally {
      res.release?.();
    }
  }, 30_000);
});
