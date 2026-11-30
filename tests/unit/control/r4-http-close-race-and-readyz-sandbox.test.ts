// R4-4 TDD tests:
// - A1-#4 / A2-#4: HTTP close() eliminates the slow-body POST admission race:
//   (1) Rejects new requests with 503 once closing starts.
//   (2) Waits for a POST already reading its body when close() starts, even after the HTTP response
//       ends (503 writeBudgetMs or client disconnect) while the late-registered detached write is still finishing.
//   (3) Rejects close() on shutdownTimeoutMs if that late-registered write never finishes.
// - A2-#7: /readyz returns sandbox: { write_confinement: "seatbelt" | "bwrap" | "none" } in BOTH 200 and 503
//   and validates strictly against contracts/openapi/v1.yaml Ready and NotReady schemas.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { Ajv2020 } from "ajv/dist/2020.js";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import {
  createHttpServer,
  type ControlLogger,
  type ControlTelemetry,
  type ControlTraceService,
  type ReadinessChecks,
} from "../../../src/control/index.js";

const REPO_ROOT = resolve(process.cwd());
const OPENAPI_TEXT = readFileSync(resolve(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const G1 = "g_01JD00000000000000000000G1";
const TV = "viewer-token-0123456789abcdef012345";
const TO = "operator-token-0123456789abcdef0123";
const TA = "admin-token-0123456789abcdef0123456";

function makeLogger(): ControlLogger {
  const log: ControlLogger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => log,
  };
  return log;
}

function makeTelemetry(): ControlTelemetry {
  return {
    startSpan: () => ({ setAttr: () => undefined, recordError: () => undefined, end: () => undefined }),
    counter: () => ({ inc: () => undefined }),
    histogram: () => ({ observe: () => undefined }),
  };
}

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

const dummyTraceService: ControlTraceService = {
  getTrace: async () => null,
};

function buildReadyzValidators() {
  const doc = parseYaml(OPENAPI_TEXT) as { components: { schemas: Record<string, unknown> } };
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const validateReady = ajv.compile(doc.components.schemas["Ready"] as Record<string, unknown>);
  const validateNotReady = ajv.compile(doc.components.schemas["NotReady"] as Record<string, unknown>);
  return { validateReady, validateNotReady };
}

describe("R4-4 HTTP close() slow-body write admission race and /readyz sandbox.write_confinement", () => {
  it("A1-#4 / A2-#4: close() waits for a slow-body POST admitted before close() even after its HTTP response ends (503) while the late-registered write is still finishing", async () => {
    let writeEntered!: () => void;
    const writeStarted = new Promise<void>((r) => {
      writeEntered = r;
    });
    let releaseWrite: (() => void) | undefined;
    let committed = false;

    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      goalService: {
        submitGoal: async () => {
          writeEntered();
          await new Promise<void>((r) => {
            releaseWrite = r;
          });
          committed = true;
          return { created: true, goal: { id: G1, state: "classify" } };
        },
        getGoal: async () => null,
        getGoalEvents: async () => null,
        killGoal: async () => ({ kill_id: "kill-00000000000000000000000000000000" }),
        killAll: async () => ({ kill_id: "kill-00000000000000000000000000000000", goal_ids: [] }),
      },
      traceService: dummyTraceService,
      readiness: okReadiness(),
      auditSink: { recordOperatorAction: async () => undefined },
      writeBudgetMs: 40,
      shutdownTimeoutMs: 1_500,
    });

    // Send a POST whose body finishes BEFORE close() so it enters submitGoal, then start close()
    // while submitGoal is still running (even after the HTTP response ends with 503 on writeBudgetMs!).
    const slowBody = new PassThrough();
    const postPromise = srv.inject({
      method: "POST",
      url: "/v1/goals",
      headers: {
        authorization: `Bearer ${TO}`,
        "content-type": "application/json",
        "idempotency-key": "r4-slow-body-close-race-001",
      },
      body: slowBody as unknown as string,
    });
    slowBody.write("{");
    await new Promise((r) => setTimeout(r, 15));
    slowBody.end("}");
    await writeStarted;

    // Wait for the HTTP POST to time out its writeBudgetMs (40ms) and return 503 while submitGoal is STILL pending!
    const postRes = await postPromise;
    expect(postRes.status).toBe(503);

    // Start close() AFTER the HTTP response has ended while the detached write is STILL running!
    let closeResolved = false;
    const closePromise = srv.close().then(() => {
      closeResolved = true;
    });

    // During close(), /healthz remains 200 Health per OpenAPI while authenticated /v1/* routes return 503 (R8-06 / A2 #5).
    const lateHealth = await srv.inject({
      method: "GET",
      url: "/healthz",
    });
    expect(lateHealth.status).toBe(200);
    const lateGoal = await srv.inject({
      method: "POST",
      url: "/v1/goals",
      headers: {
        authorization: `Bearer ${TO}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(lateGoal.status).toBe(503);

    // Wait a beat: HTTP request has ENDED, yet detached write is STILL pending -> close() MUST NOT have resolved!
    await new Promise((r) => setTimeout(r, 60));
    expect(committed).toBe(false);
    expect(closeResolved).toBe(false);

    // Release the detached write -> close() must now complete cleanly AFTER commit!
    releaseWrite?.();
    await closePromise;
    expect(committed).toBe(true);
    expect(closeResolved).toBe(true);
  });

  it("A1-#4 / A2-#4: close() rejects when an already-started detached write does not finish within shutdownTimeoutMs", async () => {
    let writeEntered!: () => void;
    const writeStarted = new Promise<void>((r) => {
      writeEntered = r;
    });
    let releaseWrite: (() => void) | undefined;

    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      goalService: {
        submitGoal: async () => {
          writeEntered();
          await new Promise<void>((r) => {
            releaseWrite = r;
          });
          return { created: true, goal: { id: G1, state: "classify" } };
        },
        getGoal: async () => null,
        getGoalEvents: async () => null,
        killGoal: async () => ({ kill_id: "kill-00000000000000000000000000000000" }),
        killAll: async () => ({ kill_id: "kill-00000000000000000000000000000000", goal_ids: [] }),
      },
      traceService: dummyTraceService,
      readiness: okReadiness(),
      auditSink: { recordOperatorAction: async () => undefined },
      writeBudgetMs: 30,
      shutdownTimeoutMs: 120,
    });

    try {
      const slowBody = new PassThrough();
      const postPromise = srv.inject({
        method: "POST",
        url: "/v1/goals",
        headers: {
          authorization: `Bearer ${TO}`,
          "content-type": "application/json",
          "idempotency-key": "r4-slow-body-timeout-002",
        },
        body: slowBody as unknown as string,
      });
      slowBody.write("{");
      await new Promise((r) => setTimeout(r, 15));
      slowBody.end("}");
      await writeStarted;
      const postRes = await postPromise;
      expect(postRes.status).toBe(503);

      const closePromise = srv.close();
      await expect(closePromise).rejects.toThrow(/shutdown drain timed out.*pending write/i);
    } finally {
      releaseWrite?.();
    }
  });

  it("A2-#7: /readyz returns sandbox.write_confinement in both 200 and 503 and validates against OpenAPI Ready and NotReady schemas", async () => {
    const { validateReady, validateNotReady } = buildReadyzValidators();

    // 1. Default detection + 200 Ready
    const srvReady = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      goalService: {
        submitGoal: async () => ({ created: true, goal: { id: G1 } }),
        getGoal: async () => null,
        getGoalEvents: async () => null,
        killGoal: async () => ({ kill_id: "kill-00000000000000000000000000000000" }),
        killAll: async () => ({ kill_id: "kill-00000000000000000000000000000000", goal_ids: [] }),
      },
      traceService: dummyTraceService,
      readiness: okReadiness(),
      auditSink: { recordOperatorAction: async () => undefined },
      confinementProbe: () => "seatbelt",
    });
    try {
      const res200 = await srvReady.inject({ method: "GET", url: "/readyz" });
      expect(res200.status).toBe(200);
      const body200 = res200.json() as { ready?: unknown; sandbox?: { write_confinement?: unknown } };
      expect(body200.ready).toBe(true);
      expect(["seatbelt", "bwrap", "none"]).toContain(body200.sandbox?.write_confinement);
      expect(validateReady(body200), JSON.stringify(validateReady.errors)).toBe(true);
    } finally {
      await srvReady.close();
    }

    // 2. Failing check + 503 NotReady with explicit writeConfinement
    const failingChecks = { ...okReadiness(), sandbox: async () => false };
    const srvNotReady = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      goalService: {
        submitGoal: async () => ({ created: true, goal: { id: G1 } }),
        getGoal: async () => null,
        getGoalEvents: async () => null,
        killGoal: async () => ({ kill_id: "kill-00000000000000000000000000000000" }),
        killAll: async () => ({ kill_id: "kill-00000000000000000000000000000000", goal_ids: [] }),
      },
      traceService: dummyTraceService,
      readiness: failingChecks,
      auditSink: { recordOperatorAction: async () => undefined },
      writeConfinement: "none",
    } as Parameters<typeof createHttpServer>[0] & { writeConfinement?: "seatbelt" | "bwrap" | "none" });
    try {
      const res503 = await srvNotReady.inject({ method: "GET", url: "/readyz" });
      expect(res503.status).toBe(503);
      const body503 = res503.json() as {
        ready?: unknown;
        failing?: unknown;
        sandbox?: { write_confinement?: unknown };
      };
      expect(body503).toEqual({ ready: false, failing: ["sandbox"], sandbox: { write_confinement: "none" } });
      expect(validateNotReady(body503), JSON.stringify(validateNotReady.errors)).toBe(true);
    } finally {
      await srvNotReady.close();
    }
  });
});
