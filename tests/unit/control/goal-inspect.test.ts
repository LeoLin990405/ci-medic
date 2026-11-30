import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { ApiClientFactory, runCli } from "../../../src/control/index.js";
import type { HttpFetchLike } from "../../../src/control/adapters/cli/api-client-factory.js";
import { createHttpServer } from "../../../src/control/adapters/http/server.js";
import type { ControlTraceService, ReadinessChecks } from "../../../src/control/ports/http-deps.js";
import { decodeGoalDiagnosticsRow, SQL_GOAL_DIAGNOSTICS } from "../../../src/infra/store/postgres/diagnostics.js";
import { REPO_ROOT } from "../../helpers/repo.js";

const OPENAPI = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const GOAL = "g_01JD00000000000000000000G1";
const VIEWER = "viewer-token-0123456789abcdef0123456789";
const OPERATOR = "operator-token-0123456789abcdef01234567";
const ADMIN = "admin-token-0123456789abcdef01234567890";

function diagnosticsRow(goalId = GOAL): Record<string, unknown> {
  return {
    goal_id: goalId,
    state: "working",
    lease: { epoch: 3, expires_at: "2026-11-30T12:00:00.000Z", expired: true, holder: "must-drop" },
    outbox_items: [{ id: "outbox-1", kind: "start_worker", state: "pending", attempts: 2, payload: { secret: "drop" } }],
    outbox_truncated: false,
    timer_items: [{ purpose: "turn_timeout", generation: 2, due_at: "2026-11-30T12:01:00.000Z", ref: "drop" }],
    timer_truncated: false,
  };
}

function logger() {
  const make = () => ({ debug() {}, info() {}, warn() {}, error() {}, child: () => make() });
  return make();
}

function telemetry() {
  return {
    startSpan: () => ({ setAttr() {}, recordError() {}, end() {} }),
    counter: () => ({ inc() {} }),
    histogram: () => ({ observe() {} }),
  };
}

const readiness: ReadinessChecks = {
  db: async () => true,
  migrations: async () => true,
  events_append_only: async () => true,
  agent_runtime: async () => true,
  flags_preconditions: async () => true,
  sandbox: async () => true,
  sandbox_topology: async () => true,
  scheduler: async () => true,
};

const traceService: ControlTraceService = { getTrace: async () => null };

function io() {
  let out = "";
  let err = "";
  return { port: { stdout: (value: string) => { out += value; }, stderr: (value: string) => { err += value; }, isTTY: false }, out: () => out, err: () => err };
}

