// D8 (INV-GOAL-1..7, C3-SM-01b, C3-SM-07a): Domain invariants and 500-sequence seeded fuzz.
import { describe, expect, it } from "vitest";
import { Goal, check, projection, step } from "../../../src/orchestration/index.js";
import { Scope, ScopeGlob, isGlobContainedInAllowed } from "../../../src/orchestration/domain/scope.js";
import type { GoalState, WorkflowState } from "../../../src/orchestration/domain/types.js";
import { COMMIT_B, ID } from "../../helpers/builders.js";
import { ARTIFACT_1, DEPS, WorkflowHarness } from "./workflow/helpers.js";

const VALID_PHASES = new Set<GoalState>([
  "classify",
  "plan",
  "dispatch",
  "working",
  "reviewing",
  "recover",
  "final_review",
  "finalize",
  "finished",
  "stopped",
]);

const ALLOWED_EDGES: Readonly<Record<GoalState, ReadonlySet<GoalState>>> = {
  classify: new Set(["classify", "dispatch", "plan", "stopped"]),
  plan: new Set(["plan", "dispatch", "stopped"]),
  dispatch: new Set(["dispatch", "working", "stopped"]),
  working: new Set(["working", "reviewing", "recover", "stopped"]),
  reviewing: new Set(["reviewing", "finalize", "dispatch", "final_review", "recover", "stopped"]),
  recover: new Set(["recover", "working", "plan", "stopped"]),
  final_review: new Set(["final_review", "finalize", "recover", "stopped"]),
  finalize: new Set(["finalize", "finished", "stopped"]),
  finished: new Set(["finished"]),
  stopped: new Set(["stopped"]),
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function assertStepInvariants(prev: WorkflowState, next: WorkflowState, effects: ReturnType<typeof step>["effects"]): void {
  // INV-GOAL-1: valid phase and allowed edge
  expect(VALID_PHASES.has(next.phase)).toBe(true);
  if (prev.initialized) {
    expect(ALLOWED_EDGES[prev.phase].has(next.phase), `${prev.phase} -> ${next.phase}`).toBe(true);
  }

  // INV-GOAL-2: at most 1 pending/running task; never create new task or recover while unexited enqueued worker exists
  const activeTasks = Object.values(next.tasks).filter(
    (t) => t.state === "pending" || t.state === "running",
  );
  expect(activeTasks.length).toBeLessThanOrEqual(1);
  const hadLiveWorker = Object.values(prev.tasks).some(
    (t) => t.role === "worker" && t.start_enqueued && !t.exited_seen,
  );
  if (hadLiveWorker && prev.phase !== "finished" && prev.phase !== "stopped") {
    const stillLiveWorker = Object.values(next.tasks).some(
      (t) => t.role === "worker" && t.start_enqueued && !t.exited_seen,
    );
    if (stillLiveWorker) {
      expect(effects.some((e) => e.type === "emit" && e.draft.type === "task.created")).toBe(false);
      expect(effects.some((e) => e.type === "need_decision" && e.phase === "recover")).toBe(false);
    }
  }

  // INV-GOAL-4: terminal state immutable, awaiting null, 0 effects
  if (prev.initialized && (prev.phase === "finished" || prev.phase === "stopped")) {
    expect(next.phase).toBe(prev.phase);
    expect(next.outcome).toBe(prev.outcome);
    expect(next.stop_reason).toBe(prev.stop_reason);
    expect(projection(next).awaiting).toBeNull();
    expect(effects).toEqual([]);
  }

  // INV-GOAL-6: once kill_requested, no enqueue other than stop_worker
  if (prev.kill_requested) {
    for (const e of effects) {
      if (e.type === "enqueue") {
        expect(e.kind).toBe("stop_worker");
      }
    }
  }
}

describe("D8: Goal Aggregate Invariants (INV-GOAL-1..7)", () => {
  it(
    "INV-GOAL-1: phase only moves along allowed state-machine edges across 500 seeded random sequences (C3-SM-01b)",
    { timeout: 20_000 },
    () => {
    const SEED = 20261127;
    const rng = mulberry32(SEED);
    // Log deterministic seed for C3-SM-01b reproducibility
    expect(SEED).toBe(20261127);

    for (let seqIdx = 0; seqIdx < 500; seqIdx += 1) {
      const h = new WorkflowHarness();
      const origStepOne = h.stepOne.bind(h);
      h.stepOne = (ev, validate = true) => {
        const before = h.state;
        const effs = origStepOne(ev, validate);
        assertStepInvariants(before, h.state, effs);
        return effs;
      };

      const isLarge = rng() > 0.5;
      h.receiveGoal({ flags_snapshot: { "workflow.large": isLarge } });

      const maxOps = 10;
      for (let op = 0; op < maxOps; op += 1) {
        const roll = rng();
        if (roll < 0.08) {
          h.stepCascade(
            h.makeEvent("operator.kill", { scope: "goal", request_id: ID.request, kill_id: ID.kill }),
          );
        } else if (roll < 0.14) {
          h.stepCascade(
            h.makeEvent("timer.fired", {
              timer_key: "goal:wallclock",
              purpose: "goal_wallclock",
              ref: h.goalId,
              generation: 1,
            }),
          );
        } else if (h.state.phase === "classify") {
          if (roll < 0.7) {
            h.decideAndAllow("classify", { size: isLarge ? "large" : "small", reason: "fuzz" });
          } else {
            h.decideAndReject("classify", { size: "small", reason: "fuzz" }, "schema", "bad", false);
          }
        } else if (h.state.phase === "plan") {
          h.decideAndAllow("submit_plan", {
            steps: [{ id: "s1", objective: "fix", depends_on: [], scope_globs: ["src/**"], acceptance: "ok" }],
          });
        } else if (h.state.phase === "dispatch") {
          const args =
            h.state.size === "large"
              ? { step_id: "s1", objective: "fix", scope_globs: ["src/**"] }
              : { objective: "fix", scope_globs: ["src/**"] };
          h.decideAndAllow("dispatch", args);
        } else if (h.state.phase === "working") {
          const wid = h.state.current.worker_task_id;
          if (!wid) break;
          const t = h.state.tasks[wid]!;
          if (!t.started_seen && roll < 0.75) {
            h.workerStart(wid);
          } else if (!t.exited_seen) {
            h.workerExit(roll < 0.5 ? "exited" : "crashed", wid);
          } else {
            h.taskEvidence({ taskId: wid, scope_ok: roll > 0.25, result_commit: COMMIT_B, diff_artifact: ARTIFACT_1 });
          }
        } else if (h.state.phase === "reviewing" || h.state.phase === "final_review") {
          if (roll < 0.6) h.reviewPass();
          else h.reviewReject();
        } else if (h.state.phase === "recover") {
          const failed = h.state.current.failed_task_id;
          if (failed && h.state.tasks[failed]?.retry_of === null) {
            h.decideAndAllow("retry", { task_id: failed, note: "fuzz retry" });
          } else if (h.state.size === "large" && h.state.counters.replans < 1) {
            h.decideAndAllow("replan", { reason: "fuzz replan" });
          } else {
            h.decideAndAllow("stop", { reason_code: "policy_denied", summary: "stop" });
          }
        } else if (h.state.phase === "finalize") {
          h.decideAndAllow("finish", { outcome: "fixed", summary: "done", evidence: [] });
        } else {
          // Terminal: inject an extra event to verify #52 immutability
          h.stepOne(
            h.makeEvent("operator.kill", { scope: "goal", request_id: ID.request, kill_id: ID.kill }),
          );
          break;
        }
      }

      // Determinism: rehydrate twice -> deeply equal state and derived task_ids
      const r1 = Goal.rehydrate(h.events, DEPS);
      const r2 = Goal.rehydrate(h.events, DEPS);
      expect(r1).toEqual(r2);
      expect(r1).toEqual(h.state);
      expect(VALID_PHASES.has(r1.phase)).toBe(true);
    }
  });

  it("INV-GOAL-2: at most one active task and evidence rejected before worker.exited (C3-SM-07a/b)", () => {
    const h = new WorkflowHarness();
    h.receiveGoal();
    h.decideAndAllow("classify", { size: "small", reason: "bug" });
    h.decideAndAllow("dispatch", { objective: "fix", scope_globs: ["src/**"] });
    const wid = h.state.current.worker_task_id!;
    h.workerStart(wid);
    // Evidence before exit -> unknown -> stopped(internal_error), never creates review task
    const effs = h.stepOne(
      h.makeEvent("task.evidence", {
        task_id: wid,
        outbox_id: h.outboxByTask.get(wid)!,
        diff_artifact: ARTIFACT_1,
        files: [],
        scope_ok: true,
        out_of_scope: [],
        result_commit: COMMIT_B,
        argv_artifact: null,
        worker_report: null,
      }),
    );
    expect(h.state.phase).toBe("stopped");
    expect(h.state.stop_reason).toBe("internal_error");
    expect(effs.some((e) => e.type === "enqueue" && e.kind === "run_review")).toBe(false);
    expect(effs.some((e) => e.type === "enqueue" && e.kind === "stop_worker")).toBe(true);
  });

  it("INV-GOAL-3: at most 1 retry per task, at most 1 replan per Goal, runaway never retried", () => {
    const h = new WorkflowHarness();
    h.receiveGoal({ flags_snapshot: { "workflow.large": true } });
    h.decideAndAllow("classify", { size: "large", reason: "two" });
    h.decideAndAllow("submit_plan", {
      steps: [{ id: "s1", objective: "fix", depends_on: [], scope_globs: ["src/**"], acceptance: "ok" }],
    });
    h.decideAndAllow("dispatch", { step_id: "s1", objective: "fix", scope_globs: ["src/**"] });
    const w1 = h.state.current.worker_task_id!;
    h.workerStart(w1);
    h.workerExit("crashed", w1);
    // Retry 1 allowed
    h.decideAndAllow("retry", { task_id: w1, note: "retry 1" });
    const w2 = h.state.current.worker_task_id!;
    h.workerStart(w2);
    h.workerExit("crashed", w2);
    // Retried task cannot retry again -> only replan/stop allowed
    expect(
      check(h.state, { tool: "retry", args: { task_id: w2, note: "retry 2" } }, { schema_ok: true }),
    ).toMatchObject({ allow: false, rule: "state_tool" });

    // Replan 1 allowed
    h.decideAndAllow("replan", { reason: "new plan" });
    h.decideAndAllow("submit_plan", {
      steps: [{ id: "s1", objective: "fix2", depends_on: [], scope_globs: ["src/**"], acceptance: "ok" }],
    });
    h.decideAndAllow("dispatch", { step_id: "s1", objective: "fix2", scope_globs: ["src/**"] });
    const w3 = h.state.current.worker_task_id!;
    h.workerStart(w3);
    h.workerExit("crashed", w3);
    h.decideAndAllow("retry", { task_id: w3, note: "retry v2" });
    const w4 = h.state.current.worker_task_id!;
    h.workerStart(w4);
    h.workerExit("crashed", w4);
    // Replan exhausted -> automatic stop
    expect(h.state.phase).toBe("stopped");
    expect(h.state.stop_reason).toBe("replan_exhausted");
  });

  it("INV-GOAL-4: terminal finished/stopped state never mutates and produces zero effects", () => {
    const h = new WorkflowHarness();
    h.receiveGoal();
    h.stepCascade(
      h.makeEvent("operator.kill", { scope: "goal", request_id: ID.request, kill_id: ID.kill }),
    );
    const snap = projection(h.state);
    expect(snap.state).toBe("stopped");
    expect(snap.stop_reason).toBe("kill_switch");
    expect(snap.awaiting).toBeNull();

    const lateEffs = h.stepOne(
      h.makeEvent("budget.exhausted", { dimension: "tokens", limit: 1000, spent: 1000 }),
    );
    expect(lateEffs).toEqual([]);
    expect(projection(h.state).state).toBe("stopped");
    expect(projection(h.state).stop_reason).toBe("kill_switch");
    expect(projection(h.state).awaiting).toBeNull();
  });

  it("INV-GOAL-5: exhausted budget transitions to stopped(budget_exhausted) in the cascade", () => {
    const h = new WorkflowHarness();
    h.receiveGoal({ budget: { max_tokens: 100 }, limits_snapshot: { turn_token_reserve: 50 } });
    const { turnId } = h.startTurn({ reservedTokens: 50 });
    h.stepCascade(
      h.makeEvent("agent.decision", {
        turn_id: turnId,
        decision: { tool: "classify", args: { size: "small", reason: "bug" } },
        usage: { input_tokens: 80, output_tokens: 20 },
      }),
    );
    expect(h.state.phase).toBe("stopped");
    expect(h.state.stop_reason).toBe("budget_exhausted");
  });

  it("INV-GOAL-6: kill_requested prevents any enqueue other than stop_worker", () => {
    const h = new WorkflowHarness();
    h.receiveGoal();
    h.decideAndAllow("classify", { size: "small", reason: "bug" });
    h.decideAndAllow("dispatch", { objective: "fix", scope_globs: ["src/**"] });
    const killEffs = h.stepOne(
      h.makeEvent("operator.kill", { scope: "goal", request_id: ID.request, kill_id: ID.kill }),
    );
    expect(h.state.kill_requested).toBe(true);
    for (const e of killEffs) {
      if (e.type === "enqueue") expect(e.kind).toBe("stop_worker");
    }
    const postEffs = h.stepOne(
      h.makeEvent("timer.fired", {
        timer_key: "goal:wallclock",
        purpose: "goal_wallclock",
        ref: h.goalId,
        generation: 1,
      }),
    );
    expect(postEffs).toEqual([]);
  });

  it("INV-GOAL-7: every task scope is contained in allowed_scope and excludes protected paths", () => {
    const allowed = [ScopeGlob("src/**")];
    expect(isGlobContainedInAllowed(ScopeGlob("src/cart/**"), allowed)).toBe(true);
    expect(isGlobContainedInAllowed(ScopeGlob("tests/**"), allowed)).toBe(false);

    const scope = Scope(["src/cart/**"], ["src/**"]);
    expect(scope.permits("src/cart/total.ts")).toBe(true);
    expect(scope.permits("src/cart/package.json")).toBe(false);
    expect(scope.permits("src/cart/.git/config")).toBe(false);
    expect(scope.permits("src/cart/../payments/a.ts")).toBe(false);
  });
});
