// R28-01 Canon TDD (A1 #1 + A2 #1 + A1/A2 Imp #1): kill receipt instance identity MUST come ONLY
// from the HTTP transport response header, verified inside the REAL api-client-factory HTTP adapter:
//  1. a 202 kill receipt with a missing/invalid `x-cimedic-instance-id` header is refused even when
//     the JSON body carries a spoofed `instance_id` — on the initial global kill, on `--resume`,
//     AND on a single-Goal kill (non-zero exit, recovery key preserved, no unverified kill_id);
//  2. a REAL post-registration 503 from the REAL HTTP server carries the resolved instance header,
//     so the REAL CLI persists the registered kill_id and a same-key retry reaches the same stop.
// No ApiClient mock: every case drives `runCli` over real loopback HTTP with the factory adapter.
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stoppedKillEvent } from "../../helpers/c1-kill-envelope.js";
import { REPO_ROOT } from "../../helpers/repo.js";
import {
  createHttpServer,
  deriveRestartStableInstanceId,
  EXIT_CODES,
  listPendingKills,
  runCli,
  savePendingKill,
} from "../../../src/control/index.js";
import type { ControlTraceService, ReadinessChecks } from "../../../src/control/ports/http-deps.js";
import { createGoalService } from "../../../src/orchestration/application/goal-service.js";
import type {
  ArtifactBlobStorePort,
  EventEnvelopeRecord,
  GoalEventStorePort,
  GoalViewRecord,
  TrustedFixtureLoaderPort,
} from "../../../src/orchestration/ports/goal-service-ports.js";
import { bindTestControlServer, isLoopbackBindPermError } from "./loopback-http-helper.js";
import type { HttpFetchLike } from "../../../src/control/index.js";

const OPENAPI_TEXT = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const G1 = "g_01JD00000000000000000000G1";
const G2 = "g_01JD00000000000000000000G2";
const TA = "admin-token-0123456789abcdef01234567890";
const TO = "operator-token-0123456789abcdef01234567";
const INST_RAW = "inst-r28-01-raw";
const KILL_A = "kill-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function makeIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (s: string) => {
        stdout += s;
      },
      stderr: (s: string) => {
        stderr += s;
      },
      isTTY: false,
    },
    out: () => stdout,
    err: () => stderr,
  };
}

interface RawReply {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

function injectRawFetch(handler: (method: string, path: string) => RawReply): HttpFetchLike {
  return async (input, init) => {
    const u = new URL(String(input));
    const reply = handler((init?.method ?? "GET").toUpperCase(), u.pathname);
    const headers = { "content-type": "application/json", ...(reply.headers ?? {}) };
    const text = JSON.stringify(reply.body ?? {});
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      headers: {
        get(name: string): string | null {
          const value = headers[name.toLowerCase()];
          return value ?? null;
        },
      },
      async text(): Promise<string> {
        return text;
      },
    };
  };
}

async function startRawBackend(
  handler: (method: string, path: string) => RawReply,
): Promise<{ url: string; fetchImpl?: HttpFetchLike; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const reply = handler(req.method ?? "GET", u.pathname);
    res.writeHead(reply.status, {
      "content-type": "application/json",
      ...(reply.headers ?? {}),
    });
    res.end(JSON.stringify(reply.body ?? {}));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
  } catch (err) {
    server.close();
    if (!isLoopbackBindPermError(err)) throw err;
    return {
      url: "http://127.0.0.1:9",
      fetchImpl: injectRawFetch(handler),
      close: async () => undefined,
    };
  }
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const HEALTHZ: RawReply = {
  status: 200,
  headers: { "x-cimedic-instance-id": INST_RAW },
  body: { status: "ok" },
};

function globalKillReceiptReply(instanceHeader?: string): RawReply {
  return {
    status: 202,
    ...(instanceHeader !== undefined ? { headers: { "x-cimedic-instance-id": instanceHeader } } : {}),
    // Body-spoofed instance_id: the closed C1 KillAllAccepted body has no such field; the transport
    // header is the ONLY acceptable identity source.
    body: {
      accepted: true,
      request_id: "r_r2801",
      kill_id: KILL_A,
      goal_ids: [],
      instance_id: INST_RAW,
    },
  };
}

function stoppedEvent(gid: string): Record<string, unknown> {
  return stoppedKillEvent(gid);
}