describe("C8 goal inspect diagnostics", () => {
  it("declares an operator-only route and rejects extra response fields in the HTTP client", async () => {
    const doc = parseYaml(OPENAPI) as { paths?: Record<string, Record<string, Record<string, unknown>>> };
    expect(doc.paths?.["/v1/goals/{id}/diagnostics"]?.["get"]?.["x-min-role"]).toBe("operator");
    const body = { goal_id: GOAL, state: "working", lease: null, outbox: { items: [], truncated: false }, timers: { items: [], truncated: false } };
    let requestedUrl = "";
    let authorization = "";
    const fetchImpl: HttpFetchLike = async (url, init) => {
      requestedUrl = url;
      authorization = init?.headers?.authorization ?? "";
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) };
    };
    const client = ApiClientFactory.create("http", { baseUrl: "http://127.0.0.1:8787", fetchImpl }).port;
    await expect(client.getGoalDiagnostics(GOAL, "operator")).resolves.toEqual(body);
    expect(requestedUrl).toContain(`/v1/goals/${GOAL}/diagnostics`);
    expect(authorization).toBe("Bearer operator");
    const invalidClient = ApiClientFactory.create("http", { baseUrl: "http://127.0.0.1:8787", fetchImpl: async () => ({
      ok: true, status: 200, headers: { get: () => null },
      text: async () => JSON.stringify({ ...body, private_holder: "must-reject" }),
    }) }).port;
    await expect(invalidClient.getGoalDiagnostics(GOAL, "operator")).rejects.toMatchObject({ code: "invalid_goal_diagnostics_response" });
  });

  it("decodes only allowlisted fields and preserves empty collections", () => {
    const decoded = decodeGoalDiagnosticsRow(diagnosticsRow(), GOAL);
    expect(decoded).toEqual({
      goal_id: GOAL,
      state: "working",
      lease: { epoch: 3, expires_at: "2026-11-30T12:00:00.000Z", expired: true },
      outbox: { items: [{ id: "outbox-1", kind: "start_worker", state: "pending", attempts: 2 }], truncated: false },
      timers: { items: [{ purpose: "turn_timeout", generation: 2, due_at: "2026-11-30T12:01:00.000Z" }], truncated: false },
    });
    const empty = decodeGoalDiagnosticsRow({
      goal_id: GOAL, state: "finished", lease: null, outbox_items: [], outbox_truncated: false,
      timer_items: [], timer_truncated: false,
    }, GOAL);
    expect(empty).toMatchObject({ lease: null, outbox: { items: [], truncated: false }, timers: { items: [], truncated: false } });
  });

  it("uses one tenant-scoped read-only snapshot with deterministic bounded samples", () => {
    expect(SQL_GOAL_DIAGNOSTICS).toMatch(/WHERE id = \$1 AND tenant_id = \$2/);
    expect(SQL_GOAL_DIAGNOSTICS).toMatch(/LIMIT 51/g);
    expect(SQL_GOAL_DIAGNOSTICS).toMatch(/statement_timestamp\(\)/);
    expect(SQL_GOAL_DIAGNOSTICS).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|FOR UPDATE|FOR SHARE)\b/i);
  });

  it("requires operator role and rejects malformed IDs before store reads", async () => {
    let reads = 0;
    const srv = createHttpServer({
      openApiYaml: OPENAPI,
      tokens: { viewer: VIEWER, operator: OPERATOR, admin: ADMIN },
      allowNonLoopback: false,
      logger: logger(),
      telemetry: telemetry(),
      goalService: {
        submitGoal: async () => ({ created: false, goal: {} }),
        getGoal: async () => null,
        getGoalDiagnostics: async () => { reads += 1; return decodeGoalDiagnosticsRow(diagnosticsRow(), GOAL); },
        getGoalEvents: async () => null,
        killGoal: async () => ({ kill_id: "kill-00000000000000000000000000000000" }),
        killAll: async () => ({ kill_id: "kill-00000000000000000000000000000000", goal_ids: [] }),
      },
      traceService,
      readiness,
      auditSink: { recordOperatorAction: async () => undefined },
    });
    try {
      const denied = await srv.inject({ method: "GET", url: `/v1/goals/${GOAL}/diagnostics`, headers: { authorization: `Bearer ${VIEWER}` } });
      expect(denied.status).toBe(403);
      const malformed = await srv.inject({ method: "GET", url: "/v1/goals/not-a-goal/diagnostics", headers: { authorization: `Bearer ${OPERATOR}` } });
      expect(malformed.status).toBe(400);
      const allowed = await srv.inject({ method: "GET", url: `/v1/goals/${GOAL}/diagnostics`, headers: { authorization: `Bearer ${OPERATOR}` } });
      expect(allowed.status).toBe(200);
      expect(allowed.json()).toEqual(decodeGoalDiagnosticsRow(diagnosticsRow(), GOAL));
      expect(reads).toBe(1);
    } finally {
      await srv.close();
    }
  });

  it("CLI uses operator token, rejects malformed IDs without a request, and prints empty labels", async () => {
    const empty = { goal_id: GOAL, state: "finished", lease: null, outbox: { items: [], truncated: false }, timers: { items: [], truncated: false } };
    let calls = 0;
    const api = ApiClientFactory.create("fake", { handler: { getGoalDiagnostics: async (id, token) => {
      calls += 1;
      expect(id).toBe(GOAL);
      expect(token).toBe("operator");
      return empty;
    } } }).port;
    const env = { CIMEDIC_TOKEN_OPERATOR: "operator", CIMEDIC_DATA_DIR: "/tmp" };
    const malformedIo = io();
    expect(await runCli(["goal", "inspect", "../bad"], { env, cwd: "/tmp", io: malformedIo.port, apiClient: api })).toBe(2);
    expect(calls).toBe(0);
    const output = io();
    expect(await runCli(["goal", "inspect", GOAL], { env, cwd: "/tmp", io: output.port, apiClient: api })).toBe(0);
    expect(output.out()).toContain("lease: none\noutbox: none\ntimers: none");
    expect(output.out()).not.toContain("must-drop");
    expect(calls).toBe(1);
  });
});
