// R17-04 (Auditor 1 C4, Auditor 2 C3 / C6-TR-09b, C6-TR-10b, R41, C2-PORT-05):
// 1. launcher.js MUST persist durable L0 breach intent STRICTLY BEFORE signaling Group B on L0 breach.
// 2. stopAndConfirmGroupB MUST NOT invoke onGroupASignaled pre-signal before Group A is actually signaled
//    and confirmed dead.
// 3. stop_worker MUST NEVER let `stoppedLiveGroupA` convert an `armed` or `breach_pending` L0 state into
//    ordinary `worker.exited{crashed}` — when Group A is killed before final breach-reason lands (leaving
//    `armed` or `breach_pending`), takeover `stop_worker` MUST remain `dead{worker_unconfirmed}` with
//    ZERO `worker.exited` written and L0 evidence preserved!
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import {
  createFsExecutionRuntime,
  createProcessControl,
  createStopWorkerExecutor,
  type ClaimedCommand,
  type ExecContext,
  type StopWorkerPayload,
} from "../../../src/execution/index.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pgidsToClean: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function formatSlot(obj: Record<string, unknown>): string {
  const raw = JSON.stringify(obj);
  return `${raw}${" ".repeat(1024 - Buffer.byteLength(raw, "utf8") - 1)}\n`;
}

