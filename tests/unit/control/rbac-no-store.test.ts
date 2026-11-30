// INV-CTL-2 (C7-API-02, C7-API-03, C7-AUD-02):
// Before Host check, authentication, and RBAC pass, zero reads/writes/transactions touch business data;
// the ONLY store call allowed after denial is a single audit insert on 403 role denial (never on 401 or Host 403).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { aGoalView, aTraceView } from "../../helpers/builders.js";
import { createHttpServer } from "../../../src/control/adapters/http/server.js";
import type { ControlGoalService, ControlTraceService, ReadinessChecks } from "../../../src/control/ports/http-deps.js";

const OPENAPI_TEXT = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const TV = "viewer-token-0123456789abcdef0123456789";
const TO = "operator-token-0123456789abcdef01234567";
const TA = "admin-token-0123456789abcdef01234567890";
const VALID_GOAL_ID = "g_01JD00000000000000000000G1";

function okReadiness(): ReadinessChecks {
  return {
    db: async () => true,
    migrations: async () => true,
    events_append_only: async () => true,
    agent_runtime: async () => true,
    flags_preconditions: async () => true,
    sandbox: async () => true,
    sandbox_topology: async () => true,
    scheduler: async () => true,
  };
}

it("INV-CTL-2: denied 401/403/host-rejected requests perform zero business store calls and audit only 403 role denials", async () => {
  let businessReads = 0;
  let businessWrites = 0;
  const auditRows: Array<{ role: string; action: string; target: string; request_id: string }> = [];
  const logs: Array<{ msg: string; detail: unknown }> = [];

  const goal = aGoalView("working") as Record<string, unknown>;
  goal["id"] = VALID_GOAL_ID;
  const trace = aTraceView() as Record<string, unknown>;
  trace["goal_id"] = VALID_GOAL_ID;

  const goalService: ControlGoalService = {
    submitGoal: async () => {
      businessWrites += 1;
      return { created: true, goal };
    },
    getGoal: async () => {
      businessReads += 1;
      return goal;
    },
    getGoalEvents: async () => {
      businessReads += 1;
      return { events: [], next_after: null };
    },
    killGoal: async () => {
      businessWrites += 1;
      return { kill_id: "kill-0123456789abcdef0123456789abcdef" };
    },
    killAll: async () => {
      businessWrites += 1;
      return { kill_id: "kill-0123456789abcdef0123456789abcdef", goal_ids: [] };
    },
  };
  const traceService: ControlTraceService = {
    getTrace: async () => {
      businessReads += 1;
      return trace;
    },
  };

  const logger = {
    debug: () => undefined,
    info: (o: unknown, m?: string) => void logs.push({ msg: m ?? "", detail: o }),
    warn: (o: unknown, m?: string) => void logs.push({ msg: m ?? "", detail: o }),
    error: (o: unknown, m?: string) => void logs.push({ msg: m ?? "", detail: o }),
    child() {
      return this;
    },
  };
  const telemetry = {
    startSpan: () => ({ setAttr() {}, recordError() {}, end() {} }),
    counter: () => ({ inc() {} }),
    histogram: () => ({ observe() {} }),
  };

  const srv = createHttpServer({
    openApiYaml: OPENAPI_TEXT,
    tokens: { viewer: TV, operator: TO, admin: TA },
    allowNonLoopback: false,
    logger,
    telemetry,
    goalService,
    traceService,
    readiness: okReadiness(),
    auditSink: {
      recordOperatorAction: async (entry) => {
        auditRows.push(entry);
      },
    },
  });
  try {
    // 1. All 401 requests across every authenticated operation -> 0 business calls, 0 audit rows
    const authOps: Array<{ method: string; path: string; body?: string; idemKey?: string }> = [
      { method: "POST", path: "/v1/goals", body: "{}", idemKey: "idem-000001" },
      { method: "GET", path: `/v1/goals/${VALID_GOAL_ID}` },
      { method: "GET", path: `/v1/goals/${VALID_GOAL_ID}/events` },
      { method: "GET", path: `/v1/goals/${VALID_GOAL_ID}/stream` },
      { method: "POST", path: `/v1/goals/${VALID_GOAL_ID}/kill`, idemKey: "idem-000002" },
      { method: "POST", path: "/v1/kill", idemKey: "idem-000003" },
      { method: "GET", path: `/v1/goals/${VALID_GOAL_ID}/trace` },
    ];
    for (const op of authOps) {
      const headers: Record<string, string> = {};
      if (op.body !== undefined) headers["content-type"] = "application/json";
      if (op.idemKey) headers["idempotency-key"] = op.idemKey;
      const res = await srv.inject({
        method: op.method,
        url: op.path,
        headers,
        ...(op.body !== undefined ? { body: op.body } : {}),
      });
      expect(res.status, `anon ${op.method} ${op.path}`).toBe(401);
    }
    expect(businessReads).toBe(0);
    expect(businessWrites).toBe(0);
    expect(auditRows.length).toBe(0);

    // 2. Host-rejected 403 -> 0 business calls, 0 audit rows
    const hostRejected = await srv.inject({
      method: "GET",
      url: `/v1/goals/${VALID_GOAL_ID}`,
      headers: { host: "evil.example:8787", authorization: `Bearer ${TA}` },
    });
    expect(hostRejected.status).toBe(403);
    expect(businessReads).toBe(0);
    expect(businessWrites).toBe(0);
    expect(auditRows.length).toBe(0);

    // 3. Role-denied 403 -> 0 business calls, EXACTLY 1 audit row per denial
    const roleDenials: Array<{ token: string; role: string; method: string; path: string; body?: string; idemKey?: string; expectedAction: string }> = [
      { token: TV, role: "viewer", method: "POST", path: "/v1/goals", body: "{}", idemKey: "idem-000010", expectedAction: "goal_submit_denied" },
      { token: TV, role: "viewer", method: "POST", path: `/v1/goals/${VALID_GOAL_ID}/kill`, idemKey: "idem-000011", expectedAction: "goal_kill_denied" },
      { token: TV, role: "viewer", method: "POST", path: "/v1/kill", idemKey: "idem-000012", expectedAction: "kill_global_denied" },
      { token: TO, role: "operator", method: "POST", path: "/v1/kill", idemKey: "idem-000013", expectedAction: "kill_global_denied" },
    ];
    for (const d of roleDenials) {
      const before = auditRows.length;
      const headers: Record<string, string> = { authorization: `Bearer ${d.token}` };
      if (d.body !== undefined) headers["content-type"] = "application/json";
      if (d.idemKey) headers["idempotency-key"] = d.idemKey;
      const res = await srv.inject({
        method: d.method,
        url: d.path,
        headers,
        ...(d.body !== undefined ? { body: d.body } : {}),
      });
      expect(res.status, `${d.role} ${d.method} ${d.path}`).toBe(403);
      expect(auditRows.length).toBe(before + 1);
      expect(auditRows[before]?.role).toBe(d.role);
      expect(auditRows[before]?.action).toBe(d.expectedAction);
      expect(auditRows[before]?.request_id).toBe(res.headers["x-request-id"]);
    }
    expect(businessReads).toBe(0);
    expect(businessWrites).toBe(0);
  } finally {
    await srv.close();
  }
});

