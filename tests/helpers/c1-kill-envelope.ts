// Test helper: fill a logical kill-stream event out to a full C1 envelope so confirmation tests
// can exercise actor / task_id / payload rules instead of failing on absent envelope fields.
// Does not overwrite an explicit actor, task_id, or causation_id (conflicts stay conflicts).

import { eventHash, genesisHash, payloadSha256 } from "../../src/shared-kernel/index.js";

const ACTOR_FOR: Readonly<Record<string, string>> = {
  "goal.received": "trigger",
  "task.created": "host",
  "outbox.enqueued": "host",
  "outbox.dead": "host",
  "worker.started": "host",
  "worker.exited": "host",
  "review.started": "reviewer",
  "review.passed": "reviewer",
  "review.rejected": "reviewer",
  "goal.finished": "host",
  "goal.stopped": "host",
};

const HEX64 = "ab".repeat(32);
const CAUSATION = "e_01JD0000000000000000000CA1";
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const COMMIT40 = "a".repeat(40);

const GOAL_RECEIVED_DEFAULTS: Record<string, unknown> = {
  source: "api",
  external_ref: "idem-key-0001",
  trigger: "local-ci",
  objective: "Make the failing CI pass again",
  target: {
    kind: "local-fixture",
    origin: "fixture",
    fixture: "shop",
    scenario: "off-by-one",
    base_commit: COMMIT40,
    allowed_scope: ["src/**"],
    manifest_sha256: HEX64,
  },
  acceptance: { command_id: "test", argv_sha256: HEX64 },
  budget: { max_tokens: 200000, max_agent_turns: 20, max_worker_runs: 4, max_wall_clock_s: 1800 },
  limits_snapshot: {
    worker_timeout_ms: 600000,
    review_timeout_ms: 300000,
    turn_timeout_ms: 120000,
    max_plan_steps: 2,
    max_rejections_per_phase: 2,
    max_turn_failures_per_phase: 2,
    max_retry_per_step: 1,
    max_replan: 1,
    max_aborts_per_phase: 3,
    turn_token_reserve: 60000,
    guard_repeat_tool_n: 8,
    guard_phase_reentry_n: 6,
    guard_no_progress_turns: 5,
    guard_silent_s: 120,
    guard_causation_depth_max: 64,
    guard_events_per_minute_max: 600,
    guard_delivery_max: 5,
    guard_output_bytes_max: 1048576,
  },
  worker_kind: "mock",
  sandbox_kind: "worktree",
  flags_snapshot: {
    "worker.real": false,
    "sandbox.container": false,
    "review.llm": false,
    "trigger.github": false,
    "workflow.large": false,
    "telemetry.otlp": false,
  },
  evidence: [],
  mock_output: null,
  request_hash: HEX64,
};

function completeKillPayload(type: string, payload: unknown, taskId: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const p = payload as Record<string, unknown>;
  if (type === "task.created") {
    const role = p["role"] === "reviewer" ? "reviewer" : typeof p["role"] === "string" ? p["role"] : "worker";
    const fallbackTask = typeof taskId === "string" ? taskId : "t_01JD00000000000000000000T1";
    return {
      task_id: fallbackTask,
      role,
      step_id: null,
      plan_version: 0,
      executor: role === "reviewer" ? "review" : "mock",
      objective: "task",
      scope_globs: ["src/**"],
      attempt: 1,
      retry_of: null,
      workspace_ref: "ws/t1",
      base: { kind: "fixture", commit: COMMIT40 },
      ...p,
      task_id: p["task_id"] ?? fallbackTask,
      executor: p["executor"] ?? (role === "reviewer" ? "review" : "mock"),
      workspace_ref:
        typeof p["workspace_ref"] === "string" && /^ws\/[A-Za-z0-9_-]{1,80}$/.test(p["workspace_ref"])
          ? p["workspace_ref"]
          : "ws/t1",
    };
  }
  if (type === "goal.received") {
    return { ...GOAL_RECEIVED_DEFAULTS, ...p };
  }
  return payload;
}

function eventId(seq: number): string {
  const tail = String(seq).padStart(4, "0").slice(-4);
  return `e_01JD000000000000000000${tail}`;
}

export function sealC1Event(ev: Record<string, unknown>): Record<string, unknown> {
  const type = typeof ev["type"] === "string" ? ev["type"] : "";
  const payload = ev["payload"];
  const payloadTask =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)["task_id"]
      : undefined;
  const seq = typeof ev["goal_seq"] === "number" && ev["goal_seq"] >= 1 ? ev["goal_seq"] : 1;
  const taskId = "task_id" in ev ? ev["task_id"] : typeof payloadTask === "string" ? payloadTask : null;
  const goalId = typeof ev["goal_id"] === "string" ? ev["goal_id"] : "";
  const sealedPayload = completeKillPayload(type, payload, taskId);
  const givenPrev = ev["prev_hash"];
  const prev =
    seq === 1
      ? genesisHash(goalId)
      : typeof givenPrev === "string" && /^[0-9a-f]{64}$/.test(givenPrev) && givenPrev !== HEX64
        ? givenPrev
        : genesisHash(goalId);
  const sealed: Record<string, unknown> = {
    tenant_id: ev["tenant_id"] ?? "tenant",
    goal_id: ev["goal_id"],
    goal_seq: seq,
    id: ev["id"] ?? eventId(seq),
    ts: typeof ev["ts"] === "string" && TS_RE.test(ev["ts"]) ? ev["ts"] : "2026-11-29T12:00:00.000Z",
    task_id: taskId,
    causation_id: "causation_id" in ev ? ev["causation_id"] : type === "goal.received" ? null : CAUSATION,
    type,
    v: ev["v"] ?? 1,
    actor: ev["actor"] ?? ACTOR_FOR[type] ?? "host",
    payload: sealedPayload,
    payload_sha256: payloadSha256(sealedPayload),
    idem_key: ev["idem_key"] ?? `k:${type}:${seq}`,
    prev_hash: prev,
  };
  sealed["hash"] = eventHash(sealed);
  return sealed;
}

/** Chain `prev_hash` and `hash` across one Goal stream in array order. */
export function sealKillStream(events: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const prevByGoal = new Map<string, string>();
  return events.map((ev) => {
    const goalId = typeof ev["goal_id"] === "string" ? ev["goal_id"] : "";
    const seq = typeof ev["goal_seq"] === "number" && ev["goal_seq"] >= 1 ? ev["goal_seq"] : 1;
    const prev = seq === 1 || !prevByGoal.has(goalId) ? genesisHash(goalId) : prevByGoal.get(goalId)!;
    const sealed = sealC1Event({ ...ev, goal_seq: seq, prev_hash: prev });
    prevByGoal.set(goalId, String(sealed["hash"]));
    return sealed;
  });
}

export function stoppedKillEvent(goalId: string, goalSeq = 1): Record<string, unknown> {
  return sealC1Event({
    goal_id: goalId,
    goal_seq: goalSeq,
    type: "goal.stopped",
    task_id: null,
    payload: { reason: "kill_switch", summary: "killed", side_effects: [] },
  });
}