afterEach(async () => {
  for (const pgid of pgidsToClean.splice(0)) {
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R17-04: Keep armed/breach_pending L0 state strictly unconfirmed; persist L0 intent before Group B kill", () => {
  it("launcher.js arms independent watchdog & forceStopGroupBWithRetry strictly BEFORE blocking L0 breach persistence (R18-01 / A1 #1, A2 #1)", () => {
    const launcherSrc = fs.readFileSync(path.resolve("src/execution/launcher.js"), "utf8");
    const fnStart = launcherSrc.indexOf("function triggerL0Kill(");
    expect(fnStart).toBeGreaterThan(-1);
    const fnBody = launcherSrc.slice(fnStart, fnStart + 900);
    const watchdogIdx = fnBody.indexOf("armSigkillWatchdog");
    const stopIdx = fnBody.indexOf("forceStopGroupBWithRetry");
    const persistIdx = Math.max(
      fnBody.indexOf("scheduleSupervisorL0BreachPersist"),
      fnBody.indexOf("persistSupervisorL0Breach"),
    );
    expect(watchdogIdx).toBeGreaterThan(-1);
    expect(stopIdx).toBeGreaterThan(-1);
    expect(persistIdx).toBeGreaterThan(-1);
    expect(watchdogIdx).toBeLessThan(persistIdx);
    expect(stopIdx).toBeLessThan(persistIdx);
  });

  it("stopAndConfirmGroupB does NOT fire onGroupASignaled before Group A SIGKILL succeeds & confirms dead (A2 C3)", async () => {
    let signaledCallbackCount = 0;
    const failingPc: ProcessControl = {
      async scanGroup(pgid) {
        if (pgid === 41000) {
          return [{
            pid: 41000,
            pgid: 41000,
            startTime: "1764332000.123456",
            command: "node launcher.js --outbox o_r17_04_ga",
            envReadable: true,
            hasEnvMarker: false,
          }];
        }
        return [];
      },
      async scanByOutbox() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return false; },
      async signalGroup() {
        throw new Error("EPERM: signalGroup failed");
      },
    };

    const res = await stopAndConfirmGroupB({
      processControl: failingPc,
      outboxId: "o_r17_04_ga",
      pidRecord: null,
      launcherRecord: {
        launcher_pid: 41000,
        launcher_start: "1764332000.123456",
        pgid_A: 41000,
        outbox_id: "o_r17_04_ga",
      },
      hasLauncherOnly: true,
      graceMs: 0,
      directSigkill: true,
      onGroupASignaled: () => {
        signaledCallbackCount += 1;
      },
    });

    expect(res.confirmedGone).toBe(false);
    expect(signaledCallbackCount).toBe(0);
  });

  it("takeover stop_worker killing live Group A while L0 state is `armed` OR `breach_pending` stays strictly `dead{worker_unconfirmed}` with ZERO worker.exited written (A1 C4, A2 C3)", async () => {
    for (const l0SlotState of ["armed", "breach_pending"] as const) {
      const root = makeTempDir(`cimedic-r17-04-${l0SlotState}-`);
      const dataDir = path.join(root, "data");
      const goalId = `g_r17_04_${l0SlotState}`;
      const taskId = `t_r17_04_${l0SlotState}`;
      const startOutboxId = `o_r17_04_${l0SlotState}_${Date.now()}_${process.pid}`;
      const runtime = createFsExecutionRuntime(dataDir);
      const metaDir = runtime.metaDirForTask(taskId, startOutboxId);
      const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
      const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });

      const session = await startLauncher({
        dataDir,
        metaDir,
        treeDir,
        tempDir,
        goalId,
        taskId,
        outboxId: startOutboxId,
        role: "worker",
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000);"],
        env: {},
        useSeatbelt: false,
      });
      sessionsToClean.push(session);
      const started = await session.release();
      pgidsToClean.push(session.launcherPid, started.pgid);

      const l0Path = path.join(metaDir, "l0-breach.json");
      if (l0SlotState === "breach_pending") {
        fs.writeFileSync(
          l0Path,
          formatSlot({
            v: 1,
            state: "breach_pending",
            outbox_id: startOutboxId,
            task_id: taskId,
            resource: "output",
          }),
          "utf8",
        );
      } else {
        // Live worker already has pre-reserved `state: "armed"` on disk!
        const parsed = JSON.parse(fs.readFileSync(l0Path, "utf8").trim()) as { state?: string };
        expect(parsed.state).toBe("armed");
      }

      // Takeover standalone stop_worker on exhausted start_worker while Group A + Group B are LIVE!
      // Previously, stopping live Group A set `stoppedLiveGroupA = true` and bypassed the `armed` check,
      // emitting ordinary `worker.exited{crashed}` and releasing capacity!
      const stopExec = createStopWorkerExecutor({
        processControl: createProcessControl(),
        runtime,
      });
      const stopCmd: ClaimedCommand<StopWorkerPayload> = {
        outbox_id: `o_r17_04_stop_${l0SlotState}_${Date.now()}`,
        goal_id: goalId,
        task_id: taskId,
        kind: "stop_worker",
        payload: { reason: "kill", grace_ms: 0 },
        attempts: 1,
        claim_token: `tok_r17_04_${l0SlotState}`,
        claimed_at: new Date().toISOString(),
        enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY86",
        goal_kill_requested: true,
        goal_terminal: false,
        spawn_intent_at: null,
        spawn_host: null,
      };
      const ctx: ExecContext = {
        holder: "disp-r17-04",
        host_id: "host-a",
        signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
        async assertLive() {
          return { live: true, kill_requested: true, goal_terminal: false, stop_requested: true };
        },
        async beginSpawn() { return { ok: true }; },
        async appendProgress() {},
        onWake() { return () => {}; },
        async pause() {},
        async nowMs() { return Date.now(); },
        async getGoalSnapshot() { throw new Error("stop_worker must never read goal snapshot"); },
        async getTaskContext() {
          return {
            task_id: taskId,
            role: "worker",
            scope_globs: ["src/**"],
            has_worker_started: true,
            has_worker_exited: false,
            start_command: {
              outbox_id: startOutboxId,
              state: "dead",
              error_code: "claims_exhausted",
              spawn_intent_at: new Date(Date.now() - 1000).toISOString(),
              spawn_host: "host-a",
            },
          };
        },
        artifacts: {
          async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
          async getArtifact() { return new Uint8Array(0); },
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        scope: { register() {} },
      };

      const res = await stopExec.execute(stopCmd, ctx);
      expect(res.kind, `l0SlotState=${l0SlotState} must stay dead{worker_unconfirmed}`).toBe("dead");
      if (res.kind === "dead") {
        expect(res.error_code).toBe("worker_unconfirmed");
      }
      const afterSlot = JSON.parse(fs.readFileSync(l0Path, "utf8").trim()) as { state?: string };
      expect(afterSlot.state).toBe(l0SlotState);
    }
  }, 15_000);
});
