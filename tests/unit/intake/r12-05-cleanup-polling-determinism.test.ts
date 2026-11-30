// R12-05 Canon TDD regression tests (Auditor 1 & Auditor 2 Run Results: full-concurrency stability):
// 1. Dead/non-existent PID checks (`defaultVerifyDescendantIdentity`, `defaultGetProcessStartTime`,
//    `defaultGetProcessPgid`) fast-path `ESRCH` natively via kill(pid, 0) without spawning slow Python
//    subprocesses under 17-worker Vitest CPU contention.
// 2. When a CPU-starved cleanup pass consumes the initial `maxWaitMs` budget while issuing a real `SIGKILL`
//    to an escaped descendant, `reconcilePendingPrecheckCleanups` runs post-kill verification passes and
//    confirms cleanup cleanly (`ok: true`) instead of spuriously failing with `escaped_descendants_alive`,
//    while still failing closed promptly when `SIGKILL` fails with `EPERM`.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  defaultGetProcessPgid,
  defaultGetProcessStartTime,
  defaultVerifyDescendantIdentity,
  reconcilePendingPrecheckCleanups,
} from "../../../src/intake/index.js";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

describe("R12-05 deterministic cleanup polling under CPU contention and fast ESRCH short-circuit", () => {
  it("A2 concurrency stability: dead PID checks short-circuit natively on ESRCH without spawning python3", () => {
    // Use a PID guaranteed not to exist (999994); native kill(pid, 0) -> ESRCH takes <1ms vs ~50-300ms for python3 spawn.
    const deadPid = 999994;
    expect(isPidAlive(deadPid)).toBe(false);

    const t0 = Date.now();
    for (let i = 0; i < 10; i += 1) {
      expect(defaultVerifyDescendantIdentity(deadPid, "pre_r12_05_esrch", "100.1")).toBe("gone");
      expect(defaultGetProcessStartTime(deadPid)).toBeNull();
      expect(defaultGetProcessPgid(deadPid)).toBeNull();
    }
    const elapsedMs = Date.now() - t0;
    // 30 native kill(pid, 0) checks MUST finish in well under 100ms (vs 1,500-9,000ms if spawning python3!).
    expect(elapsedMs, `30 ESRCH checks took ${elapsedMs}ms (must use native ESRCH short-circuit)`).toBeLessThan(100);
  });

  it("A2 concurrency stability: post-kill verification pass confirms cleanup even when CPU contention makes iteration 0 exceed maxWaitMs, while EPERM still fails closed", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r12-05-postkill-"));
    const strayPids: number[] = [];
    try {
      // Part A: Simulated CPU stall on iteration 0 eats > maxWaitMs while SIGKILL kills the live child ->
      // MUST run post-kill verification passes and return ok: true instead of spurious escaped_descendants_alive!
      const dataDirA = join(tmp, "data-a");
      const runIdA = `pre_r12_05_stall_${Date.now()}`;
      mkdirSync(join(dataDirA, "cli", "active-precheck"), { recursive: true, mode: 0o700 });
      mkdirSync(join(dataDirA, "cli", "pending-cleanup"), { recursive: true, mode: 0o700 });
      writeFileSync(join(dataDirA, "cli", "active-precheck", `${runIdA}.scope`), "", { mode: 0o600 });
      const snapA = join(dataDirA, "cli", "precheck-snapshots", runIdA);
      mkdirSync(snapA, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(snapA, ".cimedic-snapshot.json"),
        JSON.stringify({ run_id: runIdA, pgid: 999993, env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runIdA}` }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(dataDirA, "cli", "pending-cleanup", `pg-999993-${runIdA}.json`),
        JSON.stringify({
          run_id: runIdA,
          pgid: 999993,
          launcher_pid: 999993,
          launcher_start_time: "100.1",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runIdA}`,
          snapshot_parent: snapA,
          confinement_kind: "custom",
        }),
        { mode: 0o600 },
      );

      const victim = spawn("/bin/sleep", ["25"], { detached: true, stdio: "ignore" });
      const victimPid = victim.pid!;
      strayPids.push(victimPid);
      expect(isPidAlive(victimPid)).toBe(true);

      let scanCalls = 0;
      const resA = await reconcilePendingPrecheckCleanups(dataDirA, {
        maxWaitMs: 60,
        pollMs: 10,
        scanRunIdDescendants: () => {
          scanCalls += 1;
          if (scanCalls === 1) {
            // Simulate heavy 17-worker CPU stall consuming > maxWaitMs during pass 0 BEFORE SIGKILL is sent!
            const stallUntil = Date.now() + 90;
            while (Date.now() < stallUntil) {
              // spin
            }
          }
          return isPidAlive(victimPid)
            ? { status: "alive_found", pids: [victimPid], pidStartTimes: { [victimPid]: "s1" } }
            : { status: "confirmed_empty" };
        },
        verifyDescendantIdentity: (pid) => (pid === victimPid && isPidAlive(victimPid) ? "match" : "gone"),
        signalDescendant: (pid, sig) => {
          process.kill(pid, sig);
        },
      });

      expect(resA.ok, `post-kill re-check MUST confirm cleanup after CPU-stalled kill pass: ${JSON.stringify(resA)}`).toBe(
        true,
      );
      expect(isPidAlive(victimPid)).toBe(false);
      expect(existsSync(snapA)).toBe(false);

      // Part B: When SIGKILL fails with EPERM (no kill succeeded), MUST fail closed within maxWaitMs!
      const dataDirB = join(tmp, "data-b");
      const runIdB = `pre_r12_05_eperm_${Date.now()}`;
      mkdirSync(join(dataDirB, "cli", "active-precheck"), { recursive: true, mode: 0o700 });
      mkdirSync(join(dataDirB, "cli", "pending-cleanup"), { recursive: true, mode: 0o700 });
      writeFileSync(join(dataDirB, "cli", "active-precheck", `${runIdB}.scope`), "", { mode: 0o600 });
      writeFileSync(
        join(dataDirB, "cli", "pending-cleanup", `pg-999992-${runIdB}.json`),
        JSON.stringify({
          run_id: runIdB,
          pgid: 999992,
          launcher_pid: 999992,
          launcher_start_time: "100.1",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runIdB}`,
          snapshot_parent: null,
          confinement_kind: "custom",
        }),
        { mode: 0o600 },
      );

      const resB = await reconcilePendingPrecheckCleanups(dataDirB, {
        maxWaitMs: 80,
        pollMs: 15,
        scanRunIdDescendants: () => ({ status: "alive_found", pids: [888888], pidStartTimes: { 888888: "s2" } }),
        verifyDescendantIdentity: (pid) => (pid === 888888 ? "match" : "gone"),
        signalDescendant: () => {
          const e = new Error("EPERM") as Error & { code: string };
          e.code = "EPERM";
          throw e;
        },
      });
      expect(resB.ok).toBe(false);
      expect(resB.blocked[0]?.reason).toMatch(/escaped_descendants_alive/);
    } finally {
      for (const p of strayPids) {
        if (isPidAlive(p)) {
          try {
            process.kill(p, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
