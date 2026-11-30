// R11-02 / R12-01 TDD regression tests (Auditor 2 #1, #6, #8; Auditor 1 C1, C6: Proposal §Control, Design §5.6, D-5, C7-API-09/11/13, C7-KILL-01):
// 1. Real `src/main.ts` host composition root emits C1 "config" log, binds HTTP listener, fails closed in default
//    mode (`/healthz` 200, `/readyz` 503 with db/scheduler false, store-backed reads 503), and exits 0 on SIGTERM.
//    (Falls back transparently to in-process `server.inject` ONLY if loopback bind fails with EPERM/EACCES.)
// 2. Clean test-harness HTTP composition (`createHttpServer` + `createGoalService` + `inmemory-host-harness.ts`,
//    NEVER an unregistered env var in `src/main.ts`) starts a trusted `shop/off-by-one` Goal ACTIVE (`state: "classify"`),
//    serves CLI `kill <id>` writing `operator.kill` + `goal.stopped` correlated to `kill_id` + audit row, and drains
//    an in-flight slow HTTP request across `server.close()`.
// 3. Authoritative DB-clock transport (`Q-C7-DB-CLOCK`): `GET /v1/goals/{id}/events` keeps JSON body strictly
//    OpenAPI `EventPage` (`{ events, next_after }`) while sending `x-cimedic-db-now-ms` header from `store.serverNowMs()`;
//    real `HttpApiClient` + `followGoal` drains historical terminal Goals immediately on restart, propagates DB clock
//    on empty incremental polls, and ignores skewed/jumping client wall clocks.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { createTraceService } from "../../../src/audit/index.js";
import {
  ApiClientFactory,
  createFailClosedHostPorts,
  createHttpServer,
  EXIT_CODES,
  followGoal,
  runCli,
  type ControlLogger,
  type ControlTelemetry,
  type ReadinessChecks,
} from "../../../src/control/index.js";
import { createGoalService, type GoalEventStorePort } from "../../../src/orchestration/index.js";
import { createInMemoryTestHostPorts } from "./inmemory-host-harness.js";
import { bindTestControlServer, tryAllocateLoopbackPort } from "./loopback-http-helper.js";

const REPO_ROOT = resolve(process.cwd());
const OPENAPI_YAML = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const SHOP_OFF_BY_ONE_COMMIT = "d4ebec1ec6f7ea39eb68f8075baf2d6af1890667";

const VIEWER_TOK = "viewer_r11_02_token_0123456789abcdef012345";
const OPERATOR_TOK = "operator_r11_02_token_0123456789abcdef0123";
const ADMIN_TOK = "admin_r11_02_token_0123456789abcdef0123456";
const VALID_GOAL_ID = "g_01JD000000000000000000R2G1";
const TASK_ID = "t_01JD000000000000000000R2T1";

function writeMinimalScript(dir: string): string {
  const scriptPath = join(dir, "script.json");
  writeFileSync(
    scriptPath,
    JSON.stringify(
      {
        script_version: 1,
        phases: {
          classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "test" } }] }] }],
          dispatch: [{ attempt: 1, steps: [{ tool_calls: [{ name: "stop", arguments: { reason_code: "policy_denied", summary: "s" } }] }] }],
          finalize: [{ steps: [{ tool_calls: [{ name: "finish", arguments: { outcome: "fixed", summary: "ok", evidence: [] } }] }] }],
        },
      },
      null,
      2,
    ),
  );
  return scriptPath;
}

function baseMainEnv(dir: string, port: number, extra: Record<string, string> = {}): Record<string, string> {
  const scriptPath = writeMinimalScript(dir);
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    DATABASE_URL: "postgres://app:dbpass_r11_02_0123456789abcdef@127.0.0.1:1/cimedic",
    CIMEDIC_LLM_PROVIDER: "scripted",
    CIMEDIC_SCRIPT_PATH: scriptPath,
    CIMEDIC_DATA_DIR: dataDir,
    CIMEDIC_API_BIND: "127.0.0.1",
    CIMEDIC_API_PORT: String(port),
    CIMEDIC_API_URL: `http://127.0.0.1:${port}`,
    CIMEDIC_TOKEN_VIEWER: VIEWER_TOK,
    CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK,
    CIMEDIC_TOKEN_ADMIN: ADMIN_TOK,
    ...extra,
  };
}

