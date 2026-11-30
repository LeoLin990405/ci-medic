// R1-C7 (Auditor1 #4 & #5 / Auditor2 C4 & C10 R40a, H-18 S8 / R45b / R40a):
// - macOS ps eww must NOT match CIMEDIC_OUTBOX_ID appearing only in argv (strip command prefix)
// - scanByOutbox must NOT drop unreadable-env processes or unparseable ps lines (fail closed)
// - stopAndConfirmGroupB must NEVER signal an unverified pgid from final marker scan
// - corrupt worker.pid / launcher.json must fail closed (confirmedGone: false)
// - H-18 S8 (TR-08a [j, k, l, m]): independent Group A (4-tuple) + Group B verification + handover re-read
// - H-18 R40a (TR-08a [h, i]): stop_worker completes exhausted dead(claims_exhausted) run_review with C1-valid review.rejected
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProcessControl } from "../../../src/execution/adapters/process/process-control.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import { createStopWorkerExecutor } from "../../../src/execution/application/stop-worker-executor.js";
import type { EventDraft, ExecContext } from "../../../src/execution/ports/executor-context.js";
import type { ScannedProcess } from "../../../src/execution/ports/process-control.js";
import { eventHash, genesisHash, payloadSha256, validateEvent } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "cimedic-r1c7-"));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const GOAL_ID = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const REV_TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const WORKER_TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAW";
const ORIG_REV_OUTBOX_ID = "o_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const STOP_OUTBOX_ID = "o_01ARZ3NDEKTSV4RRFFQ69G5FAW";
const ENQUEUED_EVENT_ID = "e_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const CLAIM_TOKEN = "0123456789abcdef0123456789abcdef";

function assertValidC1Draft(draft: EventDraft): void {
  const ts = "2026-11-28T00:00:02.000Z";
  const prevHash = genesisHash(GOAL_ID);
  const pSha = payloadSha256(draft.payload);
  const env = {
    tenant_id: "default",
    goal_id: GOAL_ID,
    goal_seq: 1,
    id: "e_01ARZ3NDEKTSV4RRFFQ69G5F01",
    ts,
    task_id: draft.task_id,
    causation_id: draft.causation_id,
    type: draft.type,
    v: draft.v,
    actor: draft.actor,
    payload: draft.payload,
    payload_sha256: pSha,
    idem_key: draft.idem_key,
    prev_hash: prevHash,
    hash: eventHash({
      goal_id: GOAL_ID,
      goal_seq: 1,
      ts,
      type: draft.type,
      v: draft.v,
      actor: draft.actor,
      payload_sha256: pSha,
      prev_hash: prevHash,
    }),
  };
  const res = validateEvent(env);
  if (!res.ok) {
    throw new Error(`C1 validateEvent rejected ${draft.type}: ${JSON.stringify(res.errors)}`);
  }
}

