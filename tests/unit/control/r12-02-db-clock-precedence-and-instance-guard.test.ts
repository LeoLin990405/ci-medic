// R12-02 Canon TDD regression tests (Auditor 2 #4, Imp #2; Auditor 1 Imp #2: C7-API-09, C7-KILL-02/03):
// 1. Authoritative DB clock precedence: `x-cimedic-db-now-ms` response header overrides conflicting JSON
//    `server_now_ms`; missing DB clock header treats DB clock as unknown and NEVER prematurely closes
//    post-kill drain on client wall clock; empty incremental pages carry authoritative DB clock header.
// 2. Same-address backend identity guard on `kill --resume`:
//    - Server emits `x-cimedic-instance-id` on responses and rejects `x-cimedic-expect-instance-id`
//      mismatch on `POST /v1/goals/:id/kill` and `POST /v1/kill` with `409 Conflict` + 0 store mutations.
//    - CLI captures `x-cimedic-instance-id` before initial kill registration and verifies it via non-mutating
//      check + `x-cimedic-expect-instance-id` on `kill --resume` so swapping the backend at the EXACT SAME
//      `host:port` (with identical credentials & tenant) sends ZERO mutating kills to the new instance and
//      retains the pending kill record cleanly.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createTraceService } from "../../../src/audit/index.js";
import {
  ApiClientFactory,
  createHttpServer,
  EXIT_CODES,
  followGoal,
  listPendingKills,
  runCli,
  type ControlHttpServer,
  type ControlLogger,
  type ControlTelemetry,
  type HttpFetchLike,
} from "../../../src/control/index.js";
import { createGoalService } from "../../../src/orchestration/index.js";
import { createInMemoryTestHostPorts } from "./inmemory-host-harness.js";
import { createInjectFetch } from "./loopback-http-helper.js";

const REPO_ROOT = resolve(process.cwd());
const OPENAPI_YAML = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const SHOP_OFF_BY_ONE_COMMIT = "d4ebec1ec6f7ea39eb68f8075baf2d6af1890667";

const VIEWER_TOK = "viewer_r12_02_token_0123456789abcdef012345";
const OPERATOR_TOK = "operator_r12_02_token_0123456789abcdef0123";
const ADMIN_TOK = "admin_r12_02_token_0123456789abcdef0123456";
const G1 = "g_01JD0000000000000000R1202A";
const T1 = "t_01JD0000000000000000R1202T";

function noopLogger(): ControlLogger {
  const self: ControlLogger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => self,
  };
  return self;
}

function noopTelemetry(): ControlTelemetry {
  return {
    startSpan: () => ({ setAttr: () => undefined, recordError: () => undefined, end: () => undefined }),
    counter: () => ({ inc: () => undefined }),
    histogram: () => ({ observe: () => undefined }),
  };
}

function makeIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (c: string) => {
        stdout += c;
      },
      stderr: (c: string) => {
        stderr += c;
      },
      isTTY: false,
    },
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

function buildBackend(opts: { readonly dir: string; readonly instanceId: string }) {
  mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
  const ports = createInMemoryTestHostPorts({
    repoRoot: REPO_ROOT,
    dataDir: opts.dir,
    fixturesRoot: "./fixtures",
    instanceId: opts.instanceId,
  });
  const goalService = createGoalService({
    store: ports.store,
    artifactStore: ports.artifactStore,
    fixtureLoader: ports.fixtureLoader,
    flags: {
      "worker.real": false,
      "sandbox.container": false,
      "review.llm": false,
      "trigger.github": false,
      "workflow.large": false,
      "telemetry.otlp": false,
    },
    knownSecrets: [],
    maxActiveGoals: 5,
    nodeEnv: "test",
    limitsDefaults: { guard_output_bytes_max: 262_144 },
  });
  const traceService = createTraceService({
    reader: ports.eventReader,
    clock: { now: () => new Date().toISOString() },
  });
  const server = createHttpServer({
    openApiYaml: OPENAPI_YAML,
    tokens: { viewer: VIEWER_TOK, operator: OPERATOR_TOK, admin: ADMIN_TOK },
    allowNonLoopback: false,
    logger: noopLogger(),
    telemetry: noopTelemetry(),
    goalService,
    traceService,
    readiness: ports.readiness,
    auditSink: ports.auditSink,
    requireWriteConfinement: false,
    instanceId: opts.instanceId,
  } as Parameters<typeof createHttpServer>[0] & { instanceId?: string });
  return { ports, server };
}

