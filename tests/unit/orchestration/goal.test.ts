// D1 (C3-GOAL-01..02, C3-SM-02): Goal.create, Goal.rehydrate, projection, allowedTools.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Goal, allowedTools, projection, step } from "../../../src/orchestration/index.js";
import { DEFAULT_BUDGET } from "../../../src/orchestration/domain/budget.js";
import { createInitialState } from "../../../src/orchestration/domain/initial-state.js";
import type { Deps, EventDraft, EventEnvelope } from "../../../src/orchestration/domain/types.js";
import {
  InvalidValue,
  eventHash,
  genesisHash,
  payloadSha256,
  validateEvent,
} from "../../../src/shared-kernel/index.js";
import { COMMIT_A, ID, SHA_A, SHA_B, TS, aLimitsSnapshot, flagsSnapshot } from "../../helpers/builders.js";

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const DEPS: Deps = { hash: sha256 };

function makeValidCmd(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    actor: "operator:operator",
    source: "api",
    external_ref: "req-0001",
    trigger: "local-ci",
    objective: "Fix the failing unit test in cart total",
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: COMMIT_A,
      allowed_scope: ["src/**"],
      manifest_sha256: SHA_A,
    },
    acceptance: { command_id: "test", argv_sha256: SHA_B },
    budget_request: { max_tokens: 1000 },
    defaults: {
      budget: { ...DEFAULT_BUDGET },
      limits: aLimitsSnapshot(),
    },
    worker_kind: "mock",
    sandbox_kind: "worktree",
    flags_snapshot: flagsSnapshot({ "workflow.large": true }),
    evidence: [],
    request_hash: SHA_A,
    ...overrides,
  };
}

function hydrateDraftToEnvelope(draft: EventDraft, goalSeq = 1): EventEnvelope {
  const goalId = ID.goal;
  const eventId = ID.eventGoalReceived;
  const tenantId = "default";
  const pSha = payloadSha256(draft.payload);
  const prev = genesisHash(tenantId, goalId);
  const hash = eventHash(prev, {
    tenant_id: tenantId,
    goal_id: goalId,
    goal_seq: goalSeq,
    id: eventId,
    ts: TS,
    task_id: draft.task_id,
    causation_id: draft.causation_id,
    type: draft.type,
    v: draft.v,
    actor: draft.actor,
    payload_sha256: pSha,
    idem_key: draft.idem_key,
  });
  return {
    tenant_id: tenantId,
    goal_id: goalId,
    goal_seq: goalSeq,
    id: eventId,
    ts: TS,
    task_id: draft.task_id,
    causation_id: draft.causation_id,
    type: draft.type,
    v: draft.v,
    actor: draft.actor,
    payload: draft.payload,
    payload_sha256: pSha,
    idem_key: draft.idem_key,
    prev_hash: prev,
    hash,
  };
}

