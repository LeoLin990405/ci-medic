// R1-1 Canon TDD regression tests for HTTP audit findings:
// - Auditor 1 #2 / Auditor 2 C1: Fastify auto HEAD disabled, startup route-matrix completeness, runtime fail-closed RBAC, no default admin role.
// - Auditor 1 #3 / Auditor 2 C2: 403 denial audit timeout rejects asynchronously without uncaughtException crash.
// - Auditor 1 #4 / Auditor 2 C2: Read deadline fires even if port ignores AbortSignal; write deadline bounds HTTP response while close() drains detached writes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { createHttpServer } from "../../../src/control/adapters/http/server.js";
import type { ControlGoalService, ControlTraceService, ReadinessChecks } from "../../../src/control/ports/http-deps.js";

const OPENAPI_TEXT = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const TV = "viewer-token-0123456789abcdef0123456789";
const TO = "operator-token-0123456789abcdef01234567";
const TA = "admin-token-0123456789abcdef01234567890";
const G1 = "g_01JD00000000000000000000G1";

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

function makeTelemetry() {
  return {
    startSpan: () => ({ setAttr() {}, recordError() {}, end() {} }),
    counter: () => ({ inc() {} }),
    histogram: () => ({ observe() {} }),
  };
}

function makeLogger() {
  const logs: Array<{ level: string; msg: string; detail: unknown }> = [];
  const make = () => ({
    debug: (o: unknown, m?: string) => void logs.push({ level: "debug", msg: m ?? "", detail: o }),
    info: (o: unknown, m?: string) => void logs.push({ level: "info", msg: m ?? "", detail: o }),
    warn: (o: unknown, m?: string) => void logs.push({ level: "warn", msg: m ?? "", detail: o }),
    error: (o: unknown, m?: string) => void logs.push({ level: "error", msg: m ?? "", detail: o }),
    child: () => make(),
  });
  return { logs, port: make() };
}

function makeCountingServices() {
  let reads = 0;
  let writes = 0;
  let traces = 0;
  const goalService: ControlGoalService = {
    submitGoal: async () => {
      writes += 1;
      return { created: true, goal: { id: G1, state: "classify" } };
    },
    getGoal: async () => {
      reads += 1;
      return { id: G1, state: "working" };
    },
    getGoalEvents: async () => {
      reads += 1;
      return { events: [], next_after: null };
    },
    killGoal: async () => {
      writes += 1;
      return { kill_id: "kill-00000000000000000000000000000000" };
    },
    killAll: async () => {
      writes += 1;
      return { kill_id: "kill-00000000000000000000000000000000", goal_ids: [] };
    },
  };
  const traceService: ControlTraceService = {
    getTrace: async () => {
      traces += 1;
      return { goal_id: G1, chain: { ok: true, length: 0, head: "0".repeat(64), head_seq: 1, reason: null }, events: [] };
    },
  };
  return {
    goalService,
    traceService,
    counts: () => ({ reads, writes, traces }),
  };
}

