// R6-05 Canon TDD tests (A1-C5/A2-6, A2-7, and EPERM-free duplexPair socket tests):
// 1. A1-C5 / A2-6: /readyz uses non-blocking async confinement probe (runHostWriteConfinementSelfTestAsync)
//    with a single shared readinessCheckTimeoutMs, in-flight deduplication, event-loop liveness for
//    concurrent POST /v1/kill, and prompt cancellation during server.close().
// 2. A2-7 (C7-API-11b [global-budget]): POST /v1/kill returns:
//    - 503 WITHOUT kill_id on pre-registration failure/timeout;
//    - 503 WITH kill_id on post-registration StoreUnavailable failure;
//    - 202 { accepted: true, request_id, kill_id, goal_ids } when registration persisted goal_ids
//      via onRegistered(killId, goalIds) and member kill fan-out exceeds writeBudgetMs, while keeping
//      detached work tracked in inFlightWrites.
// 3. EPERM-free HTTP socket tests via duplexPair() + srv.attachConnection(serverSock) with 0 listen() calls.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { duplexPair } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  createHttpServer,
  type ControlLogger,
  type ControlTelemetry,
  type ControlTraceService,
  type ReadinessChecks,
} from "../../../src/control/index.js";
import * as httpServerMod from "../../../src/control/adapters/http/server.js";
import { createGoalService } from "../../../src/orchestration/application/goal-service.js";
import type {
  ArtifactBlobStorePort,
  GoalEventStorePort,
  TrustedFixtureLoaderPort,
} from "../../../src/orchestration/ports/goal-service-ports.js";