describe("R12-02 DB-clock header precedence and same-address backend identity guard on kill --resume", () => {
  it("A1 Imp #2 / A2 Imp #2: x-cimedic-db-now-ms header overrides conflicting JSON server_now_ms, and missing DB clock never closes drain early on client wall clock", async () => {
    const t0Ms = Date.parse("2026-11-28T10:00:00.000Z");
    const tTermIso = new Date(t0Ms + 1_000).toISOString();
    const events = [
      {
        goal_id: G1,
        goal_seq: 1,
        type: "outbox.enqueued",
        ts: new Date(t0Ms).toISOString(),
        task_id: T1,
        payload: { kind: "start_worker", task_id: T1 },
      },
      {
        goal_id: G1,
        goal_seq: 2,
        type: "goal.stopped",
        ts: tTermIso,
        task_id: null,
        payload: { reason: "kill_switch", summary: "killed", side_effects: [] },
      },
    ];

    // 1. Header vs body conflict: authoritative header MUST win over conflicting JSON server_now_ms!
    const conflictingClient = ApiClientFactory.create("http", {
      baseUrl: "http://127.0.0.1:18891",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: {
          get(name: string) {
            return name.toLowerCase() === "x-cimedic-db-now-ms" ? String(t0Ms + 90_000) : null;
          },
        },
        text: async () => JSON.stringify({ events, next_after: null, server_now_ms: t0Ms + 1_500 }),
      }),
    }).port;
    const conflictPage = await conflictingClient.getGoalEvents(G1, { after: 0, limit: 100 }, VIEWER_TOK);
    expect(
      conflictPage.server_now_ms,
      "x-cimedic-db-now-ms header MUST override conflicting JSON server_now_ms",
    ).toBe(t0Ms + 90_000);

    // 2. Missing header + missing JSON server_now_ms: client wall clock advancing +60s MUST NOT close drain early!
    let clientNow = t0Ms;
    let polls = 0;
    const missingHeaderClient = ApiClientFactory.create("http", {
      baseUrl: "http://127.0.0.1:18891",
      fetchImpl: async (url) => {
        polls += 1;
        const after = Number(new URL(url).searchParams.get("after") ?? "0");
        const slice = events.filter((e) => e.goal_seq > after);
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ events: slice, next_after: null }),
        };
      },
    }).port;

    const missingRes = await followGoal({
      goalId: G1,
      fetchPage: async (after, limit) => {
        const p = await missingHeaderClient.getGoalEvents(G1, { after, limit }, VIEWER_TOK);
        return {
          events: [...p.events],
          next_after: p.next_after,
          ...(p.server_now_ms !== undefined ? { server_now_ms: p.server_now_ms } : {}),
        };
      },
      onEvent: () => undefined,
      pollIntervalMs: 1_000,
      drainTimeoutMs: 5_000,
      waitTimeoutMs: 15_000,
      nowMs: () => clientNow,
      sleep: async () => {
        // Advance client clock by +6s per poll (> 5s drainTimeoutMs) — MUST NOT close drain without DB clock!
        clientNow += 6_000;
      },
    });
    expect(missingRes.timedOut, "without authoritative DB clock, client wall clock MUST NOT declare drain complete").toBe(
      true,
    );
    expect(polls).toBeGreaterThanOrEqual(3);

    // 3. Empty incremental page delivering authoritative x-cimedic-db-now-ms >= terminal + 5s DOES drain cleanly!
    let emptyPolls = 0;
    const emptyIncClient = ApiClientFactory.create("http", {
      baseUrl: "http://127.0.0.1:18891",
      fetchImpl: async (url) => {
        emptyPolls += 1;
        const after = Number(new URL(url).searchParams.get("after") ?? "0");
        const slice = events.filter((e) => e.goal_seq > after);
        const hdrNow = emptyPolls === 1 ? null : String(t0Ms + 7_000);
        return {
          ok: true,
          status: 200,
          headers: {
            get(name: string) {
              return name.toLowerCase() === "x-cimedic-db-now-ms" ? hdrNow : null;
            },
          },
          text: async () => JSON.stringify({ events: slice, next_after: null }),
        };
      },
    }).port;

    const drainedRes = await followGoal({
      goalId: G1,
      fetchPage: async (after, limit) => {
        const p = await emptyIncClient.getGoalEvents(G1, { after, limit }, VIEWER_TOK);
        return {
          events: [...p.events],
          next_after: p.next_after,
          ...(p.server_now_ms !== undefined ? { server_now_ms: p.server_now_ms } : {}),
        };
      },
      onEvent: () => undefined,
      pollIntervalMs: 10,
      drainTimeoutMs: 5_000,
      nowMs: () => t0Ms,
      sleep: async () => undefined,
    });
    expect(drainedRes.timedOut).toBe(false);
    expect(drainedRes.terminal?.state).toBe("stopped");
    expect(emptyPolls).toBe(2);
  });

  it("A2 #4: same-address backend replacement blocks kill --resume (0 mutating kills on new backend, 409 on mismatched x-cimedic-expect-instance-id, pending record retained)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r12-02-same-addr-swap-"));
    const sharedOrigin = "http://127.0.0.1:18890";
    const backendA = buildBackend({ dir: join(tmp, "store-a"), instanceId: "inst-alpha-001" });
    const backendB = buildBackend({ dir: join(tmp, "store-b"), instanceId: "inst-beta-002" });
    const cliDataDir = join(tmp, "cli-data");
    mkdirSync(cliDataDir, { recursive: true, mode: 0o700 });

    try {
      // Dynamic same-address router: same host:port, same tokens, same tenant!
      let activeBackend: ControlHttpServer = backendA.server;
      let dropNextKillPost = false;
      const backendBMutatingCalls: string[] = [];

      const routedFetch: HttpFetchLike = async (url, init) => {
        const u = new URL(url);
        const method = (init?.method ?? "GET").toUpperCase();
        if (dropNextKillPost && method === "POST" && u.pathname === "/v1/kill") {
          dropNextKillPost = false;
          throw new TypeError("simulated network disconnect before receipt");
        }
        if (activeBackend === backendB.server && method === "POST" && u.pathname.includes("/kill")) {
          backendBMutatingCalls.push(`${method} ${u.pathname}`);
        }
        const map = new Map<string, ControlHttpServer>([[sharedOrigin, activeBackend]]);
        return createInjectFetch(map)(url, init);
      };

      const apiClient = ApiClientFactory.create("http", {
        baseUrl: sharedOrigin,
        fetchImpl: routedFetch,
        retryDelaysMs: [],
      }).port;

      // Seed active Goal A on Backend A and active Goal B on Backend B
      const reqA = join(tmp, "req-a.json");
      writeFileSync(
        reqA,
        JSON.stringify({
          idempotency_key: "r12-02-goal-a-0001",
          body: {
            trigger: "manual",
            objective: "Active Goal on Backend A",
            target: {
              kind: "local-fixture",
              fixture: "shop",
              scenario: "off-by-one",
              base_commit: SHOP_OFF_BY_ONE_COMMIT,
              allowed_scope: ["src/**"],
            },
            acceptance: { command_id: "test" },
            evidence_inline: [{ kind: "ci_log", content: "FAIL A" }],
          },
        }),
      );
      const reqB = join(tmp, "req-b.json");
      writeFileSync(
        reqB,
        JSON.stringify({
          idempotency_key: "r12-02-goal-b-0001",
          body: {
            trigger: "manual",
            objective: "Active Goal on Backend B",
            target: {
              kind: "local-fixture",
              fixture: "shop",
              scenario: "off-by-one",
              base_commit: SHOP_OFF_BY_ONE_COMMIT,
              allowed_scope: ["src/**"],
            },
            acceptance: { command_id: "test" },
            evidence_inline: [{ kind: "ci_log", content: "FAIL B" }],
          },
        }),
      );

      activeBackend = backendA.server;
      const subA = makeIo();
      expect(
        await runCli(["goal", "submit", "--request-file", reqA], {
          env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
          cwd: tmp,
          io: subA.io,
          apiClient,
        }),
      ).toBe(EXIT_CODES.SUCCESS);
      const goalA = /g_[0-9A-HJKMNP-TV-Z]{26}/.exec(subA.stdout)![0];
      expect(backendA.ports.getGoalRecord(goalA)?.goal["state"]).toBe("classify");

      activeBackend = backendB.server;
      const subB = makeIo();
      expect(
        await runCli(["goal", "submit", "--request-file", reqB], {
          env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
          cwd: tmp,
          io: subB.io,
          apiClient,
        }),
      ).toBe(EXIT_CODES.SUCCESS);
      const goalB = /g_[0-9A-HJKMNP-TV-Z]{26}/.exec(subB.stdout)![0];
      expect(backendB.ports.getGoalRecord(goalB)?.goal["state"]).toBe("classify");

      // 1. Verify server emits x-cimedic-instance-id on /healthz and enforces x-cimedic-expect-instance-id (409 + 0 mutations)!
      const hA = await backendA.server.inject({ method: "GET", url: "/healthz" });
      expect(hA.headers["x-cimedic-instance-id"]).toBe("inst-alpha-001");
      const hB = await backendB.server.inject({ method: "GET", url: "/healthz" });
      expect(hB.headers["x-cimedic-instance-id"]).toBe("inst-beta-002");

      const directMismatchAll = await backendB.server.inject({
        method: "POST",
        url: "/v1/kill",
        headers: {
          authorization: `Bearer ${ADMIN_TOK}`,
          "idempotency-key": "r12-02-direct-mismatch-all",
          "x-cimedic-expect-instance-id": "inst-alpha-001",
        },
      });
      expect(directMismatchAll.status, "mismatched x-cimedic-expect-instance-id on /v1/kill MUST return 409").toBe(409);
      expect(backendB.ports.getGoalRecord(goalB)?.goal["state"], "Goal B MUST stay active after 409 mismatch").toBe(
        "classify",
      );

      const directMismatchOne = await backendB.server.inject({
        method: "POST",
        url: `/v1/goals/${goalB}/kill`,
        headers: {
          authorization: `Bearer ${OPERATOR_TOK}`,
          "idempotency-key": "r12-02-direct-mismatch-one",
          "x-cimedic-expect-instance-id": "inst-alpha-001",
        },
      });
      expect(directMismatchOne.status, "mismatched x-cimedic-expect-instance-id on /v1/goals/:id/kill MUST return 409").toBe(
        409,
      );
      expect(backendB.ports.getGoalRecord(goalB)?.goal["state"]).toBe("classify");

      // 2. Initiate `kill --all` against Backend A, dropping network BEFORE receipt arrives (unreceipted pending record!).
      activeBackend = backendA.server;
      dropNextKillPost = true;
      const ioInit = makeIo();
      const initCode = await runCli(["kill", "--all"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioInit.io,
        apiClient,
      });
      expect(initCode).not.toBe(EXIT_CODES.SUCCESS);
      const pendingAfterDrop = listPendingKills(cliDataDir);
      expect(pendingAfterDrop).toHaveLength(1);
      expect(pendingAfterDrop[0]!.kill_id).toBeUndefined();
      expect((pendingAfterDrop[0] as unknown as Record<string, unknown>)["instance_id"]).toBe("inst-alpha-001");

      // 3. Replace backend at the EXACT SAME host:port (`sharedOrigin`) with Backend B (same tokens, same tenant!).
      activeBackend = backendB.server;
      const ioWrongResume = makeIo();
      const wrongCode = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioWrongResume.io,
        apiClient,
      });
      expect(wrongCode, `stderr=${ioWrongResume.stderr}`).not.toBe(EXIT_CODES.SUCCESS);
      expect(backendBMutatingCalls, "replaced backend B MUST receive ZERO mutating kill POSTs").toEqual([]);
      expect(backendB.ports.getGoalRecord(goalB)?.goal["state"], "Goal B on replaced backend MUST stay ACTIVE").toBe(
        "classify",
      );
      expect(listPendingKills(cliDataDir), "pending record MUST be retained after same-address mismatch").toHaveLength(1);

      // 4. Restore Backend A at `sharedOrigin` -> `kill --resume` now succeeds, stops Goal A, and clears pending record!
      activeBackend = backendA.server;
      const ioOkResume = makeIo();
      const okCode = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioOkResume.io,
        apiClient,
        pollIntervalMs: 20,
        killConfirmTimeoutMs: 4_000,
      });
      expect(okCode, `stdout=${ioOkResume.stdout} stderr=${ioOkResume.stderr}`).toBe(EXIT_CODES.SUCCESS);
      expect(backendA.ports.getGoalRecord(goalA)?.goal["state"]).toBe("stopped");
      expect(backendB.ports.getGoalRecord(goalB)?.goal["state"]).toBe("classify");
      expect(listPendingKills(cliDataDir)).toHaveLength(0);
    } finally {
      await backendA.server.close();
      await backendB.server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
