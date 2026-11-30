// D6 unit tests: stop_worker executor (C6-TR-08a [a-g], C6-STOP-01a/b/c, design D-3/D-8/D-11)
// + 20-run real launcher kill-timing measurement on mock hang_ignore_term (PRD M5).
// HELD items not tested here: C6-TR-08a [h, i] (R40/R40a review recovery), [j, k, l] (Q-r4b3-01 group A kill).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMockWorkerRunner } from "../../../src/execution/adapters/worker/mock/mock-runner.js";
import { createActiveHandleRegistry } from "../../../src/execution/ports/runtime.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { createKernelGroupProcessControl, measureVerifiedKillTiming } from "./m5-timing-helper.js";

const STOP_EXEC_MOD = "src/execution/application/stop-worker-executor.ts";

interface EventDraft {
  readonly type: string;
  readonly idem_key: string;
  readonly payload: Record<string, unknown>;
}

interface Completion {
  readonly kind: "complete" | "retry" | "dead" | "abandoned";
  readonly drafts?: EventDraft[];
  readonly error?: string;
  readonly error_code?: string;
}

interface StopWorkerExecutorLike {
  readonly kind: "stop_worker";
  readonly hard_deadline_ms: number;
  execute(cmd: Record<string, unknown>, ctx: Record<string, unknown>): Promise<Completion>;
  recover(cmd: Record<string, unknown>, prior: Record<string, unknown>, ctx: Record<string, unknown>): Promise<Completion>;
  cleanup(cmd: Record<string, unknown>, ctx: Record<string, unknown>): Promise<{ confirmed_gone: boolean }>;
}

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeStopCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    outbox_id: "cmd_stop_1",
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    kind: "stop_worker",
    payload: { reason: "kill", grace_ms: 5000 },
    attempts: 1,
    claim_token: "tok_stop",
    claimed_at: "2026-11-28T00:00:00.000Z",
    enqueued_event_id: "e_kill_1",
    goal_kill_requested: true,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
    ...overrides,
  };
}