function spawnMain(env: Record<string, string>): {
  readonly child: ChildProcess;
  readonly getStdout: () => string;
  readonly getStderr: () => string;
  readonly waitConfigLine: () => Promise<string>;
  readonly waitExit: (timeoutMs?: number) => Promise<{ code: number | null; signal: string | null }>;
} {
  const child = spawn(process.execPath, [join(REPO_ROOT, "src/main.ts")], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let configResolve: ((line: string) => void) | null = null;
  let configReject: ((err: Error) => void) | null = null;
  let configLine: string | null = null;

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
    if (configLine === null) {
      for (const line of stdout.split("\n")) {
        if (/"msg"\s*:\s*"config"/.test(line)) {
          configLine = line;
          configResolve?.(line);
          configResolve = null;
          configReject = null;
          break;
        }
      }
    }
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const exitPromise = new Promise<{ code: number | null; signal: string | null }>((resolveExit) => {
    child.once("exit", (code, signal) => {
      if (configReject) {
        configReject(new Error(`main exited early code=${String(code)} signal=${String(signal)} stderr=${stderr}`));
        configResolve = null;
        configReject = null;
      }
      resolveExit({ code, signal });
    });
  });

  return {
    child,
    getStdout: () => stdout,
    getStderr: () => stderr,
    waitConfigLine: () => {
      if (configLine !== null) return Promise.resolve(configLine);
      return new Promise<string>((res, rej) => {
        configResolve = res;
        configReject = rej;
        setTimeout(() => {
          if (configReject) {
            configReject(new Error(`timed out waiting for config line; stdout=${stdout} stderr=${stderr}`));
            configResolve = null;
            configReject = null;
          }
        }, 8_000);
      });
    },
    waitExit: async (timeoutMs = 8_000) => {
      const timer = new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error(`main did not exit within ${timeoutMs}ms; stderr=${stderr}`)), timeoutMs),
      );
      return Promise.race([exitPromise, timer]);
    },
  };
}

async function waitForHealthz(baseUrl: string, timeoutMs = 4_000): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`, { redirect: "manual" });
      if (res.status === 200) return res;
      lastErr = new Error(`unexpected /healthz status ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`HTTP listener did not become reachable at ${baseUrl}/healthz: ${String(lastErr)}`);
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

