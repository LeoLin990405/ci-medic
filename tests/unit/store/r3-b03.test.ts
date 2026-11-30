// A reactivated stop_worker must be able to die again without reusing the first dead key.
import { expect, it } from "vitest";
import { importAllOrFail } from "../../helpers/importOrFail.js";

const TASK = "t_01JD00000000000000000000T1";
const TASK_B = "t_01JD00000000000000000000T2";
const HASH = "ab".repeat(32);
const BASE = "a".repeat(40);

function limits(): Record<string, number> {
  const keys = [
    "worker_timeout_ms", "review_timeout_ms", "turn_timeout_ms", "max_plan_steps",
    "max_rejections_per_phase", "max_turn_failures_per_phase", "max_retry_per_step",
    "max_replan", "max_aborts_per_phase", "turn_token_reserve", "guard_repeat_tool_n",
    "guard_phase_reentry_n", "guard_no_progress_turns", "guard_silent_s",
    "guard_causation_depth_max", "guard_events_per_minute_max", "guard_delivery_max",
    "guard_output_bytes_max",
  ];
  const out: Record<string, number> = {};
  for (const key of keys) out[key] = key === "guard_output_bytes_max" ? 1024 : 1;
  return out;
}

function goalDraft(): Record<string, unknown> {
  return {
    type: "goal.received", v: 1, actor: "trigger", task_id: null, causation_id: null,
    idem_key: "root:goal.received",
    payload: {
      source: "api", external_ref: "rearm-dead", trigger: "manual", objective: "fix the fixture",
      target: {
        kind: "local-fixture", origin: "fixture", fixture: "demo", scenario: null,
        base_commit: BASE, allowed_scope: ["src/**"], manifest_sha256: null,
      },
      acceptance: { command_id: "test", argv_sha256: HASH },
      budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
      limits_snapshot: limits(),
      worker_kind: "mock", sandbox_kind: "worktree",
      flags_snapshot: {
        "worker.real": false, "sandbox.container": false, "review.llm": false,
        "trigger.github": false, "workflow.large": false, "telemetry.otlp": false,
      },
      evidence: [], mock_output: null, request_hash: HASH,
    },
  };
}

interface Store {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown>; events: Array<Record<string, unknown>> }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: {
    enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<{ outbox_id: string; rearmed?: boolean }>;
  }) => Promise<T>): Promise<T>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<Record<string, unknown>>>;
  failCommand(outboxId: string, token: string, failure: { dead: { error_code: string; error: string } }): Promise<{ ok: boolean; state?: string }>;
  readEvents(goalId: string, after: number, limit: number): Promise<Array<Record<string, unknown>>>;
}

it("R3-03 a reactivated stop_worker can die again and a sibling can still be claimed", async () => {
  const loaded = await importAllOrFail<Record<string, unknown>>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const factory = loaded["EventStoreFactory"] as { create(kind: string, config: unknown): Store };
  const store = factory.create("fake", { tenant_id: "default" });
  await store.start();
  const created = await store.createGoal({ draft: goalDraft() }, { max_active: 8 });
  const goalId = String(created.goal["goal_id"]);
  const lease = await store.acquireLease(goalId, "h1", 60_000);
  if (lease === null) throw new Error("lease missing");
  const held = { holder: "h1", epoch: lease.epoch };
  let stop = "";
  await store.withGoalTx(goalId, held, async (tx) => {
    const queued = await tx.enqueueCommand({
      kind: "stop_worker", task_id: TASK,
      payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
      idem_key: `stop_worker:${TASK}`,
    });
    stop = queued.outbox_id;
    await tx.enqueueCommand({
      kind: "start_worker", task_id: TASK_B,
      payload: {
        task_id: TASK_B, attempt: 1, executor: "mock", sandbox: "worktree", workspace_ref: "ws/demo",
        base: { kind: "fixture", commit: BASE }, objective: "do the task", scope_globs: ["src/**"],
        acceptance: { command_id: "test", argv_sha256: HASH }, evidence: [], mock_output: null,
      },
      idem_key: `start_worker:${TASK_B}`,
    });
  });
  const firstClaim = await store.claimCommands({ holder: "h1", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 });
  const firstToken = firstClaim[0]?.["claim_token"];
  if (typeof firstToken !== "string") throw new Error("first claim missing");
  expect(await store.failCommand(stop, firstToken, { dead: { error_code: "sandbox_unavailable", error: "gone" } })).toMatchObject({ ok: true, state: "dead" });
  await store.withGoalTx(goalId, held, async (tx) => {
    const again = await tx.enqueueCommand({
      kind: "stop_worker", task_id: TASK,
      payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
      idem_key: `stop_worker:${TASK}`,
    });
    expect(again.rearmed).toBe(true);
    expect(again.outbox_id).toBe(stop);
  });
  const secondClaim = await store.claimCommands({ holder: "h2", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 });
  const secondToken = secondClaim[0]?.["claim_token"];
  if (typeof secondToken !== "string") throw new Error("reactivated claim missing");
  expect(await store.failCommand(stop, secondToken, { dead: { error_code: "sandbox_unavailable", error: "gone again" } })).toMatchObject({ ok: true, state: "dead" });
  const dead = (await store.readEvents(goalId, 0, 20)).filter((event) => event["type"] === "outbox.dead");
  expect(dead.map((event) => event["idem_key"])).toEqual([
    `${stop}:outbox.dead`,
    `${stop}:outbox.dead:1`,
  ]);
  const sibling = await store.claimCommands({ holder: "h3", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  expect(sibling).toHaveLength(1);
  expect(sibling[0]?.["task_id"]).toBe(TASK_B);
});
