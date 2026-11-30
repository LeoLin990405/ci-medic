// D4 unit tests: GoalService.kill, global kill, and kill side-effect report derivation (C7-KILL-01..03).
import { describe, expect, it } from "vitest";
import {
  createGoalService,
  deriveKillReport as deriveKillReportRaw,
  formatKillReport,
} from "../../../src/orchestration/index.js";
import { sealC1Event, sealKillStream } from "../../helpers/c1-kill-envelope.js";
import type {
  ArtifactBlobStorePort,
  EventEnvelopeRecord,
  GoalEventStorePort,
  StoreAuditRecord,
} from "../../../src/orchestration/ports/goal-service-ports.js";

const FLAGS = {
  "worker.real": false,
  "sandbox.container": false,
  "review.llm": false,
  "trigger.github": false,
  "workflow.large": false,
  "telemetry.otlp": false,
} as const;

const G1 = "g_01JD00000000000000000000G1";
const G2 = "g_01JD00000000000000000000G2";
const T1 = "t_01JD00000000000000000000T1";
const R1 = "t_01JD00000000000000000000R1";
const O1 = "o_01JD00000000000000000000A1";
const O2 = "o_01JD00000000000000000000A2";
const O3 = "o_01JD00000000000000000000A3";

function noopArtifact(): ArtifactBlobStorePort {
  return {
    putBlob: async () => ({ sha256: "0".repeat(64), bytes: 0 }),
    getArtifact: async () => null,
  };
}

function makeKillStore() {
  const requests = new Map<string, { target: string; actor: string; goal_ids: string[] }>();
  const auditRows: StoreAuditRecord[] = [];
  const goals = new Set<string>([G1, G2]);
  let failMode: "none" | "before-reg" | "partial" = "none";

  const store: GoalEventStorePort = {
    findGoalByExternalRef: async () => null,
    countActiveGoals: async () => goals.size,
    createGoal: async () => {
      throw new Error("unused");
    },
    getGoal: async (id) => (goals.has(id) ? { id, state: "working" } : null),
    readEvents: async () => [],
    async requestKill(target, actor, killId, opts) {
      if (failMode === "before-reg") {
        const err = new Error("db down") as Error & { name: string };
        err.name = "StoreUnavailable";
        throw err;
      }
      const prev = requests.get(killId);
      if (prev) {
        if (prev.target !== target || prev.actor !== actor) {
          const err = new Error("conflict") as Error & { name: string };
          err.name = "IdempotencyConflict";
          throw err;
        }
        return { goal_ids: prev.goal_ids };
      }
      if (target !== "*" && !goals.has(target)) {
        const err = new Error("missing") as Error & { name: string };
        err.name = "GoalNotFound";
        throw err;
      }
      const members = target === "*" ? [...goals] : [target];
      requests.set(killId, { target, actor, goal_ids: members });
      auditRows.push(opts.audit);
      if (failMode === "partial") {
        const err = new Error("partial") as Error & { name: string; partial: boolean; kill_id: string };
        err.name = "StoreUnavailable";
        err.partial = true;
        err.kill_id = killId;
        throw err;
      }
      return { goal_ids: members };
    },
    resumeKill: async (killId) => ({ goal_ids: requests.get(killId)?.goal_ids ?? [] }),
    recordOperatorAction: async (entry) => {
      auditRows.push(entry);
    },
  };

  return {
    store,
    auditRows,
    setFailMode: (m: "none" | "before-reg" | "partial") => {
      failMode = m;
    },
  };
}