describe("R1-C7: ProcessControl hardening, S8 A/B independent verification, corrupt PID, and R40a review completion", () => {
  it("macOS ps eww ignores CIMEDIC_OUTBOX_ID appearing only in argv (not environment) and flags unreadable env / unparseable ps rows", async () => {
    // 1. argv spoofing on macOS: process command line has CIMEDIC_OUTBOX_ID=o_target, but its env does NOT!
    const macSpoof = createProcessControl({
      platform: "darwin",
      async runPs() {
        return [
          "  PID  PGID STARTED                        TIME    RSS COMMAND",
          " 6001  6000 Fri Nov 27 23:55:00 2026    0:00.10  10240 node spoof.js CIMEDIC_OUTBOX_ID=o_target",
        ].join("\n");
      },
      async readProcEnv() {
        return {
          ok: true,
          envText: "node spoof.js CIMEDIC_OUTBOX_ID=o_target PATH=/usr/bin HOME=/tmp",
        };
      },
      killGroup() {},
    });
    const spoofMembers = await macSpoof.scanGroup(6000, "o_target");
    expect(spoofMembers[0]?.hasEnvMarker).toBe(false);

    // 2. Unreadable env during scanByOutbox MUST NOT be silently dropped (must be reported so caller fails closed)
    const unreadablePc = createProcessControl({
      platform: "linux",
      async runPs() {
        return [
          "  PID  PGID STARTED                        TIME    RSS COMMAND",
          " 7001  7000 Fri Nov 27 23:55:00 2026    0:00.10  10240 mystery-proc",
        ].join("\n");
      },
      async readProcEnv() {
        return { ok: false };
      },
      killGroup() {},
    });
    const byOutbox = await unreadablePc.scanByOutbox("o_target");
    expect(byOutbox.some((p) => !p.envReadable)).toBe(true);

    // 3. Unparseable non-empty ps output line MUST fail closed (throw ProcessScanError)
    const corruptPs = createProcessControl({
      platform: "linux",
      async runPs() {
        return [
          "  PID  PGID STARTED                        TIME    RSS COMMAND",
          "CORRUPT GARBAGE LINE THAT DOES NOT MATCH",
        ].join("\n");
      },
      async readProcEnv() { return { ok: true, envText: "" }; },
      killGroup() {},
    });
    await expect(corruptPs.scanByOutbox("o_target")).rejects.toThrow(/ps|parse/i);
  });

  it("final marker scan NEVER signals an unverified pgid (returns confirmedGone: false instead of blind SIGKILL)", async () => {
    const signals: Array<{ pgid: number; sig: string }> = [];
    const res = await stopAndConfirmGroupB({
      processControl: {
        async scanGroup() { return []; },
        async scanByOutbox() {
          // Process in a DIFFERENT pgid (9999) carries the marker in env, NOT matching persisted pgid_B (5000)!
          return [
            {
              pid: 9999,
              pgid: 9999,
              startTime: "t",
              cpuSeconds: 0,
              rssMib: 1,
              command: "rogue-child",
              hasEnvMarker: true,
              envReadable: true,
            },
          ];
        },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty() { return true; },
        async signalGroup(pgid, sig) { signals.push({ pgid, sig }); },
      },
      outboxId: "o_target",
      pidRecord: { pgid_B: 5000, leader_pid: 5000, leader_start: "t", outbox_id: "o_target" },
      hasLauncherOnly: false,
      graceMs: 100,
    });

    expect(signals).toEqual([]); // MUST NOT blindly signal pgid 9999!
    expect(res.confirmedGone).toBe(false);
  });

  it("corrupt worker.pid JSON fails closed instead of collapsing to missing/empty", async () => {
    const dataDir = makeTmpDir();
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask("t_corrupt", "o_corrupt");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.writeFileSync(path.join(metaDir, "worker.pid"), "{not-valid-json", "utf8");

    const state = runtime.readWorkerPidState?.(metaDir);
    expect(state?.status).toBe("corrupt");

    const stopRes = await stopAndConfirmGroupB({
      processControl: {
        async scanGroup() { return []; },
        async scanByOutbox() { return []; },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty() { return true; },
        async signalGroup() {},
      },
      outboxId: "o_corrupt",
      pidRecord: null,
      pidRecordCorrupt: true,
      hasLauncherOnly: false,
      graceMs: 100,
    } as unknown as Parameters<typeof stopAndConfirmGroupB>[0]);
    expect(stopRes.confirmedGone).toBe(false);
  });

  it("H-18 S8 (TR-08a [j, k, m]): verifies Group A 4-tuple, handles handover re-read, and stops verified Group B even when Group A is unverifiable", async () => {
    // Case 1: TR-08a [m] group-a-unverifiable-b-verified
    // Group A launcher_start does NOT match -> 0 signals to Group A, STILL verifies & stops Group B, overall confirmedGone: false!
    {
      const signals: Array<{ pgid: number; sig: string }> = [];
      let groupBAlive = true;
      const res = await stopAndConfirmGroupB({
        processControl: {
          async scanGroup(pgid) {
            if (pgid === 4000) {
              // Group A pid 4000 exists with WRONG startTime (reused pid!)
              return [{
                pid: 4000,
                pgid: 4000,
                startTime: "DIFFERENT_START_TIME",
                cpuSeconds: 0,
                rssMib: 1,
                command: "node launcher.js --outbox o_s8",
                hasEnvMarker: false,
                envReadable: true,
              }];
            }
            if (pgid === 5000 && groupBAlive) {
              return [{
                pid: 5001,
                pgid: 5000,
                startTime: "tB",
                cpuSeconds: 0,
                rssMib: 1,
                command: "node mock-worker.js",
                hasEnvMarker: true,
                envReadable: true,
              }];
            }
            return [];
          },
          async scanByOutbox() { return []; },
          async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
          async isGroupEmpty(pgid) { return pgid === 5000 ? !groupBAlive : false; },
          async signalGroup(pgid, sig) {
            signals.push({ pgid, sig });
            if (pgid === 5000) groupBAlive = false;
          },
        },
        outboxId: "o_s8",
        launcherRecord: { launcher_pid: 4000, launcher_start: "EXPECTED_START_A", pgid_A: 4000, outbox_id: "o_s8" },
        pidRecord: { pgid_B: 5000, leader_pid: 5000, leader_start: "tB", outbox_id: "o_s8" },
        hasLauncherOnly: false,
        graceMs: 50,
      } as unknown as Parameters<typeof stopAndConfirmGroupB>[0]);

      expect(signals.some((s) => s.pgid === 4000)).toBe(false); // Group A NOT signalled!
      expect(signals.some((s) => s.pgid === 5000)).toBe(true);  // Group B STILL stopped!
      expect(res.confirmedGone).toBe(false);                    // Overall unconfirmed because Group A unconfirmed!
    }

    // Case 2: TR-08a [k] handover — initially only launcher.json exists; after verified Group A is killed, re-read finds worker.pid and stops Group B!
    {
      const signals: Array<{ pgid: number; sig: string }> = [];
      let groupAAlive = true;
      let groupBAlive = true;
      let rereadCalls = 0;

      const res = await stopAndConfirmGroupB({
        processControl: {
          async scanGroup(pgid) {
            if (pgid === 4100 && groupAAlive) {
              return [{
                pid: 4100,
                pgid: 4100,
                startTime: "987650001",
                cpuSeconds: 0,
                rssMib: 1,
                command: "node src/execution/launcher.js --outbox o_handover --marker cimedic-run-o_handover",
                hasEnvMarker: false,
                envReadable: true,
              }];
            }
            if (pgid === 5100 && groupBAlive) {
              return [{
                pid: 5101,
                pgid: 5100,
                startTime: "987650002",
                cpuSeconds: 0,
                rssMib: 1,
                command: "node mock-worker.js",
                hasEnvMarker: true,
                envReadable: true,
              }];
            }
            return [];
          },
          async scanByOutbox(): Promise<ScannedProcess[]> { return []; },
          async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
          async isGroupEmpty(pgid) { return pgid === 4100 ? !groupAAlive : !groupBAlive; },
          async signalGroup(pgid, sig) {
            signals.push({ pgid, sig });
            if (pgid === 4100) groupAAlive = false;
            if (pgid === 5100) groupBAlive = false;
          },
        },
        outboxId: "o_handover",
        launcherRecord: { launcher_pid: 4100, launcher_start: "987650001", pgid_A: 4100, outbox_id: "o_handover" },
        pidRecord: null,
        rereadPidRecord: () => {
          rereadCalls += 1;
          return {
            status: "ok" as const,
            record: { pgid_B: 5100, leader_pid: 5100, leader_start: "987650002", outbox_id: "o_handover" },
          };
        },
        hasLauncherOnly: true,
        graceMs: 50,
      } as unknown as Parameters<typeof stopAndConfirmGroupB>[0]);

      expect(rereadCalls).toBeGreaterThanOrEqual(1);
      expect(signals.some((s) => s.pgid === 4100 && s.sig === "SIGKILL")).toBe(true);
      expect(signals.some((s) => s.pgid === 5100)).toBe(true);
      expect(res.confirmedGone).toBe(true);
    }
  });

  it("H-18 R40a (TR-08a [h, i]): stop_worker completes dead(claims_exhausted) run_review with C1-valid review.rejected carrying original run_review outbox_id", async () => {
    const stopExec = createStopWorkerExecutor({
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
        readReviewPid() { return null; },
        hasLauncherRecord() { return false; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() { throw new Error("unused"); },
        async evaluateSnapshot() { throw new Error("unused"); },
        integrationRepoDirForGoal() { return ""; },
        metaDirForTask() { return "/v/meta"; },
        metaDirForReview() { return "/v/rev-meta"; },
      },
    });

    const ctx: ExecContext = {
      holder: "disp-stop",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { throw new Error("stop_worker must never read goal snapshot"); },
      async getTaskContext() {
        return {
          task_id: REV_TASK_ID,
          role: "reviewer",
          scope_globs: ["src/**"],
          start_command: {
            outbox_id: ORIG_REV_OUTBOX_ID,
            state: "dead",
            error_code: "claims_exhausted",
            spawn_intent_at: "2026-11-28T00:00:00.000Z",
            spawn_host: "host-a",
          },
          has_worker_started: false,
          has_worker_exited: false,
          has_review_started: true,
          has_review_result: false,
          review_context: {
            target_task_ids: [WORKER_TASK_ID],
            mode: "step",
            plan_version: 2,
            head: "b".repeat(40),
          },
        } as unknown as Awaited<ReturnType<ExecContext["getTaskContext"]>>;
      },
      artifacts: {
        async putArtifact() { return { sha256: "0".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await stopExec.execute(
      {
        outbox_id: STOP_OUTBOX_ID,
        goal_id: GOAL_ID,
        task_id: REV_TASK_ID,
        kind: "stop_worker",
        payload: { reason: "stop", grace_ms: 5000 },
        attempts: 1,
        claim_token: CLAIM_TOKEN,
        claimed_at: "2026-11-28T00:00:00.000Z",
        enqueued_event_id: ENQUEUED_EVENT_ID,
        goal_kill_requested: false,
        goal_terminal: false,
        spawn_intent_at: null,
        spawn_host: null,
      },
      ctx,
    );

    expect(res.kind).toBe("complete");
    if (res.kind !== "complete") return;
    expect(res.drafts).toHaveLength(1);
    const draft = res.drafts[0]!;
    expect(draft.type).toBe("review.rejected");
    expect(draft.idem_key).toBe(`${ORIG_REV_OUTBOX_ID}:review.result`);
    expect(draft.payload["outbox_id"]).toBe(ORIG_REV_OUTBOX_ID);
    expect(draft.payload["outcome"]).toBe("checks_failed");
    assertValidC1Draft(draft);
  });
});