describe("R28-01 strict HTTP transport instance identity (real HTTP adapter, no ApiClient mock)", () => {
  it("A1 #1: initial kill --all refuses a headerless 202 with body-spoofed instance_id and empty members (key preserved)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r28-01-initial-"));
    const backend = await startRawBackend((method, path) => {
      if (method === "GET" && path === "/healthz") return HEALTHZ;
      if (method === "POST" && path === "/v1/kill") return globalKillReceiptReply();
      return { status: 404, body: { error: { code: "not_found", message: "nf", request_id: "r_nf" } } };
    });
    try {
      const { io, err } = makeIo();
      const code = await runCli(["kill", "--all"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: backend.url, CIMEDIC_TOKEN_ADMIN: TA },
        cwd: dataDir,
        io,
        fetchImpl: backend.fetchImpl,
        killConfirmTimeoutMs: 200,
        pollIntervalMs: 5,
      });
      expect(code, `headerless body-spoofed 202 must fail closed; stderr=${err()}`).not.toBe(EXIT_CODES.SUCCESS);
      const pending = listPendingKills(dataDir);
      expect(pending, "recovery key MUST be preserved").toHaveLength(1);
      expect(pending[0]!.instance_id).toBe(INST_RAW);
      expect(pending[0]!.kill_id, "unverified body instance_id must not confirm a stop").toBeUndefined();
    } finally {
      await backend.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A2 #1: initial kill --all refuses an INVALID instance header even when the body spoofs a valid instance_id", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r28-01-invalid-"));
    const backend = await startRawBackend((method, path) => {
      if (method === "GET" && path === "/healthz") return HEALTHZ;
      if (method === "POST" && path === "/v1/kill") return globalKillReceiptReply("bad instance!");
      return { status: 404, body: { error: { code: "not_found", message: "nf", request_id: "r_nf" } } };
    });
    try {
      const { io, err } = makeIo();
      const code = await runCli(["kill", "--all"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: backend.url, CIMEDIC_TOKEN_ADMIN: TA },
        cwd: dataDir,
        io,
        fetchImpl: backend.fetchImpl,
        killConfirmTimeoutMs: 200,
        pollIntervalMs: 5,
      });
      expect(code, `invalid-header 202 must fail closed; stderr=${err()}`).not.toBe(EXIT_CODES.SUCCESS);
      const pending = listPendingKills(dataDir);
      expect(pending, "recovery key MUST be preserved").toHaveLength(1);
      expect(pending[0]!.kill_id).toBeUndefined();
    } finally {
      await backend.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A1 #1: resume refuses a headerless body-spoofed 202 with empty members (record, kill_id and member set retained)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r28-01-resume-"));
    const key = "cli-kill-all-r2801-resume";
    const backend = await startRawBackend((method, path) => {
      if (method === "GET" && path === "/healthz") return HEALTHZ;
      if (method === "POST" && path === "/v1/kill") return globalKillReceiptReply();
      return { status: 404, body: { error: { code: "not_found", message: "nf", request_id: "r_nf" } } };
    });
    try {
      savePendingKill(dataDir, {
        idempotency_key: key,
        scope: "global",
        actor_role: "admin",
        api_url: backend.url,
        instance_id: INST_RAW,
        kill_id: KILL_A,
      });
      const { io, err } = makeIo();
      const code = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: backend.url, CIMEDIC_TOKEN_ADMIN: TA },
        cwd: dataDir,
        io,
        fetchImpl: backend.fetchImpl,
        killConfirmTimeoutMs: 200,
        pollIntervalMs: 5,
      });
      expect(code, `headerless body-spoofed 202 on resume must fail closed; stderr=${err()}`).not.toBe(
        EXIT_CODES.SUCCESS,
      );
      const pending = listPendingKills(dataDir);
      expect(pending, "recovery key MUST be preserved").toHaveLength(1);
      expect(pending[0]!.kill_id, "recorded kill_id must survive a refused receipt").toBe(KILL_A);
      expect(pending[0]!.goal_ids, "empty spoofed receipt must not overwrite the member set").toBeUndefined();
    } finally {
      await backend.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A2 #1: single-Goal kill refuses a headerless body-spoofed 202 even with fully confirming reads (key preserved)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r28-01-single-"));
    const backend = await startRawBackend((method, path) => {
      if (method === "GET" && path === "/healthz") return HEALTHZ;
      if (method === "POST" && path === `/v1/goals/${G1}/kill`) {
        return {
          status: 202,
          body: { accepted: true, request_id: "r_r2801", kill_id: KILL_A, instance_id: INST_RAW },
        };
      }
      if (method === "GET" && path === `/v1/goals/${G1}/events`) {
        return {
          status: 200,
          headers: { "x-cimedic-instance-id": INST_RAW },
          body: { events: [stoppedEvent(G1)], next_after: null },
        };
      }
      if (method === "GET" && path === `/v1/goals/${G1}`) {
        return {
          status: 200,
          headers: { "x-cimedic-instance-id": INST_RAW },
          body: { id: G1, state: "stopped", last_seq: 1 },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: "nf", request_id: "r_nf" } } };
    });
    try {
      const { io, err } = makeIo();
      const code = await runCli(["kill", G1], {
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_API_URL: backend.url,
          CIMEDIC_TOKEN_ADMIN: TA,
          CIMEDIC_TOKEN_OPERATOR: TO,
        },
        cwd: dataDir,
        io,
        fetchImpl: backend.fetchImpl,
        killConfirmTimeoutMs: 200,
        pollIntervalMs: 5,
      });
      expect(code, `headerless single-Goal receipt must fail closed; stderr=${err()}`).not.toBe(EXIT_CODES.SUCCESS);
      const pending = listPendingKills(dataDir);
      expect(pending, "recovery key MUST be preserved").toHaveLength(1);
      expect(pending[0]!.instance_id).toBe(INST_RAW);
      expect(pending[0]!.kill_id, "unverified body instance_id must not persist a kill_id").toBeUndefined();
    } finally {
      await backend.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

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
  const make = () => ({
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => make(),
  });
  return make();
}

