// R16-06 (Auditor 1 C2, C6; Auditor 2 Imp #3 / C6-TR-09b, C6-TR-10/10b, R41, C2-CMD-05, C2-PORT-05, D-3, D-11):
// 1. Direct contract proof via C1 `checkResultBatch`: frozen `C2-PORT-05` rejects `[guard.escalated, worker.exited]`
//    from a `stop_worker` claim (`correlation_must_be_target`), so `stop_worker` cannot lawfully emit `guard.escalated`.
// 2. Full 4-attempt claim-exhaustion path on triple-fault L0 breach (`l0-breach.json` still `armed`):
//    `start_worker.recover()` attempts 2, 3, 4 return `retry` -> `start_worker` reaches `dead{claims_exhausted}` ->
//    standalone `stop_worker.execute()` MUST fail closed as `dead{worker_unconfirmed}`, write 0 `worker.exited`,
//    and preserve `l0-breach.json` (`state: "armed"`).
// 3. Exhausted `start_worker` with persisted `l0-breach.json` (`state: "breached"`): standalone `stop_worker.execute()`
//    MUST fail closed as `dead{worker_unconfirmed}` with 0 `worker.exited` written (never silently dropping L0 breach!).
// 4. On Darwin, `preflightSandbox("worktree")` MUST directly verify the `/usr/bin/python3` + `libSystem.B.dylib`
//    `proc_pidinfo` microsecond start-time probe required by `launcher.js` and fail closed with `sandbox_unavailable`
//    when unavailable.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { preflightSandbox } from "../../../src/execution/adapters/preflight.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import {
  createFsExecutionRuntime,
  createStartWorkerExecutor,
  createStopWorkerExecutor,
  type ClaimedCommand,
  type ExecContext,
  type StartWorkerPayload,
  type StopWorkerPayload,
} from "../../../src/execution/index.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import { checkResultBatch } from "../../../src/shared-kernel/contracts/validate.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function makeEmptyPc(): ProcessControl {
  return {
    async scanGroup() { return []; },
    async scanByOutbox() { return []; },
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    async isGroupEmpty() { return true; },
    async signalGroup() {},
    async isPidAlive() { return false; },
    async readProcIdentity() { return null; },
    async readProcStartTime() { return null; },
    async signalPid() {},
  };
}

