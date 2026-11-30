// R5-03 Canon TDD tests (A1 C3, A1 Imp-2/3, A2 Imp-1; migrated to EPERM-free duplexPair() in R6-05):
// 1. A1 C3: Unfinished/stalled chunked POST body on an attached HTTP socket is cancelled & destroyed by
//    server.close() (never hangs shutdown, 0 storage writes); and shutdown timeout on an already-started
//    write destroys remaining live sockets cleanly via closeAllConnections/socket destruction.
// 2. A1 Imp-2 / A2 Imp-1: /readyz default write_confinement runs a cached real confinement self-test
//    (never just existsSync("/usr/bin/sandbox-exec")), reporting "none" when sandbox_apply fails.
// 3. A1 Imp-3: Client disconnect on a GET request after headers are complete (req.raw.complete === true,
//    reply.raw closes before writableEnded) aborts the AbortSignal passed to store read ports promptly.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { duplexPair, type Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  createHttpServer,
  type ControlHttpServer,
  type ControlLogger,
  type ControlTelemetry,
  type ControlTraceService,
  type ReadinessChecks,
} from "../../../src/control/index.js";
import * as httpServerMod from "../../../src/control/adapters/http/server.js";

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

async function openDuplexConnection(srv: ControlHttpServer): Promise<Duplex> {
  const [clientSock, serverSock] = duplexPair();
  const origClientDestroy = clientSock.destroy.bind(clientSock);
  clientSock.destroy = ((err?: Error) => {
    if (!serverSock.destroyed) serverSock.destroy();
    return origClientDestroy(err);
  }) as typeof clientSock.destroy;
  serverSock.once("close", () => {
    if (!clientSock.destroyed) clientSock.destroy();
  });
  await srv.attachConnection(serverSock);
  return clientSock;
}