const dummyTraceService: ControlTraceService = { getTrace: async () => null };
const emptyFixtureLoader: TrustedFixtureLoaderPort = { loadForTarget: () => null };

describe("R28-01 real post-registration 503 carries instance identity for same-key retry (Imp #1)", () => {
  it("A1/A2 Imp #1: real server 503 after registration persists kill_id via the real HTTP adapter; same-key resume confirms", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r28-01-503-retry-"));
    let registeredId: string | null = null;
    let behavior: "fail_after_register" | "ok" = "fail_after_register";
    const requestKillIds: string[] = [];

    const store: GoalEventStorePort = {
      findGoalByExternalRef: async () => null,
      countActiveGoals: async () => 0,
      createGoal: async () => {
        throw new Error("unused");
      },
      getGoal: async (id) => ({ id, state: "stopped", last_seq: 1 }) as unknown as GoalViewRecord,
      readEvents: async (goalId) => [stoppedEvent(goalId)] as unknown as EventEnvelopeRecord[],
      requestKill: async (target, _actor, kId, opts) => {
        if (target !== "*") throw new Error("unexpected single-goal kill in this test");
        requestKillIds.push(kId);
        opts.onRegistered?.(kId, [G1, G2]);
        registeredId = kId;
        if (behavior === "fail_after_register") {
          throw new Error("member processing boom");
        }
        return { goal_ids: [G1, G2] };
      },
      resumeKill: async () => ({ goal_ids: [G1, G2] }),
      recordOperatorAction: async () => undefined,
    };
    const artifactStore: ArtifactBlobStorePort = {
      putBlob: async () => ({ sha256: "b".repeat(64), bytes: 0 }),
      getArtifact: async () => null,
    };
    const goalService = createGoalService({
      store,
      artifactStore,
      fixtureLoader: emptyFixtureLoader,
      flags: {
        "worker.real": false,
        "sandbox.container": false,
        "review.llm": false,
        "trigger.github": false,
        "workflow.large": false,
        "telemetry.otlp": false,
      },
      knownSecrets: [TA],
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
      maxActiveGoals: 5,
    });
    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: "viewer-token-0123456789abcdef0123456789", operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      goalService,
      traceService: dummyTraceService,
      readiness: okReadiness(),
      auditSink: { recordOperatorAction: async () => undefined },
      writeBudgetMs: 2_000,
      storeIdentity: "r28-01-store",
    });
    const bound = await bindTestControlServer(srv, 18971);
    const inst = deriveRestartStableInstanceId("r28-01-store");
    try {
      const first = makeIo();
      const code1 = await runCli(["kill", "--all"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: bound.baseUrl, CIMEDIC_TOKEN_ADMIN: TA },
        cwd: dataDir,
        io: first.io,
        fetchImpl: bound.fetchImpl,
        killConfirmTimeoutMs: 500,
        pollIntervalMs: 5,
      });
      expect(code1, `post-registration 503 must exit non-zero; stderr=${first.err()}`).not.toBe(EXIT_CODES.SUCCESS);
      expect(registeredId).toMatch(/^kill-[0-9a-f]{32}$/);
      const pending = listPendingKills(dataDir);
      expect(pending).toHaveLength(1);
      expect(pending[0]!.instance_id).toBe(inst);
      expect(
        pending[0]!.kill_id,
        "real post-registration 503 with resolved instance header MUST persist the registered kill_id",
      ).toBe(registeredId);

      // Same-key retry: the resume POST reuses the recorded Idempotency-Key and reaches the SAME
      // durable stop, then confirms cleanup over real HTTP and removes the recovery key.
      behavior = "ok";
      const second = makeIo();
      const code2 = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: bound.baseUrl, CIMEDIC_TOKEN_ADMIN: TA },
        cwd: dataDir,
        io: second.io,
        fetchImpl: bound.fetchImpl,
        killConfirmTimeoutMs: 2_000,
        pollIntervalMs: 5,
      });
      expect(code2, `same-key resume must confirm; stderr=${second.err()}`).toBe(EXIT_CODES.SUCCESS);
      expect(listPendingKills(dataDir)).toHaveLength(0);
      expect(requestKillIds.length).toBeGreaterThanOrEqual(2);
      expect(requestKillIds.every((id) => id === registeredId), "same key MUST reach the same kill_id").toBe(true);
    } finally {
      await bound.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});
