// D8 (C3-RUN-01..02): Four L2 runaway detectors, monotonic latched L2 ladder, and frozen R41 L0 exclusion.
import { describe, expect, it } from "vitest";
import { Goal, check, detectRunaway, projection, step } from "../../../src/orchestration/index.js";
import type { GuardLevel } from "../../../src/orchestration/domain/types.js";
import { validateEvent } from "../../../src/shared-kernel/index.js";
import { COMMIT_B } from "../../helpers/builders.js";
import { ARTIFACT_1, ARTIFACT_2, COMMIT_C, DEPS, WorkflowHarness } from "./workflow/helpers.js";

const COMMIT_D = "d".repeat(40);
const SIG_LOOP = "e".repeat(64);
const SIG_OTHER = "f".repeat(64);

describe("D8: runaway detection — four L2 detectors (C3-RUN-01a)", () => {
  it("fires silent after guard_silent_s seconds without output or progress", () => {
    const h = new WorkflowHarness("g_01JD00000000000000000000G1", "2026-11-27T10:00:00.000Z");
    h.receiveGoal();
    h.decideAndAllow("classify", { size: "small", reason: "bug" });
    h.decideAndAllow("dispatch", { objective: "fix", scope_globs: ["src/**"] });
    const wid = h.state.current.worker_task_id!;
    h.workerStart(wid);
    const startMs = Date.parse(h.state.tasks[wid]!.started_ts!);

    // 119s -> null
    expect(detectRunaway(h.state, h.state.limits, new Date(startMs + 119_000).toISOString())).toBeNull();

    // 121s -> silent
    const hit = detectRunaway(h.state, h.state.limits, new Date(startMs + 121_000).toISOString());
    expect(hit).toMatchObject({
      detector: "silent",
      level: "warn",
      threshold: 120,
      task_id: wid,
      turn_id: null,
    });
    expect(hit!.observed).toBeGreaterThanOrEqual(120);
  });

  it("fires repeat_tool_signature on worker loop (8 identical tool_signature) and super-agent loop across turns (C3-RUN-01a)", () => {
    // Worker loop
    const hw = new WorkflowHarness();
    hw.receiveGoal();
    hw.decideAndAllow("classify", { size: "small", reason: "bug" });
    hw.decideAndAllow("dispatch", { objective: "fix", scope_globs: ["src/**"] });
    const wid = hw.state.current.worker_task_id!;
    hw.workerStart(wid);
    for (let i = 1; i <= 7; i += 1) {
      hw.stepCascade(
        hw.makeEvent("worker.output", {
          task_id: wid,
          line_no: i,
          stream: "stdout",
          text: `call ${i}`,
          truncated: false,
          tool_signature: SIG_LOOP,
        }),
      );
      expect(detectRunaway(hw.state, hw.state.limits, hw.currentTs())).toBeNull();
    }
    hw.stepCascade(
      hw.makeEvent("worker.output", {
        task_id: wid,
        line_no: 8,
        stream: "stdout",
        text: "call 8",
        truncated: false,
        tool_signature: SIG_LOOP,
      }),
    );
    const wHit = detectRunaway(hw.state, hw.state.limits, hw.currentTs());
    expect(wHit).toMatchObject({
      detector: "repeat_tool_signature",
      level: "warn",
      observed: 8,
      threshold: 8,
      task_id: wid,
    });

    // Super-agent loop across 3 turns in classify (8 identical get_goal calls)
    const ha = new WorkflowHarness();
    ha.receiveGoal();
    let lastTurn = "";
    const counts = [3, 3, 2];
    for (let t = 0; t < counts.length; t += 1) {
      const { turnId } = ha.startTurn();
      lastTurn = turnId;
      for (let s = 1; s <= counts[t]!; s += 1) {
        ha.stepCascade(
          ha.makeEvent("agent.tool.called", {
            turn_id: turnId,
            step: s,
            tool: "get_goal",
            args_preview: "{}",
          }),
        );
      }
      if (t < 2) {
        ha.stepCascade(
          ha.makeEvent("agent.turn.failed", {
            turn_id: turnId,
            phase: "classify",
            kind: "aborted",
            detail: "retry",
            invalid_args_preview: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          }),
        );
      }
    }
    const aHit = detectRunaway(ha.state, ha.state.limits, ha.currentTs());
    expect(aHit).toMatchObject({
      detector: "repeat_tool_signature",
      level: "warn",
      observed: 8,
      threshold: 8,
      task_id: null,
      turn_id: lastTurn,
    });
  });

  it("fires no_progress (5 completed non-progress turns, turn_id=null) and phase_reentry (6th entry to dispatch) (C3-RUN-01a, R2 C5/C-05)", () => {
    // no_progress: 5 turns that conclude without progress (4 aborted + 5th aborted/rejected/failed)
    const hnp = new WorkflowHarness();
    hnp.receiveGoal({ limits_snapshot: { max_aborts_per_phase: 10, max_rejections_per_phase: 10 } });
    for (let i = 1; i <= 5; i += 1) {
      const { turnId } = hnp.startTurn();
      expect(detectRunaway(hnp.state, hnp.state.limits, hnp.currentTs()), `turn ${i} started`).toBeNull();
      hnp.stepCascade(
        hnp.makeEvent("agent.turn.failed", {
          turn_id: turnId,
          phase: "classify",
          kind: "aborted",
          detail: "aborted",
          invalid_args_preview: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        }),
      );
      if (i < 5) {
        expect(detectRunaway(hnp.state, hnp.state.limits, hnp.currentTs()), `turn ${i} aborted`).toBeNull();
      }
    }
    const npHit = detectRunaway(hnp.state, hnp.state.limits, hnp.currentTs());
    expect(npHit).toMatchObject({
      detector: "no_progress",
      level: "warn",
      observed: 5,
      threshold: 5,
      task_id: null,
      turn_id: null,
    });

    // phase_reentry: dispatch entered 6th time
    const hre = new WorkflowHarness();
    hre.receiveGoal();
    hre.decideAndAllow("classify", { size: "small", reason: "bug" });
    hre.state = {
      ...hre.state,
      counters: {
        ...hre.state.counters,
        phase_entries: { ...hre.state.counters.phase_entries, dispatch: 6 },
      },
    };
    const reHit = detectRunaway(hre.state, hre.state.limits, hre.currentTs());
    expect(reHit).toMatchObject({
      detector: "phase_reentry",
      level: "warn",
      observed: 6,
      threshold: 6,
      task_id: null,
      turn_id: null,
    });
  });
});

