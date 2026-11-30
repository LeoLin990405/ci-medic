import { expect, it, vi } from "vitest";
import type { RunawayDetection, WorkflowState } from "../../../src/orchestration/domain/types.js";
import { withC4RunawayPlan, type C4RunawayPlan } from "../../helpers/c4/runaway.js";

const state = (goalId: string, phase = "classify", taskId: string | null = null, turnId: string | null = null) => ({
  goal_id: goalId,
  phase,
  current: { worker_task_id: taskId },
  turn: { current_turn_id: turnId },
}) as unknown as WorkflowState;

it("passes through the exact real domain when no C4 runaway plan is configured", () => {
  const result: RunawayDetection = {
    detector: "silent",
    level: "warn",
    observed: 2,
    threshold: 1,
    task_id: null,
    turn_id: null,
  };
  const real = vi.fn((..._args: unknown[]) => result);
  const domain = { detectRunaway: real, marker: "kept" };
  const adapted = withC4RunawayPlan(domain);
  expect(adapted).toBe(domain);
  expect(adapted.detectRunaway()).toBe(result);
  expect(real).toHaveBeenCalledOnce();
});

it("gates by phase without consuming levels, then consumes null and repeats the last level", () => {
  const real = vi.fn((..._args: unknown[]) => null);
  const adapted = withC4RunawayPlan({ detectRunaway: real }, {
    levels: ["warn", null],
    detector: "phase_reentry",
    start_phase: "dispatch",
  });
  expect(adapted.detectRunaway(state("goal-a", "classify"))).toBeNull();
  expect(real).not.toHaveBeenCalled();
  expect(adapted.detectRunaway(state("goal-a", "dispatch"))).toMatchObject({ level: "warn", detector: "phase_reentry" });
  expect(adapted.detectRunaway(state("goal-a", "dispatch"))).toBeNull();
  expect(adapted.detectRunaway(state("goal-a", "dispatch"))).toBeNull();
});

it("keeps ordinals isolated by Goal and returns current C3 task and turn IDs", () => {
  const adapted = withC4RunawayPlan({ detectRunaway: (..._args: unknown[]) => null }, {
    levels: ["warn", "stop"],
    detector: "repeat_tool_signature",
  });
  expect(adapted.detectRunaway(state("goal-a", "dispatch", "task-a", "turn-a"))).toMatchObject({
    detector: "repeat_tool_signature", level: "warn", observed: 1, threshold: 1, task_id: "task-a", turn_id: "turn-a",
  });
  expect(adapted.detectRunaway(state("goal-b", "dispatch", "task-b", "turn-b"))).toMatchObject({
    level: "warn", task_id: "task-b", turn_id: "turn-b",
  });
  expect(adapted.detectRunaway(state("goal-a", "dispatch", "task-a", "turn-a"))).toMatchObject({ level: "stop" });
  expect(adapted.detectRunaway(state("goal-b", "dispatch", "task-b", "turn-b"))).toMatchObject({ level: "stop" });
});

it("replays a constant stop on a fresh adapter without changing persisted C3 state", () => {
  const plan: C4RunawayPlan = { levels: ["stop"] };
  const restarted = withC4RunawayPlan({ detectRunaway: (..._args: unknown[]) => null }, plan);
  const persisted = { ...state("goal-a", "dispatch"), guard: { highest_level: "stop" } } as unknown as WorkflowState;
  expect(restarted.detectRunaway(persisted)).toMatchObject({ level: "stop" });
  expect(persisted.guard.highest_level).toBe("stop");
});

it("rejects malformed ladder levels, detector, phase, and empty plans", () => {
  const domain = { detectRunaway: (..._args: unknown[]) => null };
  expect(() => withC4RunawayPlan(domain, { levels: [] })).toThrow(/invalid C4 runaway plan/);
  expect(() => withC4RunawayPlan(domain, { levels: ["not-a-level"] as never })).toThrow(/invalid C4 runaway level/);
  expect(() => withC4RunawayPlan(domain, { levels: ["warn"], detector: "not-a-detector" })).toThrow(/invalid C4 runaway detector/);
  expect(() => withC4RunawayPlan(domain, { levels: ["warn"], start_phase: "not-a-phase" as never })).toThrow(/invalid C4 runaway phase/);
});