describe("R1-1 HTTP RBAC fail-closed, audit timeout safety, and read/write deadlines", () => {
  it("disables automatic HEAD routes so anonymous HEAD makes zero business store or trace calls", async () => {
    const svc = makeCountingServices();
    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger().port,
      telemetry: makeTelemetry(),
      goalService: svc.goalService,
      traceService: svc.traceService,
      readiness: okReadiness(),
      auditSink: { recordOperatorAction: async () => undefined },
    });
    try {
      for (const path of [`/v1/goals/${G1}`, `/v1/goals/${G1}/events`, `/v1/goals/${G1}/trace`]) {
        const res = await srv.inject({ method: "HEAD", url: path });
        expect([401, 403, 404, 405]).toContain(res.status);
      }
      expect(svc.counts()).toEqual({ reads: 0, writes: 0, traces: 0 });
    } finally {
      await srv.close();
    }
  });

  it("refuses startup when OpenAPI role matrix is missing any registered control-plane route", () => {
    const svc = makeCountingServices();
    // Strip the /v1/kill operation from OpenAPI YAML
    const incompleteYaml = OPENAPI_TEXT.replace(/\n  \/v1\/kill:[\s\S]*?(?=\n  \/v1\/|\n  \/healthz)/, "\n");
    expect(() =>
      createHttpServer({
        openApiYaml: incompleteYaml,
        tokens: { viewer: TV, operator: TO, admin: TA },
        allowNonLoopback: false,
        logger: makeLogger().port,
        telemetry: makeTelemetry(),
        goalService: svc.goalService,
        traceService: svc.traceService,
        readiness: okReadiness(),
        auditSink: { recordOperatorAction: async () => undefined },
      }),
    ).toThrow(/missing.*\/v1\/kill|role matrix/i);
  });

  it("handles 403 denial audit timeout asynchronously without crashing the server", async () => {
    const svc = makeCountingServices();
    const logger = makeLogger();
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => {
      uncaught.push(err);
    };
    (process as unknown as { on(e: string, cb: (err: unknown) => void): void }).on("uncaughtException", onUncaught);

    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: logger.port,
      telemetry: makeTelemetry(),
      goalService: svc.goalService,
      traceService: svc.traceService,
      readiness: okReadiness(),
      auditTimeoutMs: 40,
      auditSink: {
        // Never resolves -> triggers audit timeout
        recordOperatorAction: () => new Promise<void>(() => undefined),
      },
    });
    try {
      const denied = await srv.inject({
        method: "POST",
        url: "/v1/kill",
        headers: { authorization: `Bearer ${TV}`, "idempotency-key": "audit-hang-0001" },
      });
      expect(denied.status).toBe(403);
      await new Promise((r) => setTimeout(r, 30));
      expect(uncaught).toEqual([]);
      expect(logger.logs.filter((l) => l.msg === "audit_write_failed").length).toBe(1);
      expect(svc.counts().writes).toBe(0);

      // Server remains alive for subsequent requests
      const health = await srv.inject({ method: "GET", url: "/healthz" });
      expect(health.status).toBe(200);
    } finally {
      (process as unknown as { off(e: string, cb: (err: unknown) => void): void }).off("uncaughtException", onUncaught);
      await srv.close();
    }
  });

  it("enforces read deadline even when port ignores AbortSignal, aborts write signal at writeBudgetMs with 0 late commits, and close() drains cleanup", async () => {
    const svc = makeCountingServices();
    let releaseCleanup: (() => void) | undefined;
    let cleanupDone = false;
    let committed = false;
    let seenSignal: AbortSignal | undefined;

    svc.goalService.getGoal = () => new Promise(() => undefined); // ignores AbortSignal forever
    svc.goalService.submitGoal = ({ signal }) => {
      seenSignal = signal;
      return new Promise((_resolve, reject) => {
        releaseCleanup = () => {
          cleanupDone = true;
          if (!signal?.aborted) committed = true;
          reject(new Error("aborted"));
        };
      });
    };

    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger().port,
      telemetry: makeTelemetry(),
      goalService: svc.goalService,
      traceService: svc.traceService,
      readiness: okReadiness(),
      readTimeoutMs: 50,
      writeBudgetMs: 60,
      shutdownTimeoutMs: 500,
      auditSink: { recordOperatorAction: async () => undefined },
    });
    try {
      // 1. Read returns 503 even though getGoal ignores AbortSignal
      const t0 = Date.now();
      const rRead = await srv.inject({
        method: "GET",
        url: `/v1/goals/${G1}`,
        headers: { authorization: `Bearer ${TV}` },
      });
      expect(rRead.status).toBe(503);
      expect(Date.now() - t0).toBeLessThan(1000);

      // 2. Write returns 503 when exceeding writeBudgetMs, aborts signal (0 late commit), and close() waits for cleanup drain
      const t1 = Date.now();
      const rWrite = await srv.inject({
        method: "POST",
        url: "/v1/goals",
        headers: {
          authorization: `Bearer ${TO}`,
          "content-type": "application/json",
          "idempotency-key": "slow-write-0001",
        },
        body: "{}",
      });
      expect(rWrite.status).toBe(503);
      expect(Date.now() - t1).toBeLessThan(1000);
      expect(seenSignal?.aborted).toBe(true);
      expect(cleanupDone).toBe(false);

      let closed = false;
      const closeP = srv.close().then(() => {
        closed = true;
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(closed).toBe(false);
      releaseCleanup?.();
      await closeP;
      expect(cleanupDone).toBe(true);
      expect(committed).toBe(false);
      expect(closed).toBe(true);
    } finally {
      releaseCleanup?.();
    }
  }, 2000);
});