describe("D4 GoalService.kill & global kill", () => {
  it("C7-KILL-01: single-goal kill delegates to requestKill, retries idempotently, rejects conflicts (409), audits 404", async () => {
    const { store, auditRows } = makeKillStore();
    const svc = createGoalService({
      store,
      artifactStore: noopArtifact(),
      fixtureLoader: { loadForTarget: () => null },
      flags: { ...FLAGS },
      knownSecrets: [],
      maxActiveGoals: 5,
    });

    const k1 = await svc.killGoal({
      goalId: G1,
      idempotencyKey: "kill-0001",
      actorRole: "operator",
      requestId: "r_01JD0000000000000000000001",
    });
    expect(k1.kill_id).toMatch(/^kill-[0-9a-f]{32}$/);
    expect(auditRows.length).toBe(1);
    expect(auditRows[0]?.action).toBe("goal_kill");

    // Same key, same target, same role -> idempotent, no extra audit
    const k2 = await svc.killGoal({
      goalId: G1,
      idempotencyKey: "kill-0001",
      actorRole: "operator",
      requestId: "r_01JD0000000000000000000002",
    });
    expect(k2.kill_id).toBe(k1.kill_id);
    expect(auditRows.length).toBe(1);

    // Same key, different target -> 409
    await expect(
      svc.killGoal({
        goalId: G2,
        idempotencyKey: "kill-0001",
        actorRole: "operator",
        requestId: "r_01JD0000000000000000000003",
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });

    // Same key, different role -> 409
    await expect(
      svc.killGoal({
        goalId: G1,
        idempotencyKey: "kill-0001",
        actorRole: "admin",
        requestId: "r_01JD0000000000000000000004",
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });

    // Unknown goal -> 404 + goal_kill_not_found audit row
    await expect(
      svc.killGoal({
        goalId: "g_01JD0000000000000000000099",
        idempotencyKey: "kill-unknown-1",
        actorRole: "operator",
        requestId: "r_01JD0000000000000000000005",
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(auditRows.length).toBe(2);
    expect(auditRows[1]?.action).toBe("goal_kill_not_found");
  });

  it("C7-KILL-02: global kill distinguishes pre-registration 503 (no kill_id) vs partial 503 (with kill_id) and resumes", async () => {
    const { store, auditRows, setFailMode } = makeKillStore();
    const svc = createGoalService({
      store,
      artifactStore: noopArtifact(),
      fixtureLoader: { loadForTarget: () => null },
      flags: { ...FLAGS },
      knownSecrets: [],
      maxActiveGoals: 5,
    });

    // Before registration failure -> 503 WITHOUT kill_id
    setFailMode("before-reg");
    try {
      await svc.killAll({
        idempotencyKey: "gk-000001",
        actorRole: "admin",
        requestId: "r_01JD0000000000000000000010",
        budgetMs: 8000,
      });
      expect.unreachable("should fail");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("not_ready");
      expect((err as { killId?: string }).killId).toBeUndefined();
    }
    expect(auditRows.length).toBe(0);

    // Partial failure after registration -> 503 WITH kill_id
    setFailMode("partial");
    let partialKillId: string | undefined;
    try {
      await svc.killAll({
        idempotencyKey: "gk-000002",
        actorRole: "admin",
        requestId: "r_01JD0000000000000000000011",
        budgetMs: 8000,
      });
      expect.unreachable("should fail");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("not_ready");
      partialKillId = (err as { killId?: string }).killId;
      expect(partialKillId).toMatch(/^kill-[0-9a-f]{32}$/);
    }
    expect(auditRows.length).toBe(1);
    expect(auditRows[0]?.action).toBe("kill_global");

    // Retry with same key -> resumes same set, single audit row
    setFailMode("none");
    const resumed = await svc.killAll({
      idempotencyKey: "gk-000002",
      actorRole: "admin",
      requestId: "r_01JD0000000000000000000012",
      budgetMs: 8000,
    });
    expect(resumed.kill_id).toBe(partialKillId);
    expect(resumed.goal_ids).toEqual([G1, G2]);
    expect(auditRows.length).toBe(1);
  });
});

describe("D4 C7-KILL-03 kill side-effect report derivation from event stream", () => {
  function ev(type: string, payload: Record<string, unknown>, taskId: string | null = null): EventEnvelopeRecord {
    return sealC1Event({ goal_id: G1, goal_seq: 0, type, task_id: taskId, payload }) as EventEnvelopeRecord;
  }
  // R25-03: deriveKillReport now requires strictly contiguous goal_seq starting at 1; renumber each
  // fixture stream so legacy assertions exercise the same logical event order.
  function deriveKillReport(goalId: string, events: EventEnvelopeRecord[]) {
    return deriveKillReportRaw(
      goalId,
      sealKillStream(events.map((e, i) => ({ ...(e as unknown as Record<string, unknown>), goal_seq: i + 1 }))) as EventEnvelopeRecord[],
    );
  }

  it("derives running, claimed, reviewing, no-workers, finished-kept, intent-crashed, late-exit, offline, stop-dead accurately", () => {
    // 1. running -> gone (killed), workspace retained, goal stopped(kill_switch)
    const running = deriveKillReport(G1, [
      ev("task.created", { task_id: T1, role: "worker", workspace_ref: "ws/t1" }, T1),
      ev("outbox.enqueued", { outbox_id: O1, kind: "start_worker", task_id: T1, idem_key: `start_worker:${T1}` }, T1),
      ev("worker.started", { task_id: T1, outbox_id: O1, claim_token: "c".repeat(32), sandbox: "worktree", workspace_ref: "ws/t1", handle: { host_id: "h1", pgid: 4242 }, attempt: 1 }, T1),
      ev("worker.exited", { task_id: T1, outbox_id: O1, exit_code: null, signal: "SIGKILL", reason: "killed", duration_ms: 10, detail: "stopped" }, T1),
      ev("goal.stopped", { reason: "kill_switch", summary: "killed", side_effects: [] }),
    ]);
    expect(running.confirmed).toBe(true);
    expect(running.rows).toEqual([
      { task_id: T1, kind: "worker", workspace: "ws/t1 (retained)", process: "pgid:4242", state: "gone (killed)" },
    ]);
    expect(formatKillReport(running)).toContain(`goal ${G1} stopped(kill_switch)`);

    // 2. claimed not started -> never_started
    const claimed = deriveKillReport(G1, [
      ev("task.created", { task_id: T1, role: "worker", workspace_ref: "ws/t1" }, T1),
      ev("outbox.enqueued", { outbox_id: O1, kind: "start_worker", task_id: T1, idem_key: `start_worker:${T1}` }, T1),
      ev("worker.exited", { task_id: T1, outbox_id: O1, exit_code: null, signal: null, reason: "cancelled", duration_ms: 0, detail: "cancelled before start" }, T1),
      ev("goal.stopped", { reason: "kill_switch", summary: "killed", side_effects: [] }),
    ]);
    expect(claimed.confirmed).toBe(true);
    expect(claimed.rows[0]?.state).toBe("never_started");
    expect(claimed.rows[0]?.process).toBe("-");

    // 3. reviewing -> review row workspace "-", gone (cancelled)
    const reviewing = deriveKillReport(G1, [
      ev("task.created", { task_id: R1, role: "reviewer", workspace_ref: "ws/r1" }, R1),
      ev("outbox.enqueued", { outbox_id: O2, kind: "run_review", task_id: R1, idem_key: `run_review:${R1}` }, R1),
      ev("review.rejected", { task_id: R1, outbox_id: O2, target_task_ids: [T1], mode: "final", plan_version: 1, head: "a".repeat(40), outcome: "cancelled", checks: ["fresh_clone_tests", "scope", "tests_untouched", "no_new_deps", "no_ci_or_lockfile_change", "no_skip_only_or_deleted", "no_secrets_in_diff"].map((id) => ({ id, ok: false, detail: id === "fresh_clone_tests" ? "cancelled" : "not run (cancelled)" })), failed: ["fresh_clone_tests", "scope", "tests_untouched", "no_new_deps", "no_ci_or_lockfile_change", "no_skip_only_or_deleted", "no_secrets_in_diff"] }, R1),
      ev("goal.stopped", { reason: "kill_switch", summary: "killed", side_effects: [] }),
    ]);
    expect(reviewing.confirmed).toBe(true);
    expect(reviewing.rows).toEqual([
      { task_id: R1, kind: "review", workspace: "-", process: "-", state: "gone (cancelled)" },
    ]);

    // 4. no-workers -> empty rows, prints "no worker side effects recorded"
    const noWorkers = deriveKillReport(G1, [
      ev("goal.received", {}),
      ev("goal.stopped", { reason: "kill_switch", summary: "killed", side_effects: [] }),
    ]);
    expect(noWorkers.confirmed).toBe(true);
    expect(noWorkers.rows).toEqual([]);
    expect(formatKillReport(noWorkers)).toContain("no worker side effects recorded");
    expect(formatKillReport(noWorkers)).toContain(`goal ${G1} stopped(kill_switch)`);

    // 5. finished-kept -> terminal finished(fixed) preserved
    const finished = deriveKillReport(G1, [
      ev("task.created", { task_id: T1, role: "worker", workspace_ref: "ws/t1" }, T1),
      ev("outbox.enqueued", { outbox_id: O1, kind: "start_worker", task_id: T1, idem_key: `start_worker:${T1}` }, T1),
      ev("worker.started", { task_id: T1, outbox_id: O1, claim_token: "c".repeat(32), sandbox: "worktree", workspace_ref: "ws/t1", handle: { host_id: "h1", pgid: 111 }, attempt: 1 }, T1),
      ev("worker.exited", { task_id: T1, outbox_id: O1, exit_code: 0, signal: null, reason: "exited", duration_ms: 10, detail: "done" }, T1),
      ev("goal.finished", { outcome: "fixed", summary: "done", evidence: [] }),
    ]);
    expect(finished.confirmed).toBe(true);
    expect(finished.rows[0]?.state).toBe("gone (exited)");
    expect(formatKillReport(finished)).toContain(`goal ${G1} finished(fixed)`);

    // 6. intent-crashed (R22 cleanup wrote worker.exited{crashed} without worker.started) -> gone (crashed), process "-"
    const intentCrashed = deriveKillReport(G1, [
      ev("task.created", { task_id: T1, role: "worker", workspace_ref: "ws/t1" }, T1),
      ev("outbox.enqueued", { outbox_id: O1, kind: "start_worker", task_id: T1, idem_key: `start_worker:${T1}` }, T1),
      ev("worker.exited", { task_id: T1, outbox_id: O1, exit_code: null, signal: null, reason: "crashed", duration_ms: 0, detail: "spawn failed" }, T1),
      ev("goal.stopped", { reason: "kill_switch", summary: "killed", side_effects: [] }),
    ]);
    expect(intentCrashed.confirmed).toBe(true);
    expect(intentCrashed.rows[0]?.state).toBe("gone (crashed)");
    expect(intentCrashed.rows[0]?.process).toBe("-");

    // 7. stop-dead then late-exit -> transitions from stop_failed (confirmed=false) to gone (killed) (confirmed=true)
    const baseStopDead = [
      ev("task.created", { task_id: T1, role: "worker", workspace_ref: "ws/t1" }, T1),
      ev("outbox.enqueued", { outbox_id: O1, kind: "start_worker", task_id: T1, idem_key: `start_worker:${T1}` }, T1),
      ev("worker.started", { task_id: T1, outbox_id: O1, claim_token: "c".repeat(32), sandbox: "worktree", workspace_ref: "ws/t1", handle: { host_id: "h1", pgid: 909 }, attempt: 1 }, T1),
      ev("outbox.enqueued", { outbox_id: O3, kind: "stop_worker", task_id: T1, idem_key: `stop_worker:${T1}` }, T1),
      ev("outbox.dead", { outbox_id: O3, kind: "stop_worker", task_id: T1, attempts: 3, error_code: "executor_failed", last_error: "executor boom" }, T1),
      ev("goal.stopped", { reason: "kill_switch", summary: "killed", side_effects: [] }),
    ];
    const stopDead = deriveKillReport(G1, baseStopDead);
    expect(stopDead.confirmed).toBe(false);
    expect(stopDead.rows[0]?.state).toBe("stop_failed");

    const lateExit = deriveKillReport(G1, [
      ...baseStopDead,
      ev("worker.exited", { task_id: T1, outbox_id: O1, exit_code: null, signal: "SIGKILL", reason: "killed", duration_ms: 10, detail: "stopped" }, T1),
    ]);
    expect(lateExit.confirmed).toBe(true);
    expect(lateExit.rows[0]?.state).toBe("gone (killed)");

    // 8. offline: even if goal.stopped.side_effects claimed "exited", without worker.exited row MUST be unknown (mutation #8)
    const offline = deriveKillReport(G1, [
      ev("task.created", { task_id: T1, role: "worker", workspace_ref: "ws/t1" }, T1),
      ev("outbox.enqueued", { outbox_id: O1, kind: "start_worker", task_id: T1, idem_key: `start_worker:${T1}` }, T1),
      ev("worker.started", { task_id: T1, outbox_id: O1, claim_token: "c".repeat(32), sandbox: "worktree", workspace_ref: "ws/t1", handle: { host_id: "h1", pgid: 777 }, attempt: 1 }, T1),
      ev("goal.stopped", {
        reason: "kill_switch",
        summary: "killed",
        side_effects: [{ kind: "process_group", ref: "pgid:777", final_state: "exited" }],
      }),
    ]);
    expect(offline.confirmed).toBe(false);
    expect(offline.rows[0]?.state).toBe("unknown");
  });
});
