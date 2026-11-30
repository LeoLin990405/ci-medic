// R9-06 TDD regression tests (Auditor 1 Important #2 & sandbox-safe drain verification):
// 1. During `closing`, `GET /readyz` executes bounded real readiness probes and reports ACTUAL failing
//    components in OpenAPI-valid `NotReady.failing` (e.g. `["db", "migrations"]` without fabricating
//    `"scheduler"` when `scheduler` is healthy), falling back to `["scheduler"]` ONLY when all
//    underlying probes report healthy while the server is draining, and setting `x-cimedic-draining: true`.
// 2. A hanging readiness probe during `closing` is tightly bounded so `/readyz` never stalls shutdown drain.
// 3. Full active-write drain + `Connection: close` + OpenAPI schema verification runs cleanly over
//    in-memory `duplexPair()` + `attachConnection()` with 0 TCP bind syscalls (sandbox EPERM-safe).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { duplexPair, type Duplex } from "node:stream";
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
const OPENAPI_DOC = parseYaml(OPENAPI_TEXT) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};

const ajv = new Ajv2020({ strict: false, allErrors: true });
const validateNotReady = ajv.compile(OPENAPI_DOC.components.schemas["NotReady"]!);
const validateHealth = ajv.compile(OPENAPI_DOC.components.schemas["Health"]!);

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

function makeReadiness(overrides: Partial<ReadinessChecks> = {}): ReadinessChecks {
  return {
    db: async () => true,
    migrations: async () => true,
    events_append_only: async () => true,
    agent_runtime: async () => true,
    flags_preconditions: async () => true,
    sandbox: async () => true,
    sandbox_topology: async () => true,
    scheduler: async () => true,
    ...overrides,
  };
}

const dummyTraceService: ControlTraceService = {
  getTrace: async () => null,
};

function readRawHttpFromDuplex(sock: Duplex): Promise<{ status: number; headers: Record<string, string>; bodyText: string }> {
  return new Promise((resolveFn, rejectFn) => {
    let buf = Buffer.alloc(0);
    const tryParse = () => {
      const sep = buf.indexOf("\r\n\r\n");
      if (sep < 0) return null;
      const head = buf.subarray(0, sep).toString("utf8").split("\r\n");
      const m = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(head[0] ?? "");
      if (!m) return null;
      const headers: Record<string, string> = {};
      for (const line of head.slice(1)) {
        const i = line.indexOf(":");
        if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      const cl = headers["content-length"];
      const bodyStart = sep + 4;
      if (cl !== undefined) {
        const expected = Number(cl);
        if (buf.length < bodyStart + expected) return null;
        return { status: Number(m[1]), headers, bodyText: buf.subarray(bodyStart, bodyStart + expected).toString("utf8") };
      }
      return null;
    };
    const cleanup = () => {
      sock.off("data", onData);
      sock.off("error", onErr);
    };
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const parsed = tryParse();
      if (parsed) {
        cleanup();
        resolveFn(parsed);
      }
    };
    const onErr = (err: Error) => {
      cleanup();
      rejectFn(err);
    };
    sock.on("data", onData);
    sock.on("error", onErr);
  });
}