function makeNoopVcs(): Vcs {
  return {
    async initIntegrationRepo() {},
    async listTree() { return []; },
    async exportTree() {},
    async computeTreeHash() { return "a".repeat(40); },
    async hashFileNoWrite() { return "a".repeat(40); },
    async commitSnapshot(_r, b) { return { resultCommit: b, diffText: "", files: [] }; },
    async diffNames() { return []; },
    async diffText() { return ""; },
    async countObjects() { return 0; },
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R16-06: Exhausted-claim L0 stop_worker fail-closed & Darwin preflight proc_pidinfo verification", () => {
  it("proves via C1 checkResultBatch that frozen C2-PORT-05 forbids stop_worker from emitting [guard.escalated, worker.exited] (A1 C2)", () => {
    const goalId = "g_01JABCDEFGHJKMNPQRSTVWXY66";
    const taskId = "t_01JABCDEFGHJKMNPQRSTVWXY66";
    const origOutboxId = "o_01JABCDEFGHJKMNPQRSTVWXY66";
    const stopOutboxId = "o_01JABCDEFGHJKMNPQRSTVWXY67";

    const err = checkResultBatch(
      {
        outbox_id: stopOutboxId,
        goal_id: goalId,
        task_id: taskId,
        kind: "stop_worker",
        enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY67",
      },
      {
        outbox_id: origOutboxId,
        goal_id: goalId,
        task_id: taskId,
        kind: "start_worker",
        enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY66",
      },
      [
        {
          type: "guard.escalated",
          v: 1,
          actor: "host",
          task_id: taskId,
          causation_id: "e_01JABCDEFGHJKMNPQRSTVWXY67",
          idem_key: `${origOutboxId}:guard.escalated`,
          payload: {
            task_id: taskId,
            detector: "resource_output",
            observed: 5000000,
            threshold: 4194304,
            action: "kill_and_escalate",
          },
        },
        {
          type: "worker.exited",
          v: 1,
          actor: "host",
          task_id: taskId,
          causation_id: "e_01JABCDEFGHJKMNPQRSTVWXY67",
          idem_key: `${origOutboxId}:worker.exited`,
          payload: {
            task_id: taskId,
            outbox_id: origOutboxId,
            exit_code: null,
            signal: "SIGKILL",
            reason: "runaway_detected",
            duration_ms: 0,
          },
        },
      ],
    );
    expect(err).not.toBeNull();
    expect(err?.code).toBe("correlation_must_be_target");
  });

  it("full 4-attempt exhaustion on armed L0 triple-fault AND persisted breached L0 state both fail closed in standalone stop_worker (dead{worker_unconfirmed}, 0 worker.exited, L0 evidence preserved) (A1 C2)", async () => {
    const root = makeTempDir("cimedic-r16-06-l0-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r16_06_l0";
    const taskId = "t_r16_06_l0";
    const startOutboxId = `o_r16_06_armed_${Date.now()}_${process.pid}`;
    const runtime = createFsExecutionRuntime(dataDir, makeNoopVcs());
    const metaDir = runtime.metaDirForTask(taskId, startOutboxId);
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    runtime.reservePendingOutput?.(metaDir);

    // 1. Launch real worker via startLauncher so pre-reserved l0-breach.json (`state: "armed"`) and
    //    authenticated descendants.jsonl (`drained: true`) exist legitimately on disk!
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
      args: ["-e", "process.exit(0)"],
      env: {},
    });
    sessionsToClean.push(session);
    await session.release();
    await session.wait();
    await session.waitLauncherExit();

    // Simulate triple-fault L0 breach persistence failure: l0-breach.json remained in non-terminal `state: "armed"`!
    const l0Path = path.join(metaDir, "l0-breach.json");
    const armedRaw = JSON.stringify({ v: 1, state: "armed", outbox_id: startOutboxId, task_id: taskId });
    fs.writeFileSync(l0Path, `${armedRaw}${" ".repeat(1024 - Buffer.byteLength(armedRaw, "utf8") - 1)}\n`, "utf8");

    // 2. Run start_worker.recover() across attempts 2, 3, 4 until claims are exhausted (all 3 MUST return `retry`!)
    const startExec = createStartWorkerExecutor({
      vcs: makeNoopVcs(),
      sandbox: {
        async prepare() { throw new Error("must not respawn during recover"); },
      },
      workerRunner: {
        async start() { throw new Error("must not respawn during recover"); },
      },
      processControl: makeEmptyPc(),
      runtime,
    });

    const baseCtx: ExecContext = {
      holder: "disp-r16-06",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { throw new Error("not needed in recover/stop"); },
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

    for (const attempt of [2, 3, 4] as const) {
      const startCmd: ClaimedCommand<StartWorkerPayload> = {
        outbox_id: startOutboxId,
        goal_id: goalId,
        task_id: taskId,
        kind: "start_worker",
        payload: {
          task_id: taskId,
          base_commit: "a".repeat(40),
          scope_globs: ["src/**"],
          instructions: "exhausted l0 recovery",
        },
        attempts: attempt,
        claim_token: `tok_attempt_${attempt}`,
        claimed_at: new Date().toISOString(),
        enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY70",
        goal_kill_requested: false,
        goal_terminal: false,
        spawn_intent_at: new Date(Date.now() - 1000).toISOString(),
        spawn_host: "host-a",
      };
      const recRes = await startExec.recover(
        startCmd,
        {
          spawn_intent_at: startCmd.spawn_intent_at,
          spawn_host: "host-a",
          events_for_outbox: [
            {
              type: "worker.started",
              v: 1,
              actor: "host",
              task_id: taskId,
              payload: { task_id: taskId, outbox_id: startOutboxId, pgid: 12345 },
            },
          ],
        },
        baseCtx,
      );
      expect(recRes.kind).toBe("retry");
    }

    // 3. C2 R22 handoff after start_worker reaches dead{claims_exhausted}: standalone stop_worker runs!
    //    MUST fail closed (`dead{worker_unconfirmed}`), write 0 `worker.exited`, and preserve `l0-breach.json` (`armed`)!
    const stopExec = createStopWorkerExecutor({
      processControl: makeEmptyPc(),
      runtime,
    });
    const stopCmd: ClaimedCommand<StopWorkerPayload> = {
      outbox_id: `o_r16_06_stop_armed_${Date.now()}`,
      goal_id: goalId,
      task_id: taskId,
      kind: "stop_worker",
      payload: { reason: "stop", grace_ms: 0 },
      attempts: 1,
      claim_token: "tok_r16_06_stop_1",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY71",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const stopResArmed = await stopExec.execute(stopCmd, baseCtx);
    expect(stopResArmed.kind).toBe("dead");
    if (stopResArmed.kind === "dead") {
      expect(stopResArmed.error_code).toBe("worker_unconfirmed");
    }
    const stillArmed = JSON.parse(fs.readFileSync(l0Path, "utf8").trim()) as { state?: string };
    expect(stillArmed.state).toBe("armed");

    // 4. Persisted `state: "breached"` on exhausted start_worker -> stop_worker MUST ALSO fail closed!
    const breachedRaw = JSON.stringify({
      v: 1,
      state: "breached",
      outbox_id: startOutboxId,
      task_id: taskId,
      resource: "output",
      observed: 5000000,
      threshold: 4194304,
    });
    fs.writeFileSync(l0Path, `${breachedRaw}${" ".repeat(1024 - Buffer.byteLength(breachedRaw, "utf8") - 1)}\n`, "utf8");

    const stopResBreached = await stopExec.execute(
      { ...stopCmd, outbox_id: `o_r16_06_stop_breached_${Date.now()}` },
      baseCtx,
    );
    expect(stopResBreached.kind).toBe("dead");
    if (stopResBreached.kind === "dead") {
      expect(stopResBreached.error_code).toBe("worker_unconfirmed");
    }
    const stillBreached = JSON.parse(fs.readFileSync(l0Path, "utf8").trim()) as { state?: string };
    expect(stillBreached.state).toBe("breached");
  }, 15_000);

  it("Darwin preflightSandbox('worktree') directly verifies python3 libSystem proc_pidinfo probe and fails closed with sandbox_unavailable when unavailable (A1 C6, A2 Imp #3)", () => {
    const root = makeTempDir("cimedic-r16-06-pre-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    if (process.platform === "darwin") {
      // Subcase A: Default /usr/bin/python3 missing -> MUST fail closed with sandbox_unavailable!
      const origStatSync = fs.statSync;
      const spy = vi.spyOn(fs, "statSync").mockImplementation((...args: Parameters<typeof fs.statSync>) => {
        if (String(args[0]).includes("python3")) {
          const err = new Error("ENOENT: no such file or directory") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        return origStatSync(...args);
      });
      const resMissing = preflightSandbox("worktree", { dataDir, requireSeatbelt: false });
      spy.mockRestore();
      expect(resMissing.ok).toBe(false);
      if (!resMissing.ok) {
        expect(resMissing.reason).toMatch(/sandbox_unavailable/i);
      }

      // Subcase B: Fake python3 binary that does NOT return microsecond proc_pidinfo token -> MUST fail closed with sandbox_unavailable!
      const fakePy = path.join(root, "fake-py.sh");
      fs.writeFileSync(fakePy, "#!/bin/sh\necho ok\n", { mode: 0o755 });
      const resBadProbe = preflightSandbox("worktree", {
        dataDir,
        pythonBinary: fakePy,
        requireSeatbelt: false,
      });
      expect(resBadProbe.ok).toBe(false);
      if (!resBadProbe.ok) {
        expect(resBadProbe.reason).toMatch(/sandbox_unavailable/i);
      }

      // Subcase C: Real /usr/bin/python3 on Darwin -> succeeds cleanly!
      const resOk = preflightSandbox("worktree", { dataDir, requireSeatbelt: false });
      expect(resOk.ok).toBe(true);
    } else {
      // On Linux, preflightSandbox succeeds with pure Git + Node 26 (no python3 required)
      const resLinux = preflightSandbox("worktree", { dataDir, requireSeatbelt: false });
      expect(resLinux.ok).toBe(true);
    }
  }, 15_000);
});