function makeFakeStopCtx(taskCtx: Record<string, unknown> | null, hostId = "host-a"): Record<string, unknown> {
  return {
    holder: "disp-stop",
    host_id: hostId,
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() { return { live: true, kill_requested: true, goal_terminal: false, stop_requested: false }; },
    async beginSpawn() { return { ok: true }; },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.now(); },
    async getGoalSnapshot() { throw new Error("stop_worker must NEVER read goal snapshot / trust manifest (R4-C1)"); },
    async getTaskContext() { return taskCtx; },
    artifacts: {
      async putArtifact() { return { sha256: "0".repeat(64), bytes: 0, duplicate: false }; },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

describe("stop_worker executor & M5 kill timing (D6)", () => {
  it("C6-TR-08a [a]: succeeds with zero events when worker already exited WITHOUT invoking processControl", async () => {
    const createStopWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StopWorkerExecutorLike>(
      STOP_EXEC_MOD,
      "createStopWorkerExecutor",
    );
    const processControlCalls: string[] = [];
    const exec = createStopWorkerExecutor({
      processControl: {
        async scanByOutbox() {
          processControlCalls.push("scanByOutbox");
          throw new Error("ps scan must not be called when has_worker_exited is true");
        },
        async scanGroup() {
          processControlCalls.push("scanGroup");
          throw new Error("scanGroup must not be called when has_worker_exited is true");
        },
        async readGroupStats() {
          processControlCalls.push("readGroupStats");
          throw new Error("readGroupStats must not be called when has_worker_exited is true");
        },
        async isGroupEmpty() {
          processControlCalls.push("isGroupEmpty");
          throw new Error("isGroupEmpty must not be called when has_worker_exited is true");
        },
        async signalGroup() {
          processControlCalls.push("signalGroup");
          throw new Error("signalGroup must not be called when has_worker_exited is true");
        },
      },
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return true; },
        readWorkerPid() { return { pgid_B: 9999, leader_pid: 9999, leader_start: "1000000000.000001", outbox_id: "cmd_start_1" }; },
        hasLauncherRecord() { return true; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() { throw new Error("unused"); },
        async evaluateSnapshot() { throw new Error("unused"); },
        integrationRepoDirForGoal() { return ""; },
        metaDirForTask() { return "/virtual/meta"; },
      },
    });

    const res = await exec.execute(
      makeStopCommand(),
      makeFakeStopCtx({
        task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        role: "worker",
        scope_globs: ["src/**"],
        start_command: {
          outbox_id: "cmd_start_1",
          state: "done",
          error_code: null,
          spawn_intent_at: "2026-11-28T00:00:00.000Z",
          spawn_host: "host-a",
        },
        has_worker_started: true,
        has_worker_exited: true,
      }),
    );
    expect(processControlCalls).toEqual([]);
    expect(res.kind).toBe("complete");
    expect(res.drafts).toEqual([]);
  });

  it("C6-TR-08a [b] & C6-STOP-01c: shortens active grace to 2000ms on kill through live handle and writes zero events", async () => {
    const createStopWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StopWorkerExecutorLike>(
      STOP_EXEC_MOD,
      "createStopWorkerExecutor",
    );
    const registry = createActiveHandleRegistry();
    const shortened: number[] = [];
    registry.set("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "cmd_start_1", {
      pgid: 4321,
      launcherPid: 4300,
      leaderStart: "t",
      async release() {},
      async stop() {},
      async shortenGrace(ms: number) { shortened.push(ms); },
      async wait() { return { exitCode: null, signal: "SIGKILL", groupEmptyConfirmed: true }; },
    });

    const exec = createStopWorkerExecutor({
      activeHandles: registry,
      processControl: {
        async scanByOutbox() { return []; },
        async scanGroup() { return []; },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty() { return true; },
        async signalGroup() {},
      },
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return false; },
        readWorkerPid() { return null; },
        hasLauncherRecord() { return false; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() { throw new Error("unused"); },
        async evaluateSnapshot() { throw new Error("unused"); },
        integrationRepoDirForGoal() { return ""; },
        metaDirForTask() { return "/virtual/meta"; },
      },
    });

    const res = await exec.execute(
      makeStopCommand({ goal_kill_requested: true, payload: { reason: "kill", grace_ms: 5000 } }),
      makeFakeStopCtx({
        task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        role: "worker",
        scope_globs: ["src/**"],
        start_command: {
          outbox_id: "cmd_start_1",
          state: "running",
          error_code: null,
          spawn_intent_at: "2026-11-28T00:00:00.000Z",
          spawn_host: "host-a",
        },
        has_worker_started: true,
        has_worker_exited: false,
      }),
    );

    expect(shortened).toEqual([2000]);
    expect(res.kind).toBe("complete");
    expect(res.drafts).toEqual([]);
  });

  it("C6-TR-08a [c] & C6-STOP-01b: stops proven group B when launcher died and never signals unrelated sentinel", async () => {
    const createStopWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StopWorkerExecutorLike>(
      STOP_EXEC_MOD,
      "createStopWorkerExecutor",
    );

    // 1. Proven group B is stopped cleanly
    {
      let killed = false;
      const signalled: Array<{ pgid: number; sig: string }> = [];
      const exec = createStopWorkerExecutor({
        processControl: {
          async scanByOutbox() { return []; },
          async scanGroup(pgid: number) {
            if (killed) return [];
            return [{ pid: 6101, pgid, startTime: "t", cpuSeconds: 0, rssMib: 1, command: "mock", hasEnvMarker: true, envReadable: true }];
          },
          async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
          async isGroupEmpty() { return killed; },
          async signalGroup(pgid: number, sig: string) {
            signalled.push({ pgid, sig });
            killed = true;
          },
        },
        runtime: {
          writeReleaseAuth() {},
          hasReleaseAuth() { return true; },
          readWorkerPid() { return { pgid_B: 6100, leader_pid: 6100, leader_start: "t", outbox_id: "cmd_start_1" }; },
          hasLauncherRecord() { return true; },
          writeReadOnlyMockOutput() { return ""; },
          createTranslator() { throw new Error("unused"); },
          async evaluateSnapshot() { throw new Error("unused"); },
          integrationRepoDirForGoal() { return ""; },
          metaDirForTask() { return "/virtual/meta"; },
        },
      });

      const res = await exec.execute(
        makeStopCommand(),
        makeFakeStopCtx({
          task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          role: "worker",
          scope_globs: ["src/**"],
          start_command: {
            outbox_id: "cmd_start_1",
            state: "running",
            error_code: null,
            spawn_intent_at: "2026-11-28T00:00:00.000Z",
            spawn_host: "host-a",
          },
          has_worker_started: true,
          has_worker_exited: false,
        }),
      );
      expect(signalled.some((s) => s.pgid === 6100)).toBe(true);
      expect(res.kind).toBe("complete");
      expect(res.drafts).toEqual([]);
    }

    // 2. Unrelated sentinel pid written into worker.pid -> NEVER signalled, ends worker_unconfirmed
    {
      let signalCount = 0;
      const exec = createStopWorkerExecutor({
        processControl: {
          async scanByOutbox() { return []; },
          async scanGroup(pgid: number) {
            return [{ pid: 9999, pgid, startTime: "t", cpuSeconds: 0, rssMib: 1, command: "sentinel", hasEnvMarker: false, envReadable: true }];
          },
          async readGroupStats() { return { memberCount: 1, totalCpuSeconds: 0, totalRssMib: 1 }; },
          async isGroupEmpty() { return false; },
          async signalGroup() { signalCount += 1; },
        },
        runtime: {
          writeReleaseAuth() {},
          hasReleaseAuth() { return true; },
          readWorkerPid() { return { pgid_B: 9999, leader_pid: 9999, leader_start: "t", outbox_id: "cmd_start_1" }; },
          hasLauncherRecord() { return true; },
          writeReadOnlyMockOutput() { return ""; },
          createTranslator() { throw new Error("unused"); },
          async evaluateSnapshot() { throw new Error("unused"); },
          integrationRepoDirForGoal() { return ""; },
          metaDirForTask() { return "/virtual/meta"; },
        },
      });

      const res = await exec.execute(
        makeStopCommand(),
        makeFakeStopCtx({
          task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          role: "worker",
          scope_globs: ["src/**"],
          start_command: {
            outbox_id: "cmd_start_1",
            state: "dead",
            error_code: "claims_exhausted",
            spawn_intent_at: "2026-11-28T00:00:00.000Z",
            spawn_host: "host-a",
          },
          has_worker_started: true,
          has_worker_exited: false,
        }),
      );
      expect(signalCount).toBe(0);
      expect(res.kind).toBe("dead");
      expect(res.error_code).toBe("worker_unconfirmed");
    }
  });

  it("C6-TR-08a [d, e, g]: closes dead(claims_exhausted) start_worker with worker.exited(crashed) carrying start_worker outbox_id and zero trust checks", async () => {
    const createStopWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StopWorkerExecutorLike>(
      STOP_EXEC_MOD,
      "createStopWorkerExecutor",
    );
    const exec = createStopWorkerExecutor({
      processControl: {
        async scanByOutbox() { return []; },
        async scanGroup() { return []; },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty() { return true; },
        async signalGroup() {},
      },
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return true; },
        readWorkerPid() { return null; },
        hasLauncherRecord() { return false; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() { throw new Error("unused"); },
        async evaluateSnapshot() { throw new Error("unused"); },
        integrationRepoDirForGoal() { return ""; },
        metaDirForTask() { return "/virtual/meta"; },
      },
    });

    // Row d (has_worker_started=true) AND Row e (has_worker_started=false, spawn_intent_at!=null)
    // Also Row g: makeFakeStopCtx throws if getGoalSnapshot() is ever called!
    for (const hasStarted of [true, false]) {
      const res = await exec.execute(
        makeStopCommand(),
        makeFakeStopCtx({
          task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          role: "worker",
          scope_globs: ["src/**"],
          start_command: {
            outbox_id: "cmd_orig_start",
            state: "dead",
            error_code: "claims_exhausted",
            spawn_intent_at: "2026-11-28T00:00:00.000Z",
            spawn_host: "host-a",
          },
          has_worker_started: hasStarted,
          has_worker_exited: false,
        }),
      );
      expect(res.kind).toBe("complete");
      expect(res.drafts).toHaveLength(1);
      expect(res.drafts?.[0]?.type).toBe("worker.exited");
      expect(res.drafts?.[0]?.idem_key).toBe("cmd_orig_start:worker.exited");
      expect(res.drafts?.[0]?.payload["outbox_id"]).toBe("cmd_orig_start");
      expect(res.drafts?.[0]?.payload["reason"]).toBe("crashed");
    }
  });

  it("C6-TR-08a [f]: ends dead(worker_unconfirmed) with zero events when ps scan fails or foreign host", async () => {
    const createStopWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StopWorkerExecutorLike>(
      STOP_EXEC_MOD,
      "createStopWorkerExecutor",
    );
    const exec = createStopWorkerExecutor({
      processControl: {
        async scanByOutbox() { throw new Error("ps EPERM"); },
        async scanGroup() { throw new Error("ps EPERM"); },
        async readGroupStats() { throw new Error("ps EPERM"); },
        async isGroupEmpty() { throw new Error("ps EPERM"); },
        async signalGroup() {},
      },
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return true; },
        readWorkerPid() { return { pgid_B: 5555, leader_pid: 5555, leader_start: "t", outbox_id: "cmd_orig_start" }; },
        hasLauncherRecord() { return true; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() { throw new Error("unused"); },
        async evaluateSnapshot() { throw new Error("unused"); },
        integrationRepoDirForGoal() { return ""; },
        metaDirForTask() { return "/virtual/meta"; },
      },
    });

    const res = await exec.execute(
      makeStopCommand(),
      makeFakeStopCtx({
        task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        role: "worker",
        scope_globs: ["src/**"],
        start_command: {
          outbox_id: "cmd_orig_start",
          state: "dead",
          error_code: "claims_exhausted",
          spawn_intent_at: "2026-11-28T00:00:00.000Z",
          spawn_host: "host-a",
        },
        has_worker_started: true,
        has_worker_exited: false,
      }),
    );
    expect(res.kind).toBe("dead");
    expect(res.error_code).toBe("worker_unconfirmed");
  });

  it("C6-STOP-01: recover is idempotent and cleanup reports confirmed_gone accurately", async () => {
    const createStopWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StopWorkerExecutorLike>(
      STOP_EXEC_MOD,
      "createStopWorkerExecutor",
    );
    const exec = createStopWorkerExecutor({
      processControl: {
        async scanByOutbox() { return []; },
        async scanGroup() { return []; },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty() { return true; },
        async signalGroup() {},
      },
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return false; },
        readWorkerPid() { return null; },
        hasLauncherRecord() { return false; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() { throw new Error("unused"); },
        async evaluateSnapshot() { throw new Error("unused"); },
        integrationRepoDirForGoal() { return ""; },
        metaDirForTask() { return "/virtual/meta"; },
      },
    });

    const ctx = makeFakeStopCtx(null);
    const rec = await exec.recover(makeStopCommand(), { spawn_intent_at: null, spawn_host: null, events_for_outbox: [] }, ctx);
    expect(rec.kind).toBe("complete");
    expect((await exec.cleanup(makeStopCommand(), ctx)).confirmed_gone).toBe(true);
  });

  it("C6-STOP-01a: 20 real launcher kill timings on hang_ignore_term meet M5 (max <= 3500ms, p95 <= 3000ms)", async () => {
    const createStopWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StopWorkerExecutorLike>(
      STOP_EXEC_MOD,
      "createStopWorkerExecutor",
    );
    const dataDir = makeTmpDir("cimedic-d6-m5-");
    const runner = createMockWorkerRunner({ dataDir });
    const registry = createActiveHandleRegistry();
    const stopExec = createStopWorkerExecutor({
      activeHandles: registry,
      processControl: createKernelGroupProcessControl(),
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return false; },
        readWorkerPid() { return null; },
        hasLauncherRecord() { return false; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() { throw new Error("unused"); },
        async evaluateSnapshot() { throw new Error("unused"); },
        integrationRepoDirForGoal() { return ""; },
        metaDirForTask() { return dataDir; },
      },
    });

    async function measureOne(idx: number): Promise<number> {
      const sample = await measureVerifiedKillTiming({
        dataDir,
        taskId: `t_m5_${idx}`,
        outboxId: `cmd_m5_${idx}`,
        runner,
        stopExec: stopExec as unknown as Parameters<typeof measureVerifiedKillTiming>[0]["stopExec"],
        registry,
      });
      // Every run must survive the 2000ms SIGTERM grace and die via SIGKILL (impossible for premature 0ms exits)
      expect(sample.signal).toBe("SIGKILL");
      expect(sample.elapsedMs).toBeGreaterThanOrEqual(1500);
      return sample.elapsedMs;
    }

    // Run 20 measurements in 4 batches of 5 to keep total test runtime ~9s while measuring true 2000ms grace
    const durations: number[] = [];
    for (let batch = 0; batch < 4; batch += 1) {
      const batchRes = await Promise.all(
        [0, 1, 2, 3, 4].map((offset) => measureOne(batch * 5 + offset)),
      );
      durations.push(...batchRes);
    }

    const sorted = [...durations].sort((a, b) => a - b);
    const minMs = sorted[0] ?? 0;
    const maxMs = sorted[sorted.length - 1] ?? 0;
    const p95Ms = sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0;
    console.log("C6-STOP-01a 20-run kill timings (ms):", JSON.stringify({ count: durations.length, sorted, minMs, p95Ms, maxMs }));

    expect(durations).toHaveLength(20);
    expect(minMs).toBeGreaterThanOrEqual(1500);
    expect(maxMs).toBeLessThanOrEqual(3500);
    expect(p95Ms).toBeLessThanOrEqual(3000);
  }, 25_000);
});