describe("R9-06 shutdown /readyz real diagnostics and sandbox-safe duplex drain", () => {
  it("A1 Imp #2: /readyz during closing runs bounded real readiness checks and reports actual failing probes instead of hardcoded scheduler", async () => {
    let releaseWrite: (() => void) | undefined;
    let writeEntered!: () => void;
    const writeStarted = new Promise<void>((r) => {
      writeEntered = r;
    });
    let dbProbeCalls = 0;
    let migProbeCalls = 0;

    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      writeConfinement: "seatbelt",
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
      readiness: makeReadiness({
        db: async () => {
          dbProbeCalls += 1;
          return false;
        },
        migrations: async () => {
          migProbeCalls += 1;
          return false;
        },
      }),
      auditSink: { recordOperatorAction: async () => undefined },
      readinessCheckTimeoutMs: 120,
      writeBudgetMs: 5_000,
      shutdownTimeoutMs: 5_000,
    });

    let closeP: Promise<void> | undefined;
    try {
      const writeP = srv.inject({
        method: "POST",
        url: "/v1/goals",
        headers: {
          authorization: `Bearer ${TO}`,
          "content-type": "application/json",
          "idempotency-key": "r9-06-readyz-real-fail-001",
        },
        body: "{}",
      });
      await writeStarted;
      closeP = srv.close();
      await new Promise((r) => setTimeout(r, 20));

      const readyz = await srv.inject({ method: "GET", url: "/readyz" });
      expect(readyz.status).toBe(503);
      expect(readyz.headers["x-cimedic-draining"]).toBe("true");
      const body = readyz.json() as { ready: boolean; failing: string[]; sandbox: { write_confinement: string } };
      expect(validateNotReady(body), `NotReady errors: ${JSON.stringify(validateNotReady.errors)}`).toBe(true);
      expect(dbProbeCalls, "closing /readyz must actually invoke db readiness probe").toBeGreaterThanOrEqual(1);
      expect(migProbeCalls, "closing /readyz must actually invoke migrations readiness probe").toBeGreaterThanOrEqual(1);
      expect(body.failing).toEqual(["db", "migrations"]);
      expect(body.failing).not.toContain("scheduler");

      releaseWrite?.();
      await writeP;
      await closeP;
    } finally {
      releaseWrite?.();
      await closeP?.catch(() => undefined);
      await srv.close().catch(() => undefined);
    }
  }, 15_000);

  it("A1 Imp #2: /readyz during closing falls back to OpenAPI-valid ['scheduler'] with x-cimedic-draining: true ONLY when all 8 probes are healthy", async () => {
    let releaseWrite: (() => void) | undefined;
    let writeEntered!: () => void;
    const writeStarted = new Promise<void>((r) => {
      writeEntered = r;
    });

    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      writeConfinement: "seatbelt",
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
      readiness: makeReadiness(),
      auditSink: { recordOperatorAction: async () => undefined },
      readinessCheckTimeoutMs: 120,
      writeBudgetMs: 5_000,
      shutdownTimeoutMs: 5_000,
    });

    let closeP: Promise<void> | undefined;
    try {
      const writeP = srv.inject({
        method: "POST",
        url: "/v1/goals",
        headers: {
          authorization: `Bearer ${TO}`,
          "content-type": "application/json",
          "idempotency-key": "r9-06-readyz-healthy-drain-001",
        },
        body: "{}",
      });
      await writeStarted;
      closeP = srv.close();
      await new Promise((r) => setTimeout(r, 20));

      const readyz = await srv.inject({ method: "GET", url: "/readyz" });
      expect(readyz.status).toBe(503);
      expect(readyz.headers["x-cimedic-draining"]).toBe("true");
      const body = readyz.json() as { ready: boolean; failing: string[]; sandbox: { write_confinement: string } };
      expect(validateNotReady(body), `NotReady errors: ${JSON.stringify(validateNotReady.errors)}`).toBe(true);
      expect(body.failing).toEqual(["scheduler"]);

      releaseWrite?.();
      await writeP;
      await closeP;
    } finally {
      releaseWrite?.();
      await closeP?.catch(() => undefined);
      await srv.close().catch(() => undefined);
    }
  }, 15_000);

  it("A1 Imp #2: /readyz during closing bounds hanging probes, emits x-cimedic-draining header, and works end-to-end over sandbox-safe duplexPair without TCP bind", async () => {
    let releaseWrite: (() => void) | undefined;
    let writeEntered!: () => void;
    const writeStarted = new Promise<void>((r) => {
      writeEntered = r;
    });

    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      writeConfinement: "seatbelt",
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
      readiness: makeReadiness({
        // Simulate a hung db probe during shutdown: must time out rapidly (<= 200ms), never stalling drain!
        db: () => new Promise<boolean>(() => undefined),
      }),
      auditSink: { recordOperatorAction: async () => undefined },
      readinessCheckTimeoutMs: 80,
      writeBudgetMs: 5_000,
      shutdownTimeoutMs: 5_000,
    });

    const [clientWrite, serverWrite] = duplexPair();
    const [clientKa, serverKa] = duplexPair();
    let closeP: Promise<void> | undefined;
    try {
      await srv.attachConnection(serverWrite);
      await srv.attachConnection(serverKa);

      // Warm keep-alive stream
      const warmP = readRawHttpFromDuplex(clientKa);
      clientKa.write("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:8787\r\nConnection: keep-alive\r\n\r\n");
      const warm = await warmP;
      expect(warm.status).toBe(200);
      expect(validateHealth(JSON.parse(warm.bodyText))).toBe(true);

      // Active write on duplex stream
      const writeReplyP = readRawHttpFromDuplex(clientWrite);
      clientWrite.write(
        [
          "POST /v1/goals HTTP/1.1",
          "Host: 127.0.0.1:8787",
          `Authorization: Bearer ${TO}`,
          "Content-Type: application/json",
          "Idempotency-Key: r9-06-duplex-drain-001",
          "Content-Length: 2",
          "Connection: keep-alive",
          "",
          "{}",
        ].join("\r\n"),
      );
      await writeStarted;

      closeP = srv.close();
      await new Promise((r) => setTimeout(r, 20));

      const t0 = Date.now();
      const kaReplyP = readRawHttpFromDuplex(clientKa);
      clientKa.write("GET /readyz HTTP/1.1\r\nHost: 127.0.0.1:8787\r\nConnection: keep-alive\r\n\r\n");
      const kaReply = await kaReplyP;
      const elapsed = Date.now() - t0;

      expect(elapsed, "hung probe during shutdown /readyz must be tightly bounded").toBeLessThan(1_000);
      expect(kaReply.status).toBe(503);
      expect(kaReply.headers["connection"]?.toLowerCase()).toBe("close");
      expect(kaReply.headers["x-cimedic-draining"]).toBe("true");
      const kaJson = JSON.parse(kaReply.bodyText) as { ready: boolean; failing: string[] };
      expect(validateNotReady(kaJson), `NotReady errors: ${JSON.stringify(validateNotReady.errors)}`).toBe(true);
      expect(kaJson.failing).toEqual(["db"]);

      releaseWrite?.();
      const writeReply = await writeReplyP;
      expect(writeReply.status).toBe(201);
      expect(writeReply.headers["connection"]?.toLowerCase()).toBe("close");
      clientWrite.end();
      clientKa.end();

      await closeP;
    } finally {
      releaseWrite?.();
      clientWrite.destroy();
      serverWrite.destroy();
      clientKa.destroy();
      serverKa.destroy();
      await closeP?.catch(() => undefined);
      await srv.close().catch(() => undefined);
    }
  }, 15_000);
});