function allReadyChecks(): ReadinessChecks {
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

describe("R11-02 src/main.ts HTTP control-plane wiring and DB-clock header transport", () => {
  it("A2 #1: default src/main.ts emits config log, opens HTTP listener (/healthz 200), fails closed on /readyz (503) & store reads (503), and exits 0 on SIGTERM", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r11-02-default-main-"));
    const port = await tryAllocateLoopbackPort();

    if (port !== null) {
      const baseUrl = `http://127.0.0.1:${port}`;
      const proc = spawnMain(baseMainEnv(tmp, port));

      try {
        const cfgLine = await proc.waitConfigLine();
        expect(JSON.parse(cfgLine)).toMatchObject({ msg: "config" });

        const healthRes = await waitForHealthz(baseUrl);
        expect(healthRes.status).toBe(200);

        const readyRes = await fetch(`${baseUrl}/readyz`, { redirect: "manual" });
        expect(readyRes.status).toBe(503);
        const readyJson = (await readyRes.json()) as { ready?: boolean; failing?: string[] };
        expect(readyJson.ready).toBe(false);
        expect(readyJson.failing).toContain("db");
        expect(readyJson.failing).toContain("scheduler");

        const goalRes = await fetch(`${baseUrl}/v1/goals/${VALID_GOAL_ID}`, {
          headers: { authorization: `Bearer ${VIEWER_TOK}` },
          redirect: "manual",
        });
        expect(goalRes.status).toBe(503);

        proc.child.kill("SIGTERM");
        const exited = await proc.waitExit();
        expect(exited.code, `stderr=${proc.getStderr()}`).toBe(0);
      } finally {
        if (proc.child.exitCode === null) proc.child.kill("SIGKILL");
        rmSync(tmp, { recursive: true, force: true });
      }
      return;
    }

    // Fallback ONLY when restricted audit sandbox blocks 127.0.0.1 bind (EPERM/EACCES):
    // still verify fail-closed host ports (/healthz 200, /readyz 503 db+scheduler, store reads 503) via inject.
    try {
      const ports = createFailClosedHostPorts();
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
      });
      try {
        const health = await server.inject({ method: "GET", url: "/healthz" });
        expect(health.status).toBe(200);
        const ready = await server.inject({ method: "GET", url: "/readyz" });
        expect(ready.status).toBe(503);
        const readyJson = ready.json() as { ready?: boolean; failing?: string[] };
        expect(readyJson.ready).toBe(false);
        expect(readyJson.failing).toContain("db");
        expect(readyJson.failing).toContain("scheduler");
        const goal = await server.inject({
          method: "GET",
          url: `/v1/goals/${VALID_GOAL_ID}`,
          headers: { authorization: `Bearer ${VIEWER_TOK}` },
        });
        expect(goal.status).toBe(503);
      } finally {
        await server.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A2 #1 / R12-01: test-harness HTTP server serves active shop/off-by-one Goal submit + CLI kill 202 (correlated kill_id + audit row) and drains an in-flight slow HTTP request across server.close()", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r11-02-inmem-harness-"));
    const hostDataDir = join(tmp, "host-data");
    const cliDataDir = join(tmp, "cli-data");
    mkdirSync(hostDataDir, { recursive: true, mode: 0o700 });
    mkdirSync(cliDataDir, { recursive: true, mode: 0o700 });

    const ports = createInMemoryTestHostPorts({
      repoRoot: REPO_ROOT,
      dataDir: hostDataDir,
      fixturesRoot: "./fixtures",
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
    });

    const bound = await bindTestControlServer(server, 18791);
    try {
      const healthRes = await bound.fetchImpl(`${bound.baseUrl}/healthz`, { redirect: "manual" });
      expect(healthRes.status).toBe(200);

      const reqFile = join(tmp, "submit.json");
      writeFileSync(
        reqFile,
        JSON.stringify({
          idempotency_key: "r11-02-submit-0001",
          body: {
            trigger: "manual",
            objective: "R11-02 active fixture submit and kill verification",
            target: {
              kind: "local-fixture",
              fixture: "shop",
              scenario: "off-by-one",
              base_commit: SHOP_OFF_BY_ONE_COMMIT,
              allowed_scope: ["src/**"],
            },
            acceptance: { command_id: "test" },
            evidence_inline: [{ kind: "ci_log", content: "FAIL tests/cart.test.mjs" }],
          },
        }),
      );

      const apiClient = ApiClientFactory.create("http", {
        baseUrl: bound.baseUrl,
        fetchImpl: bound.fetchImpl,
      }).port;

      const ioSub = makeIo();
      const subCode = await runCli(["goal", "submit", "--request-file", reqFile], {
        env: {
          CIMEDIC_API_URL: bound.baseUrl,
          CIMEDIC_DATA_DIR: cliDataDir,
          CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK,
        },
        cwd: tmp,
        io: ioSub.io,
        apiClient,
      });
      expect(subCode, `stdout=${ioSub.stdout} stderr=${ioSub.stderr}`).toBe(EXIT_CODES.SUCCESS);
      const goalIdMatch = /g_[0-9A-HJKMNP-TV-Z]{26}/.exec(ioSub.stdout);
      expect(goalIdMatch, `expected goal_id in stdout=${ioSub.stdout}`).not.toBeNull();
      const goalId = goalIdMatch![0];

      // Goal MUST start ACTIVE (`classify`, NOT stopped as `external`!)
      const beforeKill = ports.getGoalRecord(goalId);
      expect(beforeKill?.goal["state"]).toBe("classify");

      // Kill that ACTIVE goal via real CLI (202 -> confirmed)
      const ioKill = makeIo();
      const killCode = await runCli(["kill", goalId], {
        env: {
          CIMEDIC_API_URL: bound.baseUrl,
          CIMEDIC_DATA_DIR: cliDataDir,
          CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK,
        },
        cwd: tmp,
        io: ioKill.io,
        apiClient,
        pollIntervalMs: 30,
        killConfirmTimeoutMs: 4_000,
      });
      expect(killCode, `stdout=${ioKill.stdout} stderr=${ioKill.stderr}`).toBe(EXIT_CODES.SUCCESS);

      const afterKill = ports.getGoalRecord(goalId)!;
      expect(afterKill.goal["state"]).toBe("stopped");
      expect(afterKill.goal["stop_reason"]).toBe("kill_switch");
      const killEv = afterKill.events.find((e) => e["type"] === "operator.kill");
      const stopEv = afterKill.events.find((e) => e["type"] === "goal.stopped");
      expect(killEv).toBeDefined();
      expect(stopEv).toBeDefined();
      const killId = String((killEv!["payload"] as Record<string, unknown>)["kill_id"] ?? "");
      expect(killId).toMatch(/^kill-[0-9a-f]{32}$/);
      expect(stopEv!["causation_id"]).toBe(killEv!["id"]);
      expect(
        ports.auditRecords.some(
          (a) => a.action === "kill_goal" && a.target === goalId && (a.detail as Record<string, unknown> | undefined)?.["kill_id"] === killId,
        ),
      ).toBe(true);

      // Start a slow in-flight GET /v1/goals/<id>, then call server.close() while in flight -> drains 200!
      ports.setReadDelayMs(300);
      const inFlightReq = bound.fetchImpl(`${bound.baseUrl}/v1/goals/${goalId}`, {
        headers: { authorization: `Bearer ${VIEWER_TOK}` },
        redirect: "manual",
      });
      await new Promise((r) => setTimeout(r, 50));
      const closeP = bound.close();
      const slowRes = await inFlightReq;
      expect(slowRes.status, "in-flight HTTP request MUST drain and complete 200 across close()").toBe(200);
      const slowBody = (await slowRes.json()) as Record<string, unknown>;
      expect(slowBody["id"]).toBe(goalId);
      await closeP;
    } finally {
      await bound.close().catch(() => undefined);
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("A1 C6 / A2 #8 (Q-C7-DB-CLOCK): GET /v1/goals/{id}/events preserves strict OpenAPI EventPage body while transporting authoritative DB clock via x-cimedic-db-now-ms header", async () => {
    const t0Ms = Date.parse("2026-11-28T10:00:00.000Z");
    const tTermIso = new Date(t0Ms + 1_000).toISOString();
    let dbClockMs = t0Ms + 60_000; // 59s past terminal -> historical terminal goal

    const goalEvents: Record<string, unknown>[] = [
      {
        goal_id: VALID_GOAL_ID,
        goal_seq: 1,
        type: "outbox.enqueued",
        ts: new Date(t0Ms).toISOString(),
        task_id: TASK_ID,
        payload: { kind: "start_worker", task_id: TASK_ID },
      },
      {
        goal_id: VALID_GOAL_ID,
        goal_seq: 2,
        type: "goal.stopped",
        ts: tTermIso,
        task_id: null,
        payload: { reason: "kill_switch" },
      },
    ];

    const store: GoalEventStorePort = {
      findGoalByExternalRef: async () => null,
      countActiveGoals: async () => 0,
      createGoal: async () => {
        throw new Error("unused");
      },
      getGoal: async (id) => (id === VALID_GOAL_ID ? { id, state: "stopped" } : null),
      readEvents: async (id, afterSeq, limit) => {
        if (id !== VALID_GOAL_ID) return [];
        return goalEvents.filter((e) => Number(e["goal_seq"]) > afterSeq).slice(0, limit);
      },
      serverNowMs: async () => dbClockMs,
      requestKill: async () => ({ goal_ids: [] }),
      resumeKill: async () => ({ goal_ids: [] }),
      recordOperatorAction: async () => undefined,
    };

    const goalService = createGoalService({
      store,
      artifactStore: {
        putBlob: async () => ({ sha256: "0".repeat(64), bytes: 0 }),
        getArtifact: async () => null,
      },
      fixtureLoader: { loadForTarget: () => null },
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
    });

    const server = createHttpServer({
      openApiYaml: OPENAPI_YAML,
      tokens: { viewer: VIEWER_TOK, operator: OPERATOR_TOK, admin: ADMIN_TOK },
      allowNonLoopback: false,
      logger: noopLogger(),
      telemetry: noopTelemetry(),
      goalService,
      traceService: { getTrace: async () => null },
      readiness: allReadyChecks(),
      auditSink: { recordOperatorAction: async () => undefined },
      requireWriteConfinement: false,
    });

    const bound = await bindTestControlServer(server, 18792);
    try {
      // 1. Verify EventPage body strictly validates against frozen OpenAPI schema AND carries x-cimedic-db-now-ms header
      const openApi = parseYaml(OPENAPI_YAML) as { components: { schemas: { EventPage: Record<string, unknown> } } };
      const ajv = new Ajv2020({ allErrors: true, strict: false });
      const validateEventPage = ajv.compile(openApi.components.schemas.EventPage);

      const rawRes = await bound.fetchImpl(`${bound.baseUrl}/v1/goals/${VALID_GOAL_ID}/events?after=0&limit=100`, {
        headers: { authorization: `Bearer ${VIEWER_TOK}` },
        redirect: "manual",
      });
      expect(rawRes.status).toBe(200);
      expect(rawRes.headers.get("x-cimedic-db-now-ms")).toBe(String(dbClockMs));
      const rawBody = (await rawRes.json()) as Record<string, unknown>;
      expect(validateEventPage(rawBody), JSON.stringify(validateEventPage.errors)).toBe(true);
      expect(Object.keys(rawBody).sort()).toEqual(["events", "next_after"]);

      // 2. Historical terminal restart: real HttpApiClient + followGoal drains immediately on poll 1 with 0 sleeps,
      //    even when client clock is skewed -3 hours behind!
      const client = ApiClientFactory.create("http", { baseUrl: bound.baseUrl, fetchImpl: bound.fetchImpl }).port;
      let histSleeps = 0;
      const histRes = await followGoal({
        goalId: VALID_GOAL_ID,
        fetchPage: async (after, limit, sig) => {
          const p = await client.getGoalEvents(VALID_GOAL_ID, { after, limit, ...(sig ? { signal: sig } : {}) }, VIEWER_TOK);
          return {
            events: [...p.events],
            next_after: p.next_after,
            ...(p.server_now_ms !== undefined ? { server_now_ms: p.server_now_ms } : {}),
          };
        },
        onEvent: () => undefined,
        pollIntervalMs: 50,
        drainTimeoutMs: 5_000,
        nowMs: () => t0Ms - 3 * 3_600_000,
        sleep: async () => {
          histSleeps += 1;
        },
      });
      expect(histRes.terminal?.state).toBe("stopped");
      expect(histSleeps, "historical terminal goal (>5s before DB clock) MUST drain immediately with 0 sleeps").toBe(0);

      // 3. Empty incremental polls carry x-cimedic-db-now-ms AND skewed/jumping client wall clock (+4h + +60s jump)
      //    does NOT cause premature drain while DB clock is still < 5s past terminal!
      const pollDbClocks = [t0Ms + 2_000, t0Ms + 3_500, t0Ms + 6_500];
      let pollIdx = 0;
      let clientClockMs = t0Ms + 4 * 3_600_000;
      let emptyIncrementalPollsWithHeader = 0;
      let liveSleeps = 0;

      const liveRes = await followGoal({
        goalId: VALID_GOAL_ID,
        fetchPage: async (after, limit, sig) => {
          dbClockMs = pollDbClocks[Math.min(pollIdx, pollDbClocks.length - 1)]!;
          pollIdx += 1;
          const p = await client.getGoalEvents(VALID_GOAL_ID, { after, limit, ...(sig ? { signal: sig } : {}) }, VIEWER_TOK);
          if (p.events.length === 0 && p.server_now_ms === dbClockMs) {
            emptyIncrementalPollsWithHeader += 1;
          }
          return {
            events: [...p.events],
            next_after: p.next_after,
            ...(p.server_now_ms !== undefined ? { server_now_ms: p.server_now_ms } : {}),
          };
        },
        onEvent: () => undefined,
        pollIntervalMs: 10,
        drainTimeoutMs: 5_000,
        nowMs: () => clientClockMs,
        sleep: async () => {
          liveSleeps += 1;
          // Jump client wall clock forward by +60s between polls to prove DB clock (not client clock) governs drain!
          clientClockMs += 60_000;
        },
      });
      expect(liveRes.terminal?.state).toBe("stopped");
      expect(pollIdx, "must wait for DB clock >= terminal.ts + 5s despite +60s client clock jump").toBe(3);
      expect(liveSleeps).toBe(2);
      expect(emptyIncrementalPollsWithHeader, "empty incremental polls MUST carry x-cimedic-db-now-ms header").toBe(2);
    } finally {
      await bound.close();
    }
  }, 15_000);
});