it("C7-AUD-02a: when audit write fails on 403 denial, still returns 403, logs audit_write_failed, and touches no business data", async () => {
  let businessWrites = 0;
  const logs: Array<{ msg: string }> = [];
  const srv = createHttpServer({
    openApiYaml: OPENAPI_TEXT,
    tokens: { viewer: TV, operator: TO, admin: TA },
    allowNonLoopback: false,
    logger: {
      debug: () => undefined,
      info: (_o, m) => void logs.push({ msg: m ?? "" }),
      warn: (_o, m) => void logs.push({ msg: m ?? "" }),
      error: (_o, m) => void logs.push({ msg: m ?? "" }),
      child() {
        return this;
      },
    },
    telemetry: {
      startSpan: () => ({ setAttr() {}, recordError() {}, end() {} }),
      counter: () => ({ inc() {} }),
      histogram: () => ({ observe() {} }),
    },
    goalService: {
      submitGoal: async () => {
        businessWrites += 1;
        throw new Error("should not run");
      },
      getGoal: async () => null,
      getGoalEvents: async () => null,
      killGoal: async () => {
        businessWrites += 1;
        throw new Error("should not run");
      },
      killAll: async () => {
        businessWrites += 1;
        throw new Error("should not run");
      },
    },
    traceService: { getTrace: async () => null },
    readiness: okReadiness(),
    auditSink: {
      recordOperatorAction: async () => {
        throw new Error("db down");
      },
    },
  });
  try {
    const res = await srv.inject({
      method: "POST",
      url: "/v1/kill",
      headers: { authorization: `Bearer ${TV}`, "idempotency-key": "idem-fail-audit" },
    });
    expect(res.status).toBe(403);
    expect(businessWrites).toBe(0);
    expect(logs.some((l) => l.msg === "audit_write_failed")).toBe(true);
  } finally {
    await srv.close();
  }
});