describe("D1: Goal.create (C3-GOAL-01)", () => {
  it("produces a valid goal.received draft passing C1 validateEvent and rehydrating to classify (C3-GOAL-01a)", () => {
    const res = Goal.create(makeValidCmd(), DEPS);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.draft.type).toBe("goal.received");
    expect(res.draft.v).toBe(1);
    expect(res.draft.actor).toBe("operator:operator");
    expect(res.draft.causation_id).toBeNull();
    expect(res.draft.task_id).toBeNull();
    expect(res.draft.idem_key).toBe("root:goal.received");

    expect(res.draft.payload["budget"]).toEqual({
      max_tokens: 1000,
      max_agent_turns: 16,
      max_worker_runs: 6,
      max_wall_clock_s: 1800,
    });
    const limits = res.draft.payload["limits_snapshot"] as Record<string, unknown>;
    expect(Object.keys(limits)).toHaveLength(18);
    expect(limits["guard_output_bytes_max"]).toBe(aLimitsSnapshot().guard_output_bytes_max);
    expect(res.draft.payload["mock_output"]).toBeNull();

    const env = hydrateDraftToEnvelope(res.draft);
    const validation = validateEvent(env);
    expect(validation.ok, JSON.stringify(validation)).toBe(true);

    const state = Goal.rehydrate([env], DEPS);
    expect(state.phase).toBe("classify");
    expect(allowedTools(state)).toEqual(["classify", "stop"]);

    const proj = projection(state);
    expect(proj.state).toBe("classify");
    expect(proj.size).toBeNull();
    expect(proj.outcome).toBeNull();
    expect(proj.stop_reason).toBeNull();
    expect(proj.awaiting).toEqual({ phase: "classify", attempt: 1, awaiting_seq: 1 });
    expect(proj.needs_turn).toBe(true);
    expect(proj.guard_narrowed).toBe(false);
    expect(proj.tasks).toEqual([]);
  });

  it("rejects every non-HOLD invalid command with exact path and code (C3-GOAL-01b)", () => {
    const cases: Array<[string, Record<string, unknown>, string, string]> = [
      [
        "budget-above",
        makeValidCmd({ budget_request: { max_worker_runs: 100 } }),
        "/budget_request/max_worker_runs",
        "budget_above_default",
      ],
      [
        "scope-empty",
        makeValidCmd({
          target: {
            ...(makeValidCmd()["target"] as Record<string, unknown>),
            allowed_scope: [],
          },
        }),
        "/target/allowed_scope",
        "scope_empty",
      ],
      [
        "scope-parent",
        makeValidCmd({
          target: {
            ...(makeValidCmd()["target"] as Record<string, unknown>),
            allowed_scope: ["../x/**"],
          },
        }),
        "/target/allowed_scope/0",
        "parent_segment",
      ],
      [
        "scope-git",
        makeValidCmd({
          target: {
            ...(makeValidCmd()["target"] as Record<string, unknown>),
            allowed_scope: ["src/vendor/.git/**"],
          },
        }),
        "/target/allowed_scope/0",
        "protected_path",
      ],
      [
        "limit-missing",
        makeValidCmd({
          defaults: {
            budget: { ...DEFAULT_BUDGET },
            limits: (() => {
              const l = { ...aLimitsSnapshot() } as Record<string, unknown>;
              delete l["turn_token_reserve"];
              return l;
            })(),
          },
        }),
        "/limits_snapshot/turn_token_reserve",
        "missing_limit",
      ],
      [
        "plan-steps",
        makeValidCmd({
          defaults: {
            budget: { ...DEFAULT_BUDGET },
            limits: { ...aLimitsSnapshot(), max_plan_steps: 4 },
          },
        }),
        "/limits_snapshot/max_plan_steps",
        "plan_steps_above_v1_limit",
      ],
      [
        "flag-missing",
        makeValidCmd({
          flags_snapshot: (() => {
            const f = { ...flagsSnapshot() } as Record<string, unknown>;
            delete f["workflow.large"];
            return f;
          })(),
        }),
        "/flags_snapshot",
        "missing_flag",
      ],
      [
        "actor-bad",
        makeValidCmd({ actor: "super-agent" }),
        "/actor",
        "actor_not_allowed",
      ],
      [
        "output-limit-missing",
        makeValidCmd({
          defaults: {
            budget: { ...DEFAULT_BUDGET },
            limits: (() => {
              const l = { ...aLimitsSnapshot() } as Record<string, unknown>;
              delete l["guard_output_bytes_max"];
              return l;
            })(),
          },
        }),
        "/limits_snapshot/guard_output_bytes_max",
        "missing_limit",
      ],
      [
        "output-limit-small",
        makeValidCmd({
          defaults: {
            budget: { ...DEFAULT_BUDGET },
            limits: { ...aLimitsSnapshot(), guard_output_bytes_max: 512 },
          },
        }),
        "/limits_snapshot/guard_output_bytes_max",
        "limit_out_of_range",
      ],
    ];

    for (const [label, cmd, expectedPath, expectedCode] of cases) {
      const res = Goal.create(cmd, DEPS);
      expect(res.ok, label).toBe(false);
      if (!res.ok) {
        expect("draft" in res, label).toBe(false);
        expect(
          res.errors.some((e) => e.path === expectedPath && e.code === expectedCode),
          `${label}: got ${JSON.stringify(res.errors)}`,
        ).toBe(true);
      }
    }
  });

  it("rejects C1 schema-invalid enums, nested acceptance/target fields, and bad evidence pointers (R1 A1-C6 / A2-C-06)", () => {
    const schemaInvalidCases: Array<[string, Record<string, unknown>, string]> = [
      ["invalid-source", makeValidCmd({ source: "invalid-source" }), "/source"],
      ["invalid-trigger", makeValidCmd({ trigger: "cron" }), "/trigger"],
      ["invalid-worker-kind", makeValidCmd({ worker_kind: "unknown-worker" }), "/worker_kind"],
      ["invalid-sandbox-kind", makeValidCmd({ sandbox_kind: "vm" }), "/sandbox_kind"],
      [
        "invalid-acceptance-command-id",
        makeValidCmd({ acceptance: { command_id: "invalid command id", argv_sha256: null } }),
        "/acceptance/command_id",
      ],
      [
        "invalid-target-base-commit",
        makeValidCmd({
          target: {
            ...(makeValidCmd()["target"] as Record<string, unknown>),
            base_commit: "not-a-40-hex-commit",
          },
        }),
        "/target/base_commit",
      ],
      [
        "invalid-target-kind",
        makeValidCmd({
          target: {
            ...(makeValidCmd()["target"] as Record<string, unknown>),
            kind: "remote-repo",
          },
        }),
        "/target/kind",
      ],
      [
        "invalid-evidence-pointer",
        makeValidCmd({ evidence: ["not-an-evidence-pointer"] }),
        "/evidence/0",
      ],
      ["invalid-request-hash", makeValidCmd({ request_hash: "short" }), "/request_hash"],
    ];

    for (const [label, cmd, expectedPath] of schemaInvalidCases) {
      const res = Goal.create(cmd, DEPS);
      expect(res.ok, label).toBe(false);
      if (!res.ok) {
        expect("draft" in res, label).toBe(false);
        expect(
          res.errors.some((e) => e.path === expectedPath),
          `${label}: got ${JSON.stringify(res.errors)}`,
        ).toBe(true);
      }
    }
  });
});