describe("R5-03 HTTP stalled-body close teardown, /readyz real confinement self-test, and GET disconnect abort", () => {
  it("A1 C3: server.close() destroys pre-storage stalled chunked POST on an attached socket without hanging and without entering storage", async () => {
    let submitCalls = 0;
    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      goalService: {
        submitGoal: async () => {
          submitCalls += 1;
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
      shutdownTimeoutMs: 1_500,
    });

    let sock: Duplex | null = null;
    try {
      sock = await openDuplexConnection(srv);
      const sockClosed = new Promise<void>((r) => {
        sock!.once("close", () => r());
      });
      sock.on("error", () => undefined);
      sock.resume();

      // Send POST headers + partial chunked body and NEVER send terminating 0\r\n\r\n!
      sock.write(
        [
          "POST /v1/goals HTTP/1.1",
          "Host: 127.0.0.1:8787",
          `Authorization: Bearer ${TO}`,
          "Content-Type: application/json",
          "Idempotency-Key: r5-stalled-body-0001",
          "Transfer-Encoding: chunked",
          "",
          "1",
          "{",
          "",
        ].join("\r\n"),
      );
      await new Promise((r) => setTimeout(r, 60));

      const t0 = Date.now();
      await srv.close();
      const elapsed = Date.now() - t0;

      // Must resolve cleanly well under shutdownTimeoutMs (1500ms) and destroy the stalled socket!
      expect(elapsed).toBeLessThan(800);
      expect(submitCalls).toBe(0);
      await Promise.race([
        sockClosed,
        new Promise<never>((_r, rej) => setTimeout(() => rej(new Error("stalled client socket was not closed")), 500)),
      ]);
    } finally {
      sock?.destroy();
    }
  }, 10_000);

  it("A1 C3: when an already-started write exceeds shutdownTimeoutMs, server.close() destroys open connections before rejecting", async () => {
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
      writeBudgetMs: 5_000,
      shutdownTimeoutMs: 150,
    });

    let sock: Duplex | null = null;
    try {
      sock = await openDuplexConnection(srv);
      const sockClosed = new Promise<void>((r) => {
        sock!.once("close", () => r());
      });
      sock.on("error", () => undefined);

      const payload = "{}";
      sock.write(
        [
          "POST /v1/goals HTTP/1.1",
          "Host: 127.0.0.1:8787",
          `Authorization: Bearer ${TO}`,
          "Content-Type: application/json",
          "Idempotency-Key: r5-hung-write-0001",
          `Content-Length: ${Buffer.byteLength(payload)}`,
          "",
          payload,
        ].join("\r\n"),
      );
      await writeStarted;

      await expect(srv.close()).rejects.toThrow(/shutdown drain timed out/i);
      // Even though close() rejected due to hung write, live connection MUST have been torn down!
      await Promise.race([
        sockClosed,
        new Promise<never>((_r, rej) => setTimeout(() => rej(new Error("live socket leaked past close() timeout")), 500)),
      ]);
    } finally {
      releaseWrite?.();
      sock?.destroy();
    }
  }, 10_000);

  it("A1 Imp-2 / A2 Imp-1: /readyz runs a cached real confinement self-test (reports 'none' when sandbox-exec exists but sandbox_apply fails)", async () => {
    const selfTestFn = (httpServerMod as Record<string, unknown>)["runHostWriteConfinementSelfTest"] as
      | ((opts?: {
          osPlatform?: string;
          binaryExists?: (p: string) => boolean;
          execProbe?: (cmd: string, args: readonly string[]) => { status: number | null };
        }) => "seatbelt" | "bwrap" | "none")
      | undefined;
    expect(typeof selfTestFn, "runHostWriteConfinementSelfTest must be exported").toBe("function");

    // 1. Binary exists at /usr/bin/sandbox-exec, but sandbox_apply fails (nested Seatbelt exit 71) -> MUST return "none"!
    const nestedFail = selfTestFn!({
      osPlatform: "darwin",
      binaryExists: () => true,
      execProbe: () => ({ status: 71 }),
    });
    expect(nestedFail).toBe("none");

    // 2. Binary exists on linux (bwrap), but self-test cannot isolate writes -> MUST return "none"!
    const bwrapFail = selfTestFn!({
      osPlatform: "linux",
      binaryExists: () => true,
      execProbe: () => ({ status: 1 }),
    });
    expect(bwrapFail).toBe("none");

    // 3. /readyz caches a positive confinement probe result (only invokes default probe once across repeated /readyz calls)
    let probeCalls = 0;
    const srv = createHttpServer({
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
      confinementProbe: () => {
        probeCalls += 1;
        return "seatbelt";
      },
    });

    try {
      const r1 = await srv.inject({ method: "GET", url: "/readyz" });
      const r2 = await srv.inject({ method: "GET", url: "/readyz" });
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect((r1.json() as { sandbox?: { write_confinement?: string } }).sandbox?.write_confinement).toBe("seatbelt");
      expect(probeCalls).toBe(1);
    } finally {
      await srv.close();
    }
  });

  it("A1 Imp-3: client disconnect on GET /v1/goals/:id after request headers complete immediately aborts downstream read AbortSignal", async () => {
    let readEntered!: () => void;
    const readStarted = new Promise<void>((r) => {
      readEntered = r;
    });
    let readAborted!: () => void;
    const readAbortPromise = new Promise<void>((r) => {
      readAborted = r;
    });
    let capturedSignal: AbortSignal | undefined;

    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      goalService: {
        submitGoal: async () => ({ created: true, goal: { id: G1 } }),
        getGoal: async (_id, signal) => {
          capturedSignal = signal;
          readEntered();
          await new Promise<void>((resolve) => {
            const fallback = setTimeout(resolve, 4_000);
            signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(fallback);
                readAborted();
                resolve();
              },
              { once: true },
            );
          });
          return null;
        },
        getGoalEvents: async () => null,
        killGoal: async () => ({ kill_id: "kill-00000000000000000000000000000000" }),
        killAll: async () => ({ kill_id: "kill-00000000000000000000000000000000", goal_ids: [] }),
      },
      traceService: dummyTraceService,
      readiness: okReadiness(),
      auditSink: { recordOperatorAction: async () => undefined },
      readTimeoutMs: 5_000,
    });

    let sock: Duplex | null = null;
    try {
      sock = await openDuplexConnection(srv);
      sock.on("error", () => undefined);

      // Complete GET request (no body -> req.raw.complete === true upon handler entry!)
      sock.write(
        [
          `GET /v1/goals/${G1} HTTP/1.1`,
          "Host: 127.0.0.1:8787",
          `Authorization: Bearer ${TV}`,
          "",
          "",
        ].join("\r\n"),
      );

      await readStarted;
      expect(capturedSignal?.aborted).toBe(false);

      // Disconnect client before server sends response -> MUST abort downstream store read promptly!
      sock.destroy();

      await Promise.race([
        readAbortPromise,
        new Promise<never>((_r, rej) =>
          setTimeout(() => rej(new Error("GET disconnect did not abort downstream store read signal")), 600),
        ),
      ]);
      expect(capturedSignal?.aborted).toBe(true);
    } finally {
      sock?.destroy();
      await srv.close();
    }
  }, 10_000);
});
