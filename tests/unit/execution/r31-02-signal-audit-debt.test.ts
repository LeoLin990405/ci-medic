// R31-02 (A2 step C1 + I4): wiring the durable out-of-band signal-audit debt writer must NOT turn
// onSignalSent into dead code — the R12-01 / R13-02 "never drop a delivered signal's audit callback"
// contract holds at EVERY production call site (fire-and-forget, non-blocking). The debt row and the
// async audit row must carry identical fields, and a debt write failure must be observable (warn),
// never silently swallowed, while the stop path still returns on time.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  stopAndConfirmGroupB,
  type SignalTimestampMeta,
} from "../../../src/execution/application/stop-group-b.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { readLifecycleFromDir } from "../../../src/execution/adapters/lifecycle/recorder.js";
import type { ProcessControl, ProcessSignal, ScannedProcess } from "../../../src/execution/ports/process-control.js";

const START = "1764200000.000701";
const OUTBOX = "o_r31_02";

function monoNow(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

function member(pid: number, pgid: number): ScannedProcess {
  return {
    pid,
    pgid,
    startTime: START,
    cpuSeconds: 0,
    rssMib: 1,
    command: `node --outbox ${OUTBOX}`,
    hasEnvMarker: true,
    envReadable: true,
  };
}

const tmpDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R31-02 signal-audit debt does not silence onSignalSent", () => {
  it("dispatches onSignalSent fire-and-forget even when persistSignalAuditDebt is wired, without blocking on a hung audit", async () => {
    const debt: Array<{ signal: ProcessSignal; pgid: number; meta: SignalTimestampMeta }> = [];
    let auditCalls = 0;
    const pc: ProcessControl = {
      async scanByOutbox() { return []; },
      async scanGroup(pgid) { return [member(pgid, pgid)]; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup() {},
      async isPidAlive() { return false; },
    };
    const before = monoNow();
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: OUTBOX,
      pidRecord: { pgid_B: 42000, leader_pid: 42000, leader_start: START, outbox_id: OUTBOX },
      launcherRecord: { launcher_pid: 41000, launcher_start: START, pgid_A: 41000, outbox_id: OUTBOX },
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMonoMs: monoNow() + 150,
      nowMonoMs: monoNow,
      pollIntervalMs: 5,
      singleScanTimeoutMs: 120_000,
      finalScanTimeoutMs: 120_000,
      onSignalSent: () => {
        auditCalls += 1;
        return new Promise<void>(() => {}); // hung fsync — must never block the stop return
      },
      persistSignalAuditDebt: (entries) => {
        for (const e of entries) debt.push(e);
      },
    });
    const elapsed = monoNow() - before;
    expect(elapsed, "stop must not block on the hung audit fsync").toBeLessThan(500);
    expect(debt.length, "the debt must still be persisted out-of-band").toBeGreaterThanOrEqual(1);
    expect(auditCalls, "R13-02: onSignalSent must still be dispatched when the debt writer is wired").toBeGreaterThanOrEqual(1);
    expect(res.reason).toBeTruthy();
  }, 10_000);

  it("persists debt rows with fields identical to the async signal-audit rows", async () => {
    const dataDir = makeTempDir("cimedic-r31-02-equiv-");
    const runtime = createFsExecutionRuntime(dataDir);
    const params = {
      role: "review" as const,
      goalId: "g_r31_02",
      taskId: "t_r31_02",
      outboxId: OUTBOX,
      pgid: 42000,
      signal: "SIGKILL" as const,
      phase: "head" as const,
      monotonicMs: 1_764_200_000_123,
      wallTs: "2026-11-30T05:00:00.123Z",
    };
    await runtime.recordSignalLifecycle(params);
    runtime.recordSignalLifecycleDebt(params);
    const rows = readLifecycleFromDir(dataDir, params.goalId, { task_id: params.taskId });
    const signalRows = rows.filter((r) => r.kind === "signal");
    expect(signalRows.length).toBe(2);
    const [a, b] = signalRows;
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    if (a && b) {
      expect(b.role).toBe(a.role);
      expect(b.goal_id).toBe(a.goal_id);
      expect(b.task_id).toBe(a.task_id);
      expect(b.outbox_id).toBe(a.outbox_id);
      expect(b.pgid).toBe(a.pgid);
      expect(b.signal).toBe(a.signal);
      expect(b.phase).toBe(a.phase);
      expect(b.monotonic_ms).toBe(a.monotonic_ms);
      expect(b.wall_ts).toBe(a.wall_ts);
      expect(b.source).toBe(a.source);
    }
  }, 10_000);

  it("emits a redacted warn when the durable debt write fails, and never throws past the stop deadline", () => {
    // A dataDir whose parent is a regular file makes the pinned lifecycle append throw.
    const root = makeTempDir("cimedic-r31-02-debtfail-");
    const blocker = path.join(root, "blocker");
    fs.writeFileSync(blocker, "not a dir", "utf8");
    const badDataDir = path.join(blocker, "data");
    const warnings: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const runtime = createFsExecutionRuntime(badDataDir, undefined, {
      warn: (event, fields) => warnings.push({ event, fields }),
    });
    expect(() =>
      runtime.recordSignalLifecycleDebt({
        role: "review",
        goalId: "g_r31_02_fail",
        taskId: "t_r31_02_fail",
        outboxId: OUTBOX,
        pgid: 42000,
        signal: "SIGKILL",
        monotonicMs: 1_764_200_000_123,
        wallTs: "2026-11-30T05:00:00.123Z",
      }),
    ).not.toThrow();
    expect(warnings.length, "a debt write failure must be observable, not silently swallowed").toBeGreaterThanOrEqual(1);
    const w = warnings[0];
    expect(w?.fields?.["outbox_id"]).toBe(OUTBOX);
    expect(w?.fields?.["pgid"]).toBe(42000);
    expect(w?.fields?.["signal"]).toBe("SIGKILL");
  }, 10_000);
});