describe("D1: Goal.rehydrate and projection (C3-GOAL-02)", () => {
  it("returns state only without effects or drafts fields and matches projection shape", () => {
    const created = Goal.create(makeValidCmd(), DEPS);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const env = hydrateDraftToEnvelope(created.draft);
    const state = Goal.rehydrate([env], DEPS);
    expect("effects" in state).toBe(false);
    expect("drafts" in state).toBe(false);

    // Rehydrating external + worktree (with argv_sha256: null per R-C7r4-04) stops immediately with sandbox_unavailable (#2)
    const extCreated = Goal.create(
      makeValidCmd({
        target: {
          ...(makeValidCmd()["target"] as Record<string, unknown>),
          origin: "external",
        },
        acceptance: { command_id: "test", argv_sha256: null },
        sandbox_kind: "worktree",
      }),
      DEPS,
    );
    expect(extCreated.ok).toBe(true);
    if (!extCreated.ok) return;
    const extEnv = hydrateDraftToEnvelope(extCreated.draft);
    expect(validateEvent(extEnv).ok).toBe(true);
    const extState = Goal.rehydrate([extEnv], DEPS);
    const extProj = projection(extState);
    expect(extProj.state).toBe("stopped");
    expect(extProj.stop_reason).toBe("sandbox_unavailable");
    expect(extProj.awaiting).toBeNull();
    expect(extProj.needs_turn).toBe(false);
  });

  it("enforces origin vs acceptance.argv_sha256 linkage and passes mock_output end-to-end (R2 C3/C4, C-03/C-04)", () => {
    // 1. external with non-null argv_sha256 must be rejected
    const extWithHash = Goal.create(
      makeValidCmd({
        target: {
          ...(makeValidCmd()["target"] as Record<string, unknown>),
          origin: "external",
        },
        acceptance: { command_id: "test", argv_sha256: SHA_B },
        sandbox_kind: "container",
      }),
      DEPS,
    );
    expect(extWithHash.ok).toBe(false);
    if (!extWithHash.ok) {
      expect(extWithHash.errors.some((e) => e.path === "/acceptance/argv_sha256")).toBe(true);
    }

    // 2. fixture with null argv_sha256 must be rejected
    const fixWithNull = Goal.create(
      makeValidCmd({
        acceptance: { command_id: "test", argv_sha256: null },
      }),
      DEPS,
    );
    expect(fixWithNull.ok).toBe(false);
    if (!fixWithNull.ok) {
      expect(fixWithNull.errors.some((e) => e.path === "/acceptance/argv_sha256")).toBe(true);
    }

    // 3. mock_output flows through Goal.create -> C1 validateEvent -> Goal.rehydrate -> start_worker enqueue
    const mockPtr = `artifact:${"b".repeat(64)}`;
    const created = Goal.create(makeValidCmd({ mock_output: mockPtr }), DEPS);
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    expect(created.draft.payload["mock_output"]).toBe(mockPtr);
    const env1 = hydrateDraftToEnvelope(created.draft);
    const val = validateEvent(env1);
    expect(val.ok, JSON.stringify(val)).toBe(true);

    let st = Goal.rehydrate([env1], DEPS);
    expect(st.mock_output).toBe(mockPtr);

    const mkEv = (seq: number, type: string, actor: string, payload: Record<string, unknown>): EventEnvelope => ({
      tenant_id: "default",
      goal_id: ID.goal,
      goal_seq: seq,
      id: `e_01JD000000000000000000000${seq}`,
      ts: TS,
      task_id: null,
      causation_id: ID.eventGoalReceived,
      type,
      v: 1,
      actor,
      idem_key: `${type}:${seq}`,
      payload,
    });
    st = step(st, mkEv(2, "agent.turn.started", "host", {
      turn_id: "turn_01JD0000000000000000000001", phase: "classify", attempt: 1, awaiting_seq: 1, prompt_version: "v1", reserved_tokens: 100,
    }), DEPS).state;
    const dec1 = mkEv(3, "agent.decision", "super-agent", {
      turn_id: "turn_01JD0000000000000000000001", decision: { tool: "classify", args: { size: "small", reason: "bug" } }, usage: { input_tokens: 10, output_tokens: 5 },
    });
    st = step(st, dec1, DEPS).state;
    st = step(st, mkEv(4, "policy.allowed", "policy", {
      decision_event_id: dec1.id, turn_id: "turn_01JD0000000000000000000001", tool: "classify", flags: [],
    }), DEPS).state;
    st = step(st, mkEv(5, "agent.turn.started", "host", {
      turn_id: "turn_01JD0000000000000000000002", phase: "dispatch", attempt: 1, awaiting_seq: 4, prompt_version: "v1", reserved_tokens: 100,
    }), DEPS).state;
    const dec2 = mkEv(6, "agent.decision", "super-agent", {
      turn_id: "turn_01JD0000000000000000000002", decision: { tool: "dispatch", args: { objective: "fix", scope_globs: ["src/**"] } }, usage: { input_tokens: 10, output_tokens: 5 },
    });
    st = step(st, dec2, DEPS).state;
    const out = step(st, mkEv(7, "policy.allowed", "policy", {
      decision_event_id: dec2.id, turn_id: "turn_01JD0000000000000000000002", tool: "dispatch", flags: [],
    }), DEPS);
    const startEff = out.effects.find((e) => e.type === "enqueue" && e.kind === "start_worker");
    expect(startEff && startEff.type === "enqueue" ? startEff.payload["mock_output"] : null).toBe(mockPtr);
  });

  it("requires deps.hash in Goal.rehydrate and step instead of silently falling back to a zero hash (R1 A1-C2 / A2-C-05)", () => {
    const created = Goal.create(makeValidCmd(), DEPS);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const env = hydrateDraftToEnvelope(created.draft);

    let caughtRehydrate: unknown;
    try {
      // Simulate runtime caller omitting deps
      (Goal.rehydrate as (events: readonly EventEnvelope[], deps?: Deps) => unknown)([env]);
    } catch (err) {
      caughtRehydrate = err;
    }
    expect(caughtRehydrate).toBeInstanceOf(InvalidValue);
    expect((caughtRehydrate as InvalidValue).reason).toBe("missing_hash");

    let caughtStep: unknown;
    try {
      (step as (state: ReturnType<typeof createInitialState>, ev: EventEnvelope, deps?: Deps) => unknown)(
        createInitialState(),
        env,
      );
    } catch (err) {
      caughtStep = err;
    }
    expect(caughtStep).toBeInstanceOf(InvalidValue);
    expect((caughtStep as InvalidValue).reason).toBe("missing_hash");
  });
});
