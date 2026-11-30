// D9a adversarial self-review regression tests (Canon TDD).
// Covers Critical/Important findings discovered during D9a cross-check against real C1 schemas.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { createHttpServer, formatMonitorLine } from "../../../src/control/index.js";
import { buildLimitsSnapshot } from "../../../src/orchestration/application/goal-validation.js";

describe("D9a adversarial review fixes", () => {
  it("CRITICAL-1: formatMonitorLine formats real C1 agent.decision, policy.allowed, policy.rejected, and worker.started payloads", () => {
    const gId = "g_01JD00000000000000000000G1";

    // Real C1 agent.decision.v1.schema.json shape
    const decLine = formatMonitorLine(
      {
        goal_id: gId,
        type: "agent.decision",
        payload: {
          turn_id: "turn_01JD0000000000000000000001",
          decision: { tool: "classify", args: { size: "small", reason: "single file bug" } },
          usage: { input_tokens: 100, output_tokens: 20 },
        },
      },
      { color: false },
    );
    expect(decLine).toContain("agent.decision classify=small");

    // Real C1 policy.allowed.v1.schema.json shape (uses `tool`, not `action`)
    const allowLine = formatMonitorLine(
      {
        goal_id: gId,
        type: "policy.allowed",
        payload: {
          decision_event_id: "e_01JD0000000000000000000002",
          turn_id: "turn_01JD0000000000000000000001",
          tool: "dispatch",
          flags: [],
        },
      },
      { color: false },
    );
    expect(allowLine).toContain("policy.allowed dispatch");

    // Real C1 policy.rejected shape
    const rejectLine = formatMonitorLine(
      {
        goal_id: gId,
        type: "policy.rejected",
        payload: { rule: "scope", reason: "outside allowed scope" },
      },
      { color: false },
    );
    expect(rejectLine).toContain("policy.rejected scope");

    // Real C1 worker.started.v1.schema.json object handle
    const startLine = formatMonitorLine(
      {
        goal_id: gId,
        type: "worker.started",
        payload: {
          task_id: "t_01JD00000000000000000000T1",
          handle: { host_id: "host-1", pgid: 4242 },
        },
      },
      { color: false },
    );
    expect(startLine).toContain("worker.started pgid:4242");
  });

  it("IMPORTANT-3: buildLimitsSnapshot fails closed on disallowed limits_override keys or values above C3 defaults", () => {
    const r52Opts = { limitsDefaults: { guard_output_bytes_max: 4_194_304 } };
    const manifestUnknownKey = JSON.stringify({
      scenarios: [{ id: "s1", limits_override: { max_replan: 1 } }],
    });
    expect(() => buildLimitsSnapshot(manifestUnknownKey, "s1", "test", r52Opts)).toThrow();

    const manifestOverCap = JSON.stringify({
      scenarios: [{ id: "s1", limits_override: { guard_silent_s: 999 } }],
    });
    expect(() => buildLimitsSnapshot(manifestOverCap, "s1", "test", r52Opts)).toThrow();
  });

  it("IMPORTANT-4: POST /v1/kill accepts empty application/json body while POST /v1/goals still returns 400", async () => {
    const ta = "admin-token-0123456789abcdef01234567890";
    const srv = createHttpServer({
      openApiYaml: readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8"),
      tokens: {
        viewer: "viewer-token-0123456789abcdef0123456789",
        operator: "operator-token-0123456789abcdef01234567",
        admin: ta,
      },
      allowNonLoopback: false,
      logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } },
      telemetry: {
        startSpan: () => ({ setAttr() {}, recordError() {}, end() {} }),
        counter: () => ({ inc() {} }),
        histogram: () => ({ observe() {} }),
      },
      goalService: {
        submitGoal: async () => {
          const e = new Error("bad_input") as Error & { code: string; path: string };
          e.code = "bad_input";
          e.path = "/";
          throw e;
        },
        getGoal: async () => null,
        getGoalEvents: async () => null,
        killGoal: async () => ({ kill_id: "kill-00000000000000000000000000000000" }),
        killAll: async () => ({ kill_id: "kill-00000000000000000000000000000000", goal_ids: [] }),
      },
      traceService: { getTrace: async () => null },
      readiness: {
        db: async () => true,
        migrations: async () => true,
        events_append_only: async () => true,
        agent_runtime: async () => true,
        flags_preconditions: async () => true,
        sandbox: async () => true,
        sandbox_topology: async () => true,
        scheduler: async () => true,
      },
      auditSink: { recordOperatorAction: async () => undefined },
    });
    try {
      const killRes = await srv.inject({
        method: "POST",
        url: "/v1/kill",
        headers: {
          authorization: `Bearer ${ta}`,
          "idempotency-key": "kill-empty-json-01",
          "content-type": "application/json",
        },
        body: "",
      });
      expect(killRes.status).toBe(202);

      const submitRes = await srv.inject({
        method: "POST",
        url: "/v1/goals",
        headers: {
          authorization: `Bearer ${ta}`,
          "idempotency-key": "submit-empty-json-01",
          "content-type": "application/json",
        },
        body: "",
      });
      expect(submitRes.status).toBe(400);
    } finally {
      await srv.close();
    }
  });
});