describe("D8: runaway detection — legitimate runs never fire (C3-RUN-01b)", () => {
  it("never fires on heartbeat, slow-progress, small, large, reviewing, text-lookalike, or agent-normal-reads", () => {
    // 1. heartbeat (9 minutes, heartbeat every 10s with tool_signature: null)
    const hh = new WorkflowHarness("g_01JD00000000000000000000H1", "2026-11-27T10:00:00.000Z");
    hh.receiveGoal();
    hh.decideAndAllow("classify", { size: "small", reason: "bug" });
    hh.decideAndAllow("dispatch", { objective: "fix", scope_globs: ["src/**"] });
    const hWid = hh.state.current.worker_task_id!;
    hh.workerStart(hWid);
    for (let i = 1; i <= 54; i += 1) {
      const ts = hh.nextTs(10_000);
      hh.stepCascade(
        hh.makeEvent(
          "worker.output",
          {
            task_id: hWid,
            line_no: i,
            stream: "stdout",
            text: "heartbeat",
            truncated: false,
            tool_signature: null,
          },
          { ts },
        ),
      );
      expect(detectRunaway(hh.state, hh.state.limits, ts)).toBeNull();
    }

    // 2. slow-progress (worker.progress refreshes silent AND resets turns_since_progress)
    const hs = new WorkflowHarness("g_01JD00000000000000000000S1", "2026-11-27T10:00:00.000Z");
    hs.receiveGoal();
    hs.decideAndAllow("classify", { size: "small", reason: "bug" });
    hs.decideAndAllow("dispatch", { objective: "fix", scope_globs: ["src/**"] });
    const sWid = hs.state.current.worker_task_id!;
    hs.workerStart(sWid);
    const hashes = [COMMIT_B, COMMIT_C, COMMIT_D];
    for (let i = 0; i < hashes.length; i += 1) {
      const ts = hs.nextTs(90_000); // 90s between progress samples, NO worker.output at all!
      hs.stepCascade(
        hs.makeEvent(
          "worker.progress",
          {
            task_id: sWid,
            outbox_id: hs.outboxByTask.get(sWid)!,
            sample_seq: i + 1,
            tree_hash: hashes[i]!,
            changed_files: i + 1,
          },
          { ts },
        ),
      );
      expect(detectRunaway(hs.state, hs.state.limits, ts)).toBeNull();
    }

    // 3. reviewing for 4 minutes (no running worker -> silent does NOT apply)
    hs.workerExit("exited", sWid);
    hs.taskEvidence({ taskId: sWid, diff_artifact: ARTIFACT_1 });
    hs.reviewStart();
    expect(detectRunaway(hs.state, hs.state.limits, hs.nextTs(240_000))).toBeNull();

    // 4. text-lookalike (8 identical texts, tool_signature: null) & distinct tool_signature
    const ht = new WorkflowHarness();
    ht.receiveGoal();
    ht.decideAndAllow("classify", { size: "small", reason: "bug" });
    ht.decideAndAllow("dispatch", { objective: "fix", scope_globs: ["src/**"] });
    const tWid = ht.state.current.worker_task_id!;
    ht.workerStart(tWid);
    for (let i = 1; i <= 8; i += 1) {
      ht.stepCascade(
        ht.makeEvent("worker.output", {
          task_id: tWid,
          line_no: i,
          stream: "stdout",
          text: "same line text",
          truncated: false,
          tool_signature: null,
        }),
      );
      expect(detectRunaway(ht.state, ht.state.limits, ht.currentTs())).toBeNull();
    }
    // 7 of SIG_LOOP then 1 of SIG_OTHER -> not 8 consecutive identical
    for (let i = 9; i <= 15; i += 1) {
      ht.stepCascade(
        ht.makeEvent("worker.output", {
          task_id: tWid,
          line_no: i,
          stream: "stdout",
          text: "x",
          truncated: false,
          tool_signature: SIG_LOOP,
        }),
      );
    }
    ht.stepCascade(
      ht.makeEvent("worker.output", {
        task_id: tWid,
        line_no: 16,
        stream: "stdout",
        text: "y",
        truncated: false,
        tool_signature: SIG_OTHER,
      }),
    );
    expect(detectRunaway(ht.state, ht.state.limits, ht.currentTs())).toBeNull();

    // 5. agent-normal-reads: 5 turns in classify (2 aborted, 1 rejected, 1 failed, 1 success), 1 get_goal per turn
    const hn = new WorkflowHarness();
    hn.receiveGoal();
    for (let i = 0; i < 2; i += 1) {
      const { turnId } = hn.startTurn();
      hn.stepCascade(hn.makeEvent("agent.tool.called", { turn_id: turnId, step: 1, tool: "get_goal", args_preview: "{}" }));
      expect(detectRunaway(hn.state, hn.state.limits, hn.currentTs())).toBeNull();
      hn.stepCascade(
        hn.makeEvent("agent.turn.failed", {
          turn_id: turnId,
          phase: "classify",
          kind: "aborted",
          detail: "aborted",
          invalid_args_preview: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        }),
      );
    }
    // Turn 3 rejected
    const { turnId: tn3 } = hn.startTurn();
    hn.stepCascade(hn.makeEvent("agent.tool.called", { turn_id: tn3, step: 1, tool: "get_goal", args_preview: "{}" }));
    expect(detectRunaway(hn.state, hn.state.limits, hn.currentTs())).toBeNull();
    const dec3 = hn.makeEvent("agent.decision", {
      turn_id: tn3,
      decision: { tool: "classify", args: { size: "small", reason: "bug" } },
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    hn.stepCascade(dec3);
    hn.stepCascade(
      hn.makeEvent("policy.rejected", {
        decision_event_id: dec3.id,
        turn_id: tn3,
        tool: "classify",
        rule: "schema",
        detail: "bad",
        overreach: false,
        rejections_in_phase: 1,
      }),
    );
    // Turn 4 invalid_decision
    const { turnId: tn4 } = hn.startTurn();
    hn.stepCascade(hn.makeEvent("agent.tool.called", { turn_id: tn4, step: 1, tool: "get_goal", args_preview: "{}" }));
    expect(detectRunaway(hn.state, hn.state.limits, hn.currentTs())).toBeNull();
    hn.stepCascade(
      hn.makeEvent("agent.turn.failed", {
        turn_id: tn4,
        phase: "classify",
        kind: "invalid_decision",
        detail: "bad",
        invalid_args_preview: null,
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    );
    // Turn 5 under DEFAULT guard_no_progress_turns=5 (R2 C5/C-05): MUST NOT false-fire at T5 start, read, or decision!
    const { turnId: tn5 } = hn.startTurn();
    expect(detectRunaway(hn.state, hn.state.limits, hn.currentTs()), "T5 started under default threshold 5").toBeNull();
    hn.stepCascade(hn.makeEvent("agent.tool.called", { turn_id: tn5, step: 1, tool: "get_goal", args_preview: "{}" }));
    expect(detectRunaway(hn.state, hn.state.limits, hn.currentTs()), "T5 read under default threshold 5").toBeNull();
    const dec5 = hn.makeEvent("agent.decision", {
      turn_id: tn5,
      decision: { tool: "classify", args: { size: "small", reason: "bug" } },
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    hn.stepCascade(dec5);
    expect(detectRunaway(hn.state, hn.state.limits, hn.currentTs()), "T5 decided under default threshold 5").toBeNull();
    hn.stepCascade(
      hn.makeEvent("policy.allowed", {
        decision_event_id: dec5.id,
        turn_id: tn5,
        tool: "classify",
        flags: [],
      }),
    );
    expect(hn.state.phase).toBe("dispatch");
    expect(detectRunaway(hn.state, hn.state.limits, hn.currentTs()), "T5 done -> dispatch").toBeNull();

    // 6. Full small -> fixed sequence: detectRunaway is null after every single event (C3-RUN-01b [small])
    const hSmall = new WorkflowHarness("g_01JD00000000000000000000SM", "2026-11-27T10:00:00.000Z");
    const checkAfterStep = (harness: WorkflowHarness): void => {
      const orig = harness.stepOne.bind(harness);
      harness.stepOne = (ev, validate = true) => {
        const effs = orig(ev, validate);
        expect(detectRunaway(harness.state, harness.state.limits, ev.ts), ev.type).toBeNull();
        return effs;
      };
    };
    checkAfterStep(hSmall);
    hSmall.receiveGoal();
    hSmall.decideAndAllow("classify", { size: "small", reason: "bug" });
    hSmall.decideAndAllow("dispatch", { objective: "fix", scope_globs: ["src/**"] });
    hSmall.workerStart();
    hSmall.workerExit("exited");
    hSmall.taskEvidence({ result_commit: COMMIT_B, diff_artifact: ARTIFACT_1 });
    hSmall.reviewStart();
    hSmall.reviewPass();
    hSmall.decideAndAllow("finish", { outcome: "fixed", summary: "done", evidence: [ARTIFACT_1] });
    expect(hSmall.state.phase).toBe("finished");

    // 7. Full large 2-step + replan -> fixed sequence: detectRunaway is null after every event (C3-RUN-01b [large])
    const hLarge = new WorkflowHarness("g_01JD00000000000000000000RG", "2026-11-27T10:00:00.000Z");
    checkAfterStep(hLarge);
    hLarge.receiveGoal({ flags_snapshot: { "workflow.large": true } });
    hLarge.decideAndAllow("classify", { size: "large", reason: "two modules" });
    hLarge.decideAndAllow("submit_plan", {
      steps: [
        { id: "s1", objective: "fix cart", depends_on: [], scope_globs: ["src/cart/**"], acceptance: "ok" },
        { id: "s2", objective: "fix pay", depends_on: ["s1"], scope_globs: ["src/pay/**"], acceptance: "ok" },
      ],
    });
    hLarge.decideAndAllow("dispatch", { step_id: "s1", objective: "fix cart", scope_globs: ["src/cart/**"] });
    hLarge.workerStart();
    hLarge.workerExit("exited");
    hLarge.taskEvidence({ result_commit: COMMIT_B, diff_artifact: ARTIFACT_1 });
    hLarge.reviewStart();
    hLarge.reviewPass();
    hLarge.decideAndAllow("dispatch", { step_id: "s2", objective: "fix pay", scope_globs: ["src/pay/**"] });
    hLarge.workerStart();
    hLarge.workerExit("crashed");
    hLarge.decideAndAllow("replan", { reason: "split cleanly" });
    hLarge.decideAndAllow("submit_plan", {
      steps: [{ id: "s2", objective: "fix pay v2", depends_on: [], scope_globs: ["src/pay/**"], acceptance: "ok" }],
    });
    hLarge.decideAndAllow("dispatch", { step_id: "s2", objective: "fix pay v2", scope_globs: ["src/pay/**"] });
    hLarge.workerStart();
    hLarge.workerExit("exited");
    hLarge.taskEvidence({ result_commit: COMMIT_C, diff_artifact: ARTIFACT_2 });
    hLarge.reviewStart();
    hLarge.reviewPass();
    hLarge.reviewStart();
    hLarge.reviewPass();
    hLarge.decideAndAllow("finish", { outcome: "fixed", summary: "all fixed", evidence: [ARTIFACT_1, ARTIFACT_2] });
    expect(hLarge.state.phase).toBe("finished");
  });

  it("refreshes last_progress_ts on A -> B -> A worker.progress so silent does not false-fire (R1 A1-C3 / A2-C-07, R46)", () => {
    const h = new WorkflowHarness("g_01JD00000000000000000000AB", "2026-11-27T10:00:00.000Z");
    h.receiveGoal();
    h.decideAndAllow("classify", { size: "small", reason: "bug" });
    h.decideAndAllow("dispatch", { objective: "fix", scope_globs: ["src/**"] });
    const wid = h.state.current.worker_task_id!;
    h.workerStart(wid);
    const outboxId = h.outboxByTask.get(wid)!;
    const startMs = Date.parse(h.state.tasks[wid]!.started_ts!);

    const t30 = new Date(startMs + 30_000).toISOString();
    const t60 = new Date(startMs + 60_000).toISOString();
    const t90 = new Date(startMs + 90_000).toISOString();
    const t180 = new Date(startMs + 180_000).toISOString();

    h.stepCascade(
      h.makeEvent(
        "worker.progress",
        { task_id: wid, outbox_id: outboxId, sample_seq: 1, tree_hash: COMMIT_B, changed_files: 1 },
        { ts: t30 },
      ),
    );
    h.stepCascade(
      h.makeEvent(
        "worker.progress",
        { task_id: wid, outbox_id: outboxId, sample_seq: 2, tree_hash: COMMIT_C, changed_files: 2 },
        { ts: t60 },
      ),
    );
    h.stepCascade(
      h.makeEvent(
        "worker.progress",
        { task_id: wid, outbox_id: outboxId, sample_seq: 3, tree_hash: COMMIT_B, changed_files: 1 },
        { ts: t90 },
      ),
    );

    expect(h.state.tasks[wid]?.last_progress_ts).toBe(t90);
    // 180s - 90s = 90s < 120s -> MUST NOT trigger silent!
    expect(detectRunaway(h.state, h.state.limits, t180)).toBeNull();

    // Redelivery of sample_seq 3 is duplicate with 0 effects
    const dupEffs = h.stepOne(
      h.makeEvent(
        "worker.progress",
        { task_id: wid, outbox_id: outboxId, sample_seq: 3, tree_hash: COMMIT_B, changed_files: 1 },
        { ts: t90 },
      ),
    );
    expect(dupEffs).toEqual([]);
  });
});

describe("D8: L0 resource_* exclusion from L2 ladder (R1 A1-C4 / A2-C-01, frozen R41, C3-RUN-02a)", () => {
  it("excludes resource_* from L2 ladder across batch boundary and restart, stopping immediately on paired worker.exited", () => {
    const h = new WorkflowHarness("g_01JD00000000000000000000R0", "2026-11-27T10:00:00.000Z");
    h.receiveGoal();
    h.decideAndAllow("classify", { size: "small", reason: "bug" });
    h.decideAndAllow("dispatch", { objective: "fix", scope_globs: ["src/**"] });
    const wid = h.state.current.worker_task_id!;
    h.workerStart(wid);
    const ts = h.nextTs(5_000);

    // Step 1: C6 writes guard.escalated{terminate, resource_output}
    h.stepCascade(
      h.makeEvent(
        "guard.escalated",
        {
          level: "terminate",
          detector: "resource_output",
          task_id: wid,
          turn_id: null,
          observed: 10_000_000,
          threshold: 5_000_000,
          detail: "output limit exceeded",
        },
        { ts },
      ),
    );

    // [l0-cross-batch]: worker.exited not folded yet -> detectRunaway MUST return null (NOT revoke_lease!)
    expect(h.state.guard.highest_level).toBeNull();
    expect(h.state.guard.latched).toBe(false);
    expect(detectRunaway(h.state, h.state.limits, ts)).toBeNull();

    // [l0-restart]: rehydrating at cut-point between L0 terminate and worker.exited also returns null
    const rehydrated = Goal.rehydrate(h.events, DEPS);
    expect(detectRunaway(rehydrated, rehydrated.limits, ts)).toBeNull();

    // [resource]: folding paired worker.exited{crashed} immediately stops with runaway_detected (no stop level, no recover)
    const exitEffs = h.workerExit("crashed", wid);
    expect(h.state.phase).toBe("stopped");
    expect(h.state.stop_reason).toBe("runaway_detected");
    expect(exitEffs[0]).toEqual({ type: "cancel_timer", key: `worker:${wid}` });
    expect(exitEffs[1]).toMatchObject({
      type: "emit",
      draft: { type: "goal.stopped", payload: { reason: "runaway_detected" } },
    });
    expect(exitEffs[2]).toEqual({ type: "cancel_timer", key: "goal:wallclock" });
    expect(exitEffs.some((e) => e.type === "need_decision")).toBe(false);
    expect(exitEffs.some((e) => e.type === "emit" && e.draft.type === "task.created")).toBe(false);
    expect(detectRunaway(h.state, h.state.limits, ts)).toBeNull();
  });
});

describe("D8: runaway escalation ladder — monotonic and latched (C3-RUN-02a L2 rows)", () => {
  it("progresses full ladder warn -> narrow_tools -> abort -> terminate -> revoke_lease -> stop -> null", () => {
    const h = new WorkflowHarness("g_01JD00000000000000000000M1", "2026-11-27T10:00:00.000Z");
    h.receiveGoal();
    h.decideAndAllow("classify", { size: "small", reason: "bug" });
    h.decideAndAllow("dispatch", { objective: "fix", scope_globs: ["src/**"] });
    const wid = h.state.current.worker_task_id!;
    h.workerStart(wid);
    const silentTs = new Date(Date.parse(h.state.tasks[wid]!.started_ts!) + 130_000).toISOString();

    const expectedOrder: GuardLevel[] = [
      "warn",
      "narrow_tools",
      "abort",
      "terminate",
      "revoke_lease",
      "stop",
    ];
    const observedLevels: GuardLevel[] = [];
    for (const expectedLevel of expectedOrder) {
      const det = detectRunaway(h.state, h.state.limits, silentTs);
      expect(det?.level).toBe(expectedLevel);
      observedLevels.push(det!.level);
      h.stepCascade(
        h.makeEvent("guard.escalated", {
          level: det!.level,
          detector: det!.detector,
          task_id: det!.task_id,
          turn_id: det!.turn_id,
          observed: det!.observed,
          threshold: det!.threshold,
          detail: "l2",
        }),
      );
    }
    expect(observedLevels).toEqual(expectedOrder);
    expect(h.state.phase).toBe("stopped");
    expect(h.state.stop_reason).toBe("runaway_detected");
    expect(detectRunaway(h.state, h.state.limits, silentTs)).toBeNull();
  });

  it("stays latched after worker exit (latched-after-exit), continues cross-detector, and clears before abort", () => {
    // 1. latched-after-exit
    const hl = new WorkflowHarness("g_01JD00000000000000000000M2", "2026-11-27T10:00:00.000Z");
    hl.receiveGoal();
    hl.decideAndAllow("classify", { size: "small", reason: "bug" });
    hl.decideAndAllow("dispatch", { objective: "fix", scope_globs: ["src/**"] });
    const wid = hl.state.current.worker_task_id!;
    hl.workerStart(wid);
    const silentTs = new Date(Date.parse(hl.state.tasks[wid]!.started_ts!) + 130_000).toISOString();
    for (const lvl of ["warn", "narrow_tools", "abort", "terminate"] as GuardLevel[]) {
      hl.stepCascade(
        hl.makeEvent("guard.escalated", {
          level: lvl,
          detector: "silent",
          task_id: wid,
          turn_id: null,
          observed: 130,
          threshold: 120,
          detail: "silent",
        }),
      );
    }
    hl.workerExit("killed", wid); // silent no longer holds!
    const next1 = detectRunaway(hl.state, hl.state.limits, silentTs);
    expect(next1?.level).toBe("revoke_lease");
    hl.stepCascade(
      hl.makeEvent("guard.escalated", {
        level: "revoke_lease",
        detector: "silent",
        task_id: wid,
        turn_id: null,
        observed: 130,
        threshold: 120,
        detail: "silent",
      }),
    );
    const next2 = detectRunaway(hl.state, hl.state.limits, silentTs);
    expect(next2?.level).toBe("stop");
    expect(projection(hl.state).guard_narrowed).toBe(true);

    // 2. cross-detector: narrow_tools on repeat_tool_signature, then no_progress fires -> abort
    const hc = new WorkflowHarness();
    hc.receiveGoal({ limits_snapshot: { max_aborts_per_phase: 10 } });
    hc.stepCascade(
      hc.makeEvent("guard.escalated", {
        level: "narrow_tools",
        detector: "repeat_tool_signature",
        task_id: null,
        turn_id: null,
        observed: 8,
        threshold: 8,
        detail: "loop",
      }),
    );
    for (let i = 0; i < 5; i += 1) {
      const { turnId } = hc.startTurn();
      hc.stepCascade(
        hc.makeEvent("agent.turn.failed", {
          turn_id: turnId,
          phase: "classify",
          kind: "aborted",
          detail: "aborted",
          invalid_args_preview: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        }),
      );
    }
    const cross = detectRunaway(hc.state, hc.state.limits, hc.currentTs());
    expect(cross).toMatchObject({ detector: "no_progress", level: "abort" });

    // 3. clears-before-abort: warn recorded, worker outputs again -> null
    const hcl = new WorkflowHarness("g_01JD00000000000000000000M3", "2026-11-27T10:00:00.000Z");
    hcl.receiveGoal();
    hcl.decideAndAllow("classify", { size: "small", reason: "bug" });
    hcl.decideAndAllow("dispatch", { objective: "fix", scope_globs: ["src/**"] });
    const cWid = hcl.state.current.worker_task_id!;
    hcl.workerStart(cWid);
    hcl.stepCascade(
      hcl.makeEvent("guard.escalated", {
        level: "warn",
        detector: "silent",
        task_id: cWid,
        turn_id: null,
        observed: 125,
        threshold: 120,
        detail: "silent",
      }),
    );
    const freshTs = new Date(Date.parse(hcl.state.tasks[cWid]!.started_ts!) + 130_000).toISOString();
    hcl.stepCascade(
      hcl.makeEvent(
        "worker.output",
        {
          task_id: cWid,
          line_no: 1,
          stream: "stdout",
          text: "resumed",
          truncated: false,
          tool_signature: null,
        },
        { ts: freshTs },
      ),
    );
    expect(detectRunaway(hcl.state, hcl.state.limits, freshTs)).toBeNull();
  });

  it("deduplicates replayed agent.tool.called and worker.output envelopes before updating signatures or timestamps while still firing on 8 distinct identical signatures (R3 A1-C2/A2-C-02)", () => {
    // 1. Replaying the exact same C1-valid agent.tool.called envelope 8 times must NOT increment repeat_tool_signature
    const hAgent = new WorkflowHarness("g_01JD00000000000000000000D1", "2026-11-27T10:00:00.000Z");
    hAgent.receiveGoal();
    const { turnId } = hAgent.startTurn();
    const singleToolEv = hAgent.makeEvent("agent.tool.called", {
      turn_id: turnId,
      step: 1,
      tool: "read_file",
      args_preview: '{"path":"src/cart.ts"}',
    });
    expect(validateEvent(singleToolEv).ok).toBe(true);

    const first = step(hAgent.state, singleToolEv, DEPS);
    hAgent.state = first.state;
    expect(detectRunaway(hAgent.state, hAgent.state.limits, hAgent.currentTs())).toBeNull();

    for (let i = 0; i < 7; i += 1) {
      const replay = step(hAgent.state, singleToolEv, DEPS);
      expect(replay.effects).toEqual([]);
      expect(replay.state).toBe(first.state);
      hAgent.state = replay.state;
    }
    expect(detectRunaway(hAgent.state, hAgent.state.limits, hAgent.currentTs())).toBeNull();

    // Positive control: 7 more DISTINCT events (total 8 distinct) with identical signature MUST fire warn
    for (let i = 2; i <= 8; i += 1) {
      const distinctEv = hAgent.makeEvent("agent.tool.called", {
        turn_id: turnId,
        step: i,
        tool: "read_file",
        args_preview: '{"path":"src/cart.ts"}',
      });
      expect(validateEvent(distinctEv).ok).toBe(true);
      hAgent.stepCascade(distinctEv);
    }
    expect(detectRunaway(hAgent.state, hAgent.state.limits, hAgent.currentTs())).toMatchObject({
      detector: "repeat_tool_signature",
      level: "warn",
      observed: 8,
      threshold: 8,
      task_id: null,
      turn_id: turnId,
    });

    // 2. Replaying the exact same C1-valid worker.output envelope 8 times must NOT accumulate signatures or refresh timestamps
    const hWorker = new WorkflowHarness("g_01JD00000000000000000000D2", "2026-11-27T10:00:00.000Z");
    hWorker.receiveGoal();
    hWorker.decideAndAllow("classify", { size: "small", reason: "bug" });
    hWorker.decideAndAllow("dispatch", { objective: "fix", scope_globs: ["src/**"] });
    const wid = hWorker.state.current.worker_task_id!;
    hWorker.workerStart(wid);
    const singleOutEv = hWorker.makeEvent("worker.output", {
      task_id: wid,
      line_no: 1,
      stream: "stdout",
      text: "running test",
      truncated: false,
      tool_signature: SIG_LOOP,
    });
    expect(validateEvent(singleOutEv).ok).toBe(true);

    const firstOut = step(hWorker.state, singleOutEv, DEPS);
    hWorker.state = firstOut.state;
    for (let i = 0; i < 7; i += 1) {
      const replayOut = step(hWorker.state, singleOutEv, DEPS);
      expect(replayOut.effects).toEqual([]);
      expect(replayOut.state).toBe(firstOut.state);
      hWorker.state = replayOut.state;
    }
    expect(hWorker.state.tasks[wid]!.worker_signatures).toHaveLength(1);
    expect(detectRunaway(hWorker.state, hWorker.state.limits, hWorker.currentTs())).toBeNull();

    // Positive control: 7 more DISTINCT worker.output events (total 8 distinct) with SIG_LOOP MUST fire warn
    for (let i = 2; i <= 8; i += 1) {
      const distinctOut = hWorker.makeEvent("worker.output", {
        task_id: wid,
        line_no: i,
        stream: "stdout",
        text: "running test",
        truncated: false,
        tool_signature: SIG_LOOP,
      });
      expect(validateEvent(distinctOut).ok).toBe(true);
      hWorker.stepCascade(distinctOut);
    }
    expect(detectRunaway(hWorker.state, hWorker.state.limits, hWorker.currentTs())).toMatchObject({
      detector: "repeat_tool_signature",
      level: "warn",
      observed: 8,
      threshold: 8,
      task_id: wid,
      turn_id: null,
    });
  });

  it("clears unlatched super-agent repeat_tool_signature upon leaving dispatch into working and matches Goal.rehydrate at the cut-point (R4 A1-C2)", () => {
    const h = new WorkflowHarness("g_01JD00000000000000000000D3", "2026-11-27T10:00:00.000Z");
    h.receiveGoal();
    h.decideAndAllow("classify", { size: "small", reason: "bug" });
    expect(h.state.phase).toBe("dispatch");

    // Turn 1 in dispatch: 4 identical get_goal calls, then aborted
    const { turnId: t1 } = h.startTurn();
    for (let s = 1; s <= 4; s += 1) {
      h.stepCascade(
        h.makeEvent("agent.tool.called", {
          turn_id: t1,
          step: s,
          tool: "get_goal",
          args_preview: "{}",
        }),
      );
    }
    h.stepCascade(
      h.makeEvent("agent.turn.failed", {
        turn_id: t1,
        phase: "dispatch",
        kind: "aborted",
        detail: "retry",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      }),
    );

    // Turn 2 in dispatch: 4 more identical get_goal calls (total 8 across 2 turns in same dispatch visit)
    const { turnId: t2 } = h.startTurn();
    for (let s = 1; s <= 4; s += 1) {
      h.stepCascade(
        h.makeEvent("agent.tool.called", {
          turn_id: t2,
          step: s,
          tool: "get_goal",
          args_preview: "{}",
        }),
      );
    }

    const warnHit = detectRunaway(h.state, h.state.limits, h.currentTs());
    expect(warnHit).toMatchObject({
      detector: "repeat_tool_signature",
      level: "warn",
      observed: 8,
      threshold: 8,
      task_id: null,
      turn_id: t2,
    });

    // Record warn (unlatched: below abort)
    h.stepCascade(
      h.makeEvent("guard.escalated", {
        level: "warn",
        detector: "repeat_tool_signature",
        task_id: null,
        turn_id: t2,
        observed: 8,
        threshold: 8,
        detail: "warn",
      }),
    );

    // Legitimate dispatch decision allowed by real Policy transitions dispatch -> working
    const dispatchArgs = { objective: "fix bug", scope_globs: ["src/**"] };
    expect(check(h.state, { tool: "dispatch", args: dispatchArgs }, { schema_ok: true })).toEqual({
      allow: true,
      flags: [],
    });
    const decEv = h.makeEvent("agent.decision", {
      turn_id: t2,
      decision: { tool: "dispatch", args: dispatchArgs },
      usage: { input_tokens: 100, output_tokens: 50 },
    });
    h.stepCascade(decEv);
    h.stepCascade(
      h.makeEvent("policy.allowed", {
        decision_event_id: decEv.id,
        turn_id: t2,
        tool: "dispatch",
        flags: [],
      }),
    );
    expect(h.state.phase).toBe("working");
    const wid = h.state.current.worker_task_id!;
    h.workerStart(wid);

    // Once in working with a fresh Worker, the old unlatched dispatch-phase tool count MUST NOT fire!
    expect(detectRunaway(h.state, h.state.limits, h.currentTs())).toBeNull();
    const rehydrated = Goal.rehydrate(h.events, DEPS);
    expect(detectRunaway(rehydrated, rehydrated.limits, h.currentTs())).toBeNull();
  });

  it("preserves latched detector, target, and thresholds across terminate -> revoke_lease -> stop even when silent also fires later and across Goal.rehydrate (R5 A1-C2/A2-C-03)", () => {
    const h = new WorkflowHarness("g_01JD00000000000000000000D4", "2026-11-27T10:00:00.000Z");
    h.receiveGoal();
    h.decideAndAllow("classify", { size: "small", reason: "bug" });
    h.decideAndAllow("dispatch", { objective: "fix", scope_globs: ["src/**"] });
    const wid = h.state.current.worker_task_id!;
    h.workerStart(wid);

    // 8 identical worker.output tool signatures trigger repeat_tool_signature
    for (let i = 1; i <= 8; i += 1) {
      h.stepCascade(
        h.makeEvent("worker.output", {
          task_id: wid,
          line_no: i,
          stream: "stdout",
          text: `loop ${i}`,
          truncated: false,
          tool_signature: SIG_LOOP,
        }),
      );
    }

    // Advance ladder through warn -> narrow_tools -> abort (latches on repeat_tool_signature!)
    for (const level of ["warn", "narrow_tools", "abort"] as const) {
      const det = detectRunaway(h.state, h.state.limits, h.currentTs());
      expect(det).toMatchObject({
        detector: "repeat_tool_signature",
        level,
        observed: 8,
        threshold: 8,
        task_id: wid,
        turn_id: null,
      });
      h.stepCascade(
        h.makeEvent("guard.escalated", {
          level,
          detector: det!.detector,
          task_id: det!.task_id,
          turn_id: det!.turn_id,
          observed: det!.observed,
          threshold: det!.threshold,
          detail: level,
        }),
      );
    }

    // Now advance clock past guard_silent_s (120s) so `silent` ALSO triggers on the same Worker!
    const silentTs = new Date(Date.parse(h.currentTs()) + 130_000).toISOString();

    // Verify BOTH live state AND Goal.rehydrate at this cut-point keep repeat_tool_signature attribution!
    const rehydratedAtAbort = Goal.rehydrate(h.events, DEPS);
    const expectedTerminate = {
      detector: "repeat_tool_signature",
      level: "terminate",
      observed: 8,
      threshold: 8,
      task_id: wid,
      turn_id: null,
    };
    expect(detectRunaway(h.state, h.state.limits, silentTs)).toEqual(expectedTerminate);
    expect(detectRunaway(rehydratedAtAbort, rehydratedAtAbort.limits, silentTs)).toEqual(expectedTerminate);

    // Advance terminate -> revoke_lease -> stop under silentTs; every step MUST preserve repeat_tool_signature
    const termDet = detectRunaway(h.state, h.state.limits, silentTs)!;
    h.stepCascade(
      h.makeEvent(
        "guard.escalated",
        {
          level: termDet.level,
          detector: termDet.detector,
          task_id: termDet.task_id,
          turn_id: termDet.turn_id,
          observed: termDet.observed,
          threshold: termDet.threshold,
          detail: "terminate",
        },
        { ts: silentTs },
      ),
    );

    const revDet = detectRunaway(h.state, h.state.limits, silentTs);
    expect(revDet).toEqual({
      detector: "repeat_tool_signature",
      level: "revoke_lease",
      observed: 8,
      threshold: 8,
      task_id: wid,
      turn_id: null,
    });
    h.stepCascade(
      h.makeEvent(
        "guard.escalated",
        {
          level: revDet!.level,
          detector: revDet!.detector,
          task_id: revDet!.task_id,
          turn_id: revDet!.turn_id,
          observed: revDet!.observed,
          threshold: revDet!.threshold,
          detail: "revoke_lease",
        },
        { ts: silentTs },
      ),
    );

    const stopDet = detectRunaway(h.state, h.state.limits, silentTs);
    expect(stopDet).toEqual({
      detector: "repeat_tool_signature",
      level: "stop",
      observed: 8,
      threshold: 8,
      task_id: wid,
      turn_id: null,
    });
    const stopEffs = h.stepCascade(
      h.makeEvent(
        "guard.escalated",
        {
          level: stopDet!.level,
          detector: stopDet!.detector,
          task_id: stopDet!.task_id,
          turn_id: stopDet!.turn_id,
          observed: stopDet!.observed,
          threshold: stopDet!.threshold,
          detail: "stop",
        },
        { ts: silentTs },
      ),
    );
    expect(h.state.phase).toBe("stopped");
    expect(h.state.stop_reason).toBe("runaway_detected");
    const stopEmit = stopEffs.find((e) => e.type === "emit" && e.draft.type === "goal.stopped");
    expect(stopEmit).toBeDefined();
    if (stopEmit && stopEmit.type === "emit") {
      expect(String(stopEmit.draft.payload["summary"])).toContain("repeat_tool_signature");
      expect(String(stopEmit.draft.payload["summary"])).not.toContain("silent");
    }
  });

  it("keeps latched L2 ladder alive across worker.exited(crashed) between abort and terminate without early worker_crashed stop and matches Goal.rehydrate (R6 A1-C2)", () => {
    const h = new WorkflowHarness("g_01JD00000000000000000000R6");
    h.receiveGoal({ flags_snapshot: { "workflow.large": false } });
    h.decideAndAllow("classify", { size: "small", reason: "bug" });
    h.decideAndAllow("dispatch", { objective: "fix bug", scope_globs: ["src/**"] });
    const w1 = h.state.current.worker_task_id!;
    h.workerStart(w1);
    h.workerExit("crashed", w1);
    expect(h.state.phase).toBe("recover");

    // Exhaust the single retry on small Goal -> w2 has NO retries left
    h.decideAndAllow("retry", { task_id: w1, note: "retry once" });
    const w2 = h.state.current.worker_task_id!;
    h.workerStart(w2);

    // Silence w2 beyond guard_silent_s (120s) and advance L2 ladder to abort (latched, next = terminate)
    const silentTs = new Date(Date.parse(h.currentTs()) + 130_000).toISOString();
    for (const level of ["warn", "narrow_tools", "abort"] as const) {
      const det = detectRunaway(h.state, h.state.limits, silentTs);
      expect(det).toMatchObject({
        detector: "silent",
        level,
        task_id: w2,
        turn_id: null,
      });
      h.stepCascade(
        h.makeEvent(
          "guard.escalated",
          {
            level,
            detector: det!.detector,
            task_id: det!.task_id,
            turn_id: det!.turn_id,
            observed: det!.observed,
            threshold: det!.threshold,
            detail: level,
          },
          { ts: silentTs },
        ),
      );
    }
    expect(h.state.guard.latched).toBe(true);
    expect(h.state.guard.highest_level).toBe("abort");

    // Before guard.escalated(terminate) is recorded, w2 crashes on its own (Row #33)
    const crashEffs = h.workerExit("crashed", w2);

    // MUST stay non-terminal in working, record failed exit + cancel worker timer,
    // NEVER auto-stop as worker_crashed or enter recover while latched!
    expect(h.state.phase).toBe("working");
    expect(h.state.stop_reason).toBeNull();
    expect(h.state.tasks[w2]?.state).toBe("failed");
    expect(h.state.tasks[w2]?.exited_seen).toBe(true);
    expect(h.state.tasks[w2]?.retired).toBe(true);
    expect(h.state.current.worker_task_id).toBeNull();
    expect(crashEffs.some((e) => e.type === "cancel_timer" && e.key === `worker:${w2}`)).toBe(true);
    expect(crashEffs.some((e) => e.type === "need_decision")).toBe(false);
    expect(crashEffs.some((e) => e.type === "emit" && e.draft.type === "goal.stopped")).toBe(false);

    // Cut-point rehydrate equivalence and immediate continuation through terminate -> revoke_lease -> stop
    const rehydrated = Goal.rehydrate(h.events, DEPS);
    expect(rehydrated).toEqual(h.state);

    const termDet = detectRunaway(h.state, h.state.limits, silentTs);
    expect(termDet).toMatchObject({
      detector: "silent",
      level: "terminate",
      task_id: w2,
      turn_id: null,
    });
    expect(detectRunaway(rehydrated, rehydrated.limits, silentTs)).toEqual(termDet);

    // terminate after w2 already exited produces 0 stop_worker commands
    const termEffs = h.stepCascade(
      h.makeEvent(
        "guard.escalated",
        {
          level: termDet!.level,
          detector: termDet!.detector,
          task_id: termDet!.task_id,
          turn_id: termDet!.turn_id,
          observed: termDet!.observed,
          threshold: termDet!.threshold,
          detail: "terminate",
        },
        { ts: silentTs },
      ),
    );
    expect(termEffs.some((e) => e.type === "enqueue")).toBe(false);

    const revDet = detectRunaway(h.state, h.state.limits, silentTs);
    expect(revDet).toMatchObject({ detector: "silent", level: "revoke_lease", task_id: w2, turn_id: null });
    h.stepCascade(
      h.makeEvent(
        "guard.escalated",
        {
          level: revDet!.level,
          detector: revDet!.detector,
          task_id: revDet!.task_id,
          turn_id: revDet!.turn_id,
          observed: revDet!.observed,
          threshold: revDet!.threshold,
          detail: "revoke_lease",
        },
        { ts: silentTs },
      ),
    );

    const stopDet = detectRunaway(h.state, h.state.limits, silentTs);
    expect(stopDet).toMatchObject({ detector: "silent", level: "stop", task_id: w2, turn_id: null });
    const stopEffs = h.stepCascade(
      h.makeEvent(
        "guard.escalated",
        {
          level: stopDet!.level,
          detector: stopDet!.detector,
          task_id: stopDet!.task_id,
          turn_id: stopDet!.turn_id,
          observed: stopDet!.observed,
          threshold: stopDet!.threshold,
          detail: "stop",
        },
        { ts: silentTs },
      ),
    );
    expect(h.state.phase).toBe("stopped");
    expect(h.state.stop_reason).toBe("runaway_detected");
    expect(detectRunaway(h.state, h.state.limits, silentTs)).toBeNull();
    const stopEmit = stopEffs.find((e) => e.type === "emit" && e.draft.type === "goal.stopped");
    expect(stopEmit).toBeDefined();
    if (stopEmit && stopEmit.type === "emit") {
      expect(String(stopEmit.draft.payload["summary"])).toContain("silent");
    }
  });

  it("exempts currently open turn T4 aborted by C4 when guard.escalated(abort) attributes historical tool turn T3, and finishes latched L2 ladder (R7-01 A2 C-02)", () => {
    const h = new WorkflowHarness("g_01JD00000000000000000000R7");
    h.receiveGoal({ flags_snapshot: { "workflow.large": false } });

    // Two prior ordinary aborts in classify -> counters.aborts = 2
    for (let i = 1; i <= 2; i += 1) {
      const { turnId } = h.startTurn();
      h.stepCascade(
        h.makeEvent("agent.turn.failed", {
          turn_id: turnId,
          phase: "classify",
          kind: "aborted",
          detail: `ordinary abort ${i}`,
          invalid_args_preview: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        }),
      );
    }
    expect(h.state.counters.aborts).toBe(2);
    expect(h.state.phase).toBe("classify");

    // T3 triggers 8 identical tool calls -> warn & narrow_tools -> T3 finishes via rejected classify decision
    const { turnId: t3 } = h.startTurn();
    for (let s = 1; s <= 8; s += 1) {
      h.stepCascade(
        h.makeEvent("agent.tool.called", {
          turn_id: t3,
          step: s,
          tool: "get_goal",
          args_preview: "{}",
        }),
      );
    }
    for (const level of ["warn", "narrow_tools"] as const) {
      const det = detectRunaway(h.state, h.state.limits, h.currentTs());
      expect(det).toMatchObject({
        detector: "repeat_tool_signature",
        level,
        task_id: null,
        turn_id: t3,
      });
      h.stepCascade(
        h.makeEvent("guard.escalated", {
          level,
          detector: det!.detector,
          task_id: det!.task_id,
          turn_id: det!.turn_id,
          observed: det!.observed,
          threshold: det!.threshold,
          detail: level,
        }),
      );
    }
    // Complete T3 (decision + first policy.rejected under narrow_tools -> stays in classify, T3 closed)
    const decEv = h.makeEvent("agent.decision", {
      turn_id: t3,
      decision: { tool: "classify", args: { size: "small", reason: "bug" } },
      usage: { input_tokens: 50, output_tokens: 10 },
    });
    h.stepCascade(decEv);
    h.stepCascade(
      h.makeEvent("policy.rejected", {
        decision_event_id: decEv.id,
        turn_id: t3,
        tool: "classify",
        rule: "state_tool",
        detail: "tool_not_allowed at /tool: classify",
        overreach: false,
        rejections_in_phase: 1,
      }),
    );
    expect(h.state.phase).toBe("classify");
    expect(h.state.turn.open).toBe(false);

    // T4 starts (now open) -> detectRunaway attributes historical tool turn T3 for level=abort
    const { turnId: t4 } = h.startTurn();
    expect(h.state.turn.open).toBe(true);
    expect(h.state.turn.current_turn_id).toBe(t4);

    const abortDet = detectRunaway(h.state, h.state.limits, h.currentTs());
    expect(abortDet).toMatchObject({
      detector: "repeat_tool_signature",
      level: "abort",
      task_id: null,
      turn_id: t3,
    });
    h.stepCascade(
      h.makeEvent("guard.escalated", {
        level: "abort",
        detector: abortDet!.detector,
        task_id: abortDet!.task_id,
        turn_id: abortDet!.turn_id,
        observed: abortDet!.observed,
        threshold: abortDet!.threshold,
        detail: "abort",
      }),
    );
    expect(h.state.guard.latched).toBe(true);

    // Per C4-GRD-03, C4 aborts the currently open turn T4!
    h.stepCascade(
      h.makeEvent("agent.turn.failed", {
        turn_id: t4,
        phase: "classify",
        kind: "aborted",
        detail: "aborted by L2 guard",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      }),
    );

    // T4's guard-triggered abort MUST be exempted: aborts stays 2, Goal stays non-terminal,
    // exemption is consumed (reset to null), and latched L2 ladder finishes terminate -> revoke_lease -> stop!
    expect(h.state.counters.aborts).toBe(2);
    expect(h.state.phase).toBe("classify");
    expect(h.state.stop_reason).toBeNull();
    expect(h.state.guard.pending_guard_abort_turn_id).toBeNull();

    for (const expectedLevel of ["terminate", "revoke_lease", "stop"] as const) {
      const nextDet = detectRunaway(h.state, h.state.limits, h.currentTs());
      expect(nextDet).toMatchObject({
        detector: "repeat_tool_signature",
        level: expectedLevel,
        task_id: null,
        turn_id: t3,
      });
      h.stepCascade(
        h.makeEvent("guard.escalated", {
          level: expectedLevel,
          detector: nextDet!.detector,
          task_id: nextDet!.task_id,
          turn_id: nextDet!.turn_id,
          observed: nextDet!.observed,
          threshold: nextDet!.threshold,
          detail: expectedLevel,
        }),
      );
    }
    expect(h.state.phase).toBe("stopped");
    expect(h.state.stop_reason).toBe("runaway_detected");
    expect(detectRunaway(h.state, h.state.limits, h.currentTs())).toBeNull();
  });

  it("does NOT arm guard abort exemption when no turn is open, so a later ordinary abort still hits abort_loop at 3 (R7-01 A2 C-02)", () => {
    const h = new WorkflowHarness("g_01JD00000000000000000000RB");
    h.receiveGoal({ flags_snapshot: { "workflow.large": false } });

    let lastClosedTurn = "";
    for (let i = 1; i <= 2; i += 1) {
      const { turnId } = h.startTurn();
      lastClosedTurn = turnId;
      h.stepCascade(
        h.makeEvent("agent.turn.failed", {
          turn_id: turnId,
          phase: "classify",
          kind: "aborted",
          detail: `ordinary abort ${i}`,
          invalid_args_preview: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        }),
      );
    }
    expect(h.state.turn.open).toBe(false);
    expect(h.state.turn.current_turn_id).toBeNull();

    // guard.escalated(abort) arrives with NO open turn -> MUST NOT arm exemption for any future turn
    h.stepCascade(
      h.makeEvent("guard.escalated", {
        level: "abort",
        detector: "repeat_tool_signature",
        task_id: null,
        turn_id: lastClosedTurn,
        observed: 8,
        threshold: 8,
        detail: "abort with no open turn",
      }),
    );
    expect(h.state.guard.pending_guard_abort_turn_id).toBeNull();

    // A later ordinary abort on a fresh turn T3 MUST be counted (3rd abort -> abort_loop)
    const { turnId: t3 } = h.startTurn();
    h.stepCascade(
      h.makeEvent("agent.turn.failed", {
        turn_id: t3,
        phase: "classify",
        kind: "aborted",
        detail: "ordinary 3rd abort",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      }),
    );
    expect(h.state.counters.aborts).toBe(3);
    expect(h.state.phase).toBe("stopped");
    expect(h.state.stop_reason).toBe("internal_error");
  });
});