const REPO_ROOT = resolve(process.cwd());
const OPENAPI_TEXT = readFileSync(resolve(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const G1 = "g_01JD00000000000000000000G1";
const G2 = "g_01JD00000000000000000000G2";
const G3 = "g_01JD00000000000000000000G3";
const G4 = "g_01JD00000000000000000000G4";
const G5 = "g_01JD00000000000000000000G5";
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

const emptyFixtureLoader: TrustedFixtureLoaderPort = {
  loadForTarget: () => null,
};

const dummyArtifactStore: ArtifactBlobStorePort = {
  putBlob: async () => ({ sha256: "a".repeat(64), bytes: 1 }),
  getArtifact: async () => null,
};

describe("R6-05 async non-blocking /readyz probe, POST /v1/kill 202 after registration, and EPERM-free duplexPair sockets", () => {
  it("A1-C5 / A2-6: runHostWriteConfinementSelfTestAsync enforces one total timeout without blocking event loop, deduplicates concurrent /readyz, allows concurrent POST /v1/kill, and cancels cleanly on close()", async () => {
    const asyncSelfTest = (httpServerMod as Record<string, unknown>)["runHostWriteConfinementSelfTestAsync"] as
      | ((opts?: {
          osPlatform?: string;
          binaryExists?: (p: string) => boolean;
          timeoutMs?: number;
          nowFn?: () => number;
          signal?: AbortSignal;
          execProbeAsync?: (
            cmd: string,
            args: readonly string[],
            env: Record<string, string>,
            opts: { timeoutMs: number; signal?: AbortSignal },
          ) => Promise<{ status: number | null }>;
        }) => Promise<"seatbelt" | "bwrap" | "none">)
      | undefined;

    expect(typeof asyncSelfTest, "runHostWriteConfinementSelfTestAsync must be exported").toBe("function");

    // 1a (R13-05): Linux bwrap with remaining budget passes exact remaining budget to step 2 (deterministic fake clock).
    let now1a = 10_000;
    let execCalls1a = 0;
    let step2TimeoutMs1a: number | undefined;
    const res1a = await asyncSelfTest!({
      osPlatform: "linux",
      timeoutMs: 1_500,
      nowFn: () => now1a,
      execProbeAsync: async (_cmd, args, _env, opts) => {
        execCalls1a += 1;
        if (args[0] === "--version") {
          now1a += 400;
          return { status: 0 };
        }
        step2TimeoutMs1a = opts.timeoutMs;
        return { status: 0 };
      },
    });
    expect(res1a).toBe("bwrap");
    expect(execCalls1a).toBe(2);
    expect(step2TimeoutMs1a, "second bwrap step must receive exact remaining budget from single total deadline").toBe(
      1_100,
    );

    // 1b (R13-05): Linux bwrap stops immediately without invoking step 2 when step 1 exhausts the shared budget.
    let now1b = 20_000;
    let execCalls1b = 0;
    const res1b = await asyncSelfTest!({
      osPlatform: "linux",
      timeoutMs: 180,
      nowFn: () => now1b,
      execProbeAsync: async (_cmd, args) => {
        execCalls1b += 1;
        if (args[0] === "--version") {
          now1b += 200;
          return { status: 0 };
        }
        return { status: 0 };
      },
    });
    expect(res1b).toBe("none");
    expect(execCalls1b, "step 2 must not be invoked when step 1 exhausts the shared budget").toBe(1);

    // 1c (R13-05): Linux bwrap propagates abort signal into step 2 without blocking on full timeout.
    let now1c = 30_000;
    let execCalls1c = 0;
    let step2TimeoutMs1c: number | undefined;
    let step2Aborted1c = false;
    const ac1c = new AbortController();
    const res1c = await asyncSelfTest!({
      osPlatform: "linux",
      timeoutMs: 10_000,
      nowFn: () => now1c,
      signal: ac1c.signal,
      execProbeAsync: async (_cmd, args, _env, opts) => {
        execCalls1c += 1;
        if (args[0] === "--version") {
          now1c += 250;
          return { status: 0 };
        }
        step2TimeoutMs1c = opts.timeoutMs;
        await new Promise<void>((resolve) => {
          const fallback = setTimeout(resolve, 3_000);
          opts.signal?.addEventListener(
            "abort",
            () => {
              step2Aborted1c = true;
              clearTimeout(fallback);
              resolve();
            },
            { once: true },
          );
          queueMicrotask(() => ac1c.abort());
        });
        return { status: null };
      },
    });
    expect(res1c).toBe("none");
    expect(execCalls1c).toBe(2);
    expect(step2TimeoutMs1c).toBe(9_750);
    expect(step2Aborted1c, "step 2 must observe abort signal cancellation promptly").toBe(true);

    // 2. Concurrent /readyz deduplicates in-flight probe, NEVER blocks concurrent POST /v1/kill!
    let probeCalls = 0;
    let probeStarted!: () => void;
    const probeEntered = new Promise<void>((r) => {
      probeStarted = r;
    });
    let releaseProbe: (() => void) | undefined;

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
        killAll: async () => ({ kill_id: "kill-11111111111111111111111111111111", goal_ids: [G1] }),
      },
      traceService: dummyTraceService,
      readiness: okReadiness(),
      auditSink: { recordOperatorAction: async () => undefined },
      readinessCheckTimeoutMs: 600,
      confinementProbe: async () => {
        probeCalls += 1;
        probeStarted();
        await new Promise<void>((r) => {
          releaseProbe = r;
          setTimeout(r, 5_000);
        });
        return "seatbelt";
      },
    });

    try {
      const ready1 = srv.inject({ method: "GET", url: "/readyz" });
      await probeEntered;
      const ready2 = srv.inject({ method: "GET", url: "/readyz" });

      // While /readyz probe is hanging, POST /v1/kill MUST progress immediately (non-blocking event loop!)
      const killT0 = Date.now();
      const killRes = await srv.inject({
        method: "POST",
        url: "/v1/kill",
        headers: {
          authorization: `Bearer ${TA}`,
          "idempotency-key": "r6-05-concurrent-kill-0001",
        },
      });
      const killElapsed = Date.now() - killT0;
      expect(killRes.status).toBe(202);
      expect(killElapsed, `POST /v1/kill must not block on 5000ms /readyz probe (elapsed=${killElapsed}ms)`).toBeLessThan(
        2_000,
      );

      const [r1, r2] = await Promise.all([ready1, ready2]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r1.json()).toEqual({ ready: true, sandbox: { write_confinement: "none" } });
      expect(r2.json()).toEqual({ ready: true, sandbox: { write_confinement: "none" } });
      expect(probeCalls, "concurrent /readyz calls must deduplicate in-flight probe").toBe(1);
    } finally {
      releaseProbe?.();
      await srv.close();
    }

    // 3. server.close() while default/async /readyz probe is hanging must cancel probe and complete promptly!
    let closeProbeStarted!: () => void;
    const closeProbeEntered = new Promise<void>((r) => {
      closeProbeStarted = r;
    });
    let closeProbeAborted = false;
    const srv2 = createHttpServer({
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
      readinessCheckTimeoutMs: 5_000,
      shutdownTimeoutMs: 400,
      confinementProbe: (signal?: AbortSignal) =>
        new Promise((resolve) => {
          closeProbeStarted();
          const t = setTimeout(() => resolve("none"), 5_000);
          signal?.addEventListener(
            "abort",
            () => {
              closeProbeAborted = true;
              clearTimeout(t);
              resolve("none");
            },
            { once: true },
          );
        }),
    } as Record<string, unknown> as Parameters<typeof createHttpServer>[0]);

    const hangingReady = srv2.inject({ method: "GET", url: "/readyz" }).catch(() => undefined);
    await closeProbeEntered;
    const closeT0 = Date.now();
    await srv2.close();
    const closeElapsed = Date.now() - closeT0;
    await hangingReady;
    expect(closeProbeAborted, "server.close() must abort in-flight confinement probe").toBe(true);
    expect(closeElapsed).toBeLessThan(2_000);
  }, 15_000);

  it("A2-7 (C7-API-11b [global-budget]): POST /v1/kill returns 503 pre-register, 503+kill_id on post-register StoreUnavailable, and 202+kill_id+goal_ids when member fan-out exceeds writeBudgetMs", async () => {
    let mode: "pre_register_timeout" | "post_register_store_fail" | "global_budget_exceeded" = "pre_register_timeout";
    let releaseGlobalFanout: (() => void) | undefined;
    let fanoutSignal: AbortSignal | undefined;
    let fanoutSettled = false;

    const store: GoalEventStorePort = {
      findGoalByExternalRef: async () => null,
      countActiveGoals: async () => 0,
      createGoal: async () => ({ created: true, goal: { id: G1 }, events: [] }),
      getGoal: async () => null,
      readEvents: async () => [],
      requestKill: async (_target, _actor, killId, opts) => {
        if (mode === "pre_register_timeout") {
          await new Promise<void>((r) => setTimeout(r, 250));
          return { goal_ids: [] };
        }
        const persistedMembers = [G1, G2, G3, G4, G5];
        opts.onRegistered?.(killId, persistedMembers);
        if (mode === "post_register_store_fail") {
          const err = new Error("postgres connection reset after registration");
          err.name = "StoreUnavailable";
          throw err;
        }
        // mode === "global_budget_exceeded": registration committed with all 5 goal_ids,
        // member kill transactions continue past HTTP writeBudgetMs!
        fanoutSignal = opts.signal;
        await new Promise<void>((r) => {
          const fallback = setTimeout(r, 5_000);
          releaseGlobalFanout = () => {
            clearTimeout(fallback);
            r();
          };
        });
        fanoutSettled = true;
        return { goal_ids: persistedMembers };
      },
      resumeKill: async () => ({ goal_ids: [] }),
      recordOperatorAction: async () => undefined,
    };

    const goalService = createGoalService({
      store,
      artifactStore: dummyArtifactStore,
      fixtureLoader: emptyFixtureLoader,
      flags: {
        "worker.real": false,
        "sandbox.container": false,
        "review.llm": false,
        "trigger.github": false,
        "workflow.large": false,
        "telemetry.otlp": false,
      },
      knownSecrets: [TO, TA],
      maxActiveGoals: 10,
    });

    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      goalService,
      traceService: dummyTraceService,
      readiness: okReadiness(),
      auditSink: { recordOperatorAction: async () => undefined },
      writeBudgetMs: 70,
      shutdownTimeoutMs: 1_500,
    });

    try {
      // Branch A: pre-registration timeout -> 503 WITHOUT kill_id
      mode = "pre_register_timeout";
      const resA = await srv.inject({
        method: "POST",
        url: "/v1/kill",
        headers: {
          authorization: `Bearer ${TA}`,
          "idempotency-key": "r6-05-kill-branch-a",
        },
      });
      expect(resA.status).toBe(503);
      const bodyA = resA.json() as { error: { code: string; kill_id?: string } };
      expect(bodyA.error.code).toBe("not_ready");
      expect(bodyA.error.kill_id).toBeUndefined();

      // Branch B: post-registration StoreUnavailable -> 503 WITH kill_id
      mode = "post_register_store_fail";
      const resB = await srv.inject({
        method: "POST",
        url: "/v1/kill",
        headers: {
          authorization: `Bearer ${TA}`,
          "idempotency-key": "r6-05-kill-branch-b",
        },
      });
      expect(resB.status).toBe(503);
      const bodyB = resB.json() as { error: { code: string; kill_id?: string } };
      expect(bodyB.error.code).toBe("not_ready");
      expect(bodyB.error.kill_id).toMatch(/^kill-[0-9a-f]{32}$/);

      // Branch C (C7-API-11b [global-budget]): registered with persisted goal_ids, member fan-out exceeds budget
      // -> MUST return 202 with accepted: true, request_id, kill_id, AND full persisted goal_ids while keeping
      //    detached work tracked in inFlightWrites!
      mode = "global_budget_exceeded";
      const t0 = Date.now();
      const resC = await srv.inject({
        method: "POST",
        url: "/v1/kill",
        headers: {
          authorization: `Bearer ${TA}`,
          "idempotency-key": "r6-05-kill-branch-c",
        },
      });
      const elapsedC = Date.now() - t0;
      expect(resC.status, `body=${resC.text}`).toBe(202);
      expect(elapsedC).toBeLessThan(2_000);
      const bodyC = resC.json() as {
        accepted: boolean;
        request_id: string;
        kill_id: string;
        goal_ids: string[];
      };
      expect(bodyC.accepted).toBe(true);
      expect(typeof bodyC.request_id).toBe("string");
      expect(bodyC.kill_id).toMatch(/^kill-[0-9a-f]{32}$/);
      expect(bodyC.goal_ids).toEqual([G1, G2, G3, G4, G5]);
      expect(fanoutSignal?.aborted).toBe(true);
      // Detached member fan-out is STILL running and tracked by server.close()!
      expect(fanoutSettled).toBe(false);
      const closePromise = srv.close();
      await Promise.resolve();
      expect(fanoutSettled, "server.close() must remain pending until detached global kill finishes").toBe(false);
      releaseGlobalFanout?.();
      await closePromise;
      expect(fanoutSettled, "server.close() must wait for detached global kill work in inFlightWrites").toBe(true);
    } finally {
      releaseGlobalFanout?.();
    }
  }, 15_000);

  it("EPERM-free socket harness: ControlHttpServer.attachConnection drives full HTTP parser & socket teardown over duplexPair() with zero listen() calls", async () => {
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
    });

    try {
      const attach = (srv as unknown as { attachConnection?: (sock: unknown) => Promise<void> }).attachConnection;
      expect(typeof attach, "ControlHttpServer must expose attachConnection for EPERM-free socket testing").toBe("function");

      const [clientSock, serverSock] = duplexPair();
      let rawResp = "";
      clientSock.on("data", (chunk: Buffer) => {
        rawResp += chunk.toString("utf8");
      });
      await attach!(serverSock);
      clientSock.write(
        ["GET /healthz HTTP/1.1", "Host: 127.0.0.1:8787", "Connection: close", "", ""].join("\r\n"),
      );
      await new Promise<void>((r) => clientSock.once("end", r));
      expect(rawResp).toContain("HTTP/1.1 200 OK");
      expect(rawResp).toContain('"status":"ok"');
    } finally {
      await srv.close();
    }
  }, 10_000);
});
