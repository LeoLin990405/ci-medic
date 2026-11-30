// R15-01 regression tests (A1 #2, #3; A2 #2, #3):
// 1. Rejected/unmatched/closing HTTP requests (bad Host 403, unmatched 404, unauth 401, RBAC 403, closing 503)
//    execute ZERO storeIdentity / filesystem calls.
// 2. Hung dynamic storeIdentity is strictly bounded on /healthz (200 without instance header), bounded inside
//    trackDetachedWrite on POST /v1/kill & POST /v1/goals/:id/kill (503, 0 kill mutations), and never stalls close().
// 3. host-store.ts opens `.cimedic-store-instance-id` with O_NONBLOCK | O_NOFOLLOW (FIFO & symlink rejected immediately
//    without blocking) and rejects store !== "sqlite" with 0 local file creation; src/main.ts never falls back to local
//    token + DATABASE_URL for non-sqlite stores.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createHttpServer,
  resolvePersistentHostStoreIdentity,
  type ControlHttpServer,
} from "../../../src/control/index.js";
import { createGoalService } from "../../../src/orchestration/index.js";
import { createTraceService } from "../../../src/audit/index.js";
import { createInMemoryTestHostPorts } from "./inmemory-host-harness.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const OPENAPI_YAML = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const VIEWER_TOK = "tok-viewer-r15-01";
const OPERATOR_TOK = "tok-operator-r15-01";
const ADMIN_TOK = "tok-admin-r15-01";
const VALID_GOAL_ID = "g_01J00000000000000000000001";

function noopLogger() {
  const log = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => log,
  };
  return log;
}

function noopTelemetry() {
  return {
    startSpan: () => ({
      setAttr: () => undefined,
      recordError: () => undefined,
      end: () => undefined,
    }),
    counter: () => ({ inc: () => undefined }),
    histogram: () => ({ record: () => undefined }),
  };
}

function buildTestServer(opts: {
  readonly dataDir: string;
  readonly storeIdentity: () => Promise<string> | string;
  readonly readinessCheckTimeoutMs?: number;
  readonly writeBudgetMs?: number;
  readonly readTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly onKillGoal?: () => void;
  readonly onKillAll?: () => void;
  readonly onGetGoalHold?: () => Promise<void>;
}): ControlHttpServer {
  const ports = createInMemoryTestHostPorts({
    repoRoot: REPO_ROOT,
    dataDir: opts.dataDir,
    fixturesRoot: "./fixtures",
  });
  const baseGoalService = createGoalService({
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
    knownSecrets: [VIEWER_TOK, OPERATOR_TOK, ADMIN_TOK],
    maxActiveGoals: 10,
  });
  const goalService = {
    ...baseGoalService,
    async getGoal(goalId: string, signal?: AbortSignal) {
      if (opts.onGetGoalHold) {
        await opts.onGetGoalHold();
      }
      return baseGoalService.getGoal(goalId, signal);
    },
    async killGoal(input: Parameters<typeof baseGoalService.killGoal>[0]) {
      opts.onKillGoal?.();
      return baseGoalService.killGoal(input);
    },
    async killAll(input: Parameters<typeof baseGoalService.killAll>[0]) {
      opts.onKillAll?.();
      return baseGoalService.killAll(input);
    },
  };
  const traceService = createTraceService({
    reader: ports.eventReader,
    clock: { now: () => new Date().toISOString() },
  });
  return createHttpServer({
    openApiYaml: OPENAPI_YAML,
    tokens: { viewer: VIEWER_TOK, operator: OPERATOR_TOK, admin: ADMIN_TOK },
    knownSecrets: [VIEWER_TOK, OPERATOR_TOK, ADMIN_TOK],
    allowNonLoopback: false,
    logger: noopLogger(),
    telemetry: noopTelemetry(),
    goalService,
    traceService,
    readiness: ports.readiness,
    auditSink: ports.auditSink,
    writeConfinement: "seatbelt",
    storeIdentity: opts.storeIdentity,
    tenantId: "tenant-r15",
    ...(opts.readinessCheckTimeoutMs !== undefined ? { readinessCheckTimeoutMs: opts.readinessCheckTimeoutMs } : {}),
    ...(opts.writeBudgetMs !== undefined ? { writeBudgetMs: opts.writeBudgetMs } : {}),
    ...(opts.readTimeoutMs !== undefined ? { readTimeoutMs: opts.readTimeoutMs } : {}),
    ...(opts.shutdownTimeoutMs !== undefined ? { shutdownTimeoutMs: opts.shutdownTimeoutMs } : {}),
  });
}

describe("R15-01 HTTP host-store zero unauth I/O, bounded kill resolution, O_NONBLOCK, and strict non-sqlite", () => {
  it("A1 #2 / A2 #2: bad Host 403, unmatched 404, unauth 401, RBAC 403, and closing 503 execute 0 storeIdentity calls", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r15-01-zero-io-"));
    let identityCalls = 0;
    let releaseClosingHold: (() => void) | null = null;
    let holdActive = false;

    const server = buildTestServer({
      dataDir: tmp,
      shutdownTimeoutMs: 2_000,
      storeIdentity: () => {
        identityCalls += 1;
        return "sqlite:test-store-r15-01";
      },
      onGetGoalHold: async () => {
        if (!holdActive) return;
        await new Promise<void>((r) => {
          releaseClosingHold = r;
        });
      },
    });

    try {
      // 1. Bad Host on /healthz -> 403, 0 storeIdentity calls
      const badHostHealth = await server.inject({
        method: "GET",
        url: "/healthz",
        headers: { host: "evil.example:8787" },
      });
      expect(badHostHealth.status).toBe(403);
      expect(identityCalls, "bad Host on /healthz must execute 0 storeIdentity calls").toBe(0);

      // 2. Bad Host on POST /v1/kill -> 403, 0 storeIdentity calls
      const badHostKill = await server.inject({
        method: "POST",
        url: "/v1/kill",
        headers: {
          host: "evil.example:8787",
          authorization: `Bearer ${ADMIN_TOK}`,
          "idempotency-key": "r15-01-bad-host-key",
        },
      });
      expect(badHostKill.status).toBe(403);
      expect(identityCalls, "bad Host on POST /v1/kill must execute 0 storeIdentity calls").toBe(0);

      // 3. Unmatched path -> 404, 0 storeIdentity calls
      const notFound = await server.inject({
        method: "GET",
        url: "/v1/does-not-exist",
      });
      expect(notFound.status).toBe(404);
      expect(identityCalls, "unmatched 404 must execute 0 storeIdentity calls").toBe(0);

      // 4. Unauthenticated GET /v1/goals/:id and POST /v1/kill -> 401, 0 storeIdentity calls
      const unauthGet = await server.inject({
        method: "GET",
        url: `/v1/goals/${VALID_GOAL_ID}`,
      });
      expect(unauthGet.status).toBe(401);
      const unauthKill = await server.inject({
        method: "POST",
        url: "/v1/kill",
        headers: { "idempotency-key": "r15-01-unauth-key" },
      });
      expect(unauthKill.status).toBe(401);
      expect(identityCalls, "unauthenticated 401 responses must execute 0 storeIdentity calls").toBe(0);

      // 5. Forbidden RBAC (operator calling admin-only POST /v1/kill) -> 403, 0 storeIdentity calls
      const rbacKill = await server.inject({
        method: "POST",
        url: "/v1/kill",
        headers: {
          authorization: `Bearer ${OPERATOR_TOK}`,
          "idempotency-key": "r15-01-rbac-key",
        },
      });
      expect(rbacKill.status).toBe(403);
      expect(identityCalls, "RBAC 403 rejection must execute 0 storeIdentity calls").toBe(0);

      // 6. Valid loopback /healthz DOES resolve and emit x-cimedic-instance-id
      const okHealth = await server.inject({ method: "GET", url: "/healthz" });
      expect(okHealth.status).toBe(200);
      expect(String(okHealth.headers["x-cimedic-instance-id"])).toMatch(/^inst_[0-9a-f]{32}$/);
      expect(identityCalls).toBe(1);

      // 7. Closing 503 rejects authenticated POST /v1/kill with 0 new storeIdentity calls
      holdActive = true;
      const inFlightRead = server.inject({
        method: "GET",
        url: `/v1/goals/${VALID_GOAL_ID}`,
        headers: { authorization: `Bearer ${VIEWER_TOK}` },
      });
      // Wait briefly for inFlightRead to enter onGetGoalHold
      await new Promise((r) => setTimeout(r, 30));
      const callsBeforeClosing = identityCalls;
      const closePromise = server.close();
      const closingKill = await server.inject({
        method: "POST",
        url: "/v1/kill",
        headers: {
          authorization: `Bearer ${ADMIN_TOK}`,
          "idempotency-key": "r15-01-closing-key",
        },
      });
      expect(closingKill.status).toBe(503);
      expect(identityCalls, "closing 503 rejection must execute 0 storeIdentity calls").toBe(callsBeforeClosing);

      holdActive = false;
      releaseClosingHold?.();
      await inFlightRead;
      await closePromise;
    } finally {
      holdActive = false;
      releaseClosingHold?.();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1 #2 / A2 #2: hung storeIdentity is bounded on /healthz, bounded inside trackDetachedWrite on kill routes (0 mutations), and never stalls close()", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r15-01-hung-id-"));
    let killGoalCalls = 0;
    let killAllCalls = 0;
    const server = buildTestServer({
      dataDir: tmp,
      readinessCheckTimeoutMs: 80,
      writeBudgetMs: 120,
      readTimeoutMs: 120,
      shutdownTimeoutMs: 600,
      storeIdentity: () => new Promise<string>(() => undefined),
      onKillGoal: () => {
        killGoalCalls += 1;
      },
      onKillAll: () => {
        killAllCalls += 1;
      },
    });

    try {
      const tHealthStart = Date.now();
      const health = await server.inject({ method: "GET", url: "/healthz" });
      const healthElapsed = Date.now() - tHealthStart;
      expect(health.status).toBe(200);
      expect(health.headers["x-cimedic-instance-id"]).toBeUndefined();
      expect(healthElapsed, `/healthz took ${healthElapsed}ms on hung storeIdentity`).toBeLessThan(800);

      const tKillAllStart = Date.now();
      const killAllRes = await server.inject({
        method: "POST",
        url: "/v1/kill",
        headers: {
          authorization: `Bearer ${ADMIN_TOK}`,
          "idempotency-key": "r15-01-hung-kill-all",
        },
      });
      const killAllElapsed = Date.now() - tKillAllStart;
      expect(killAllRes.status).toBe(503);
      expect(killAllCalls, "hung storeIdentity must not invoke killAll").toBe(0);
      expect(killAllElapsed, `POST /v1/kill took ${killAllElapsed}ms on hung storeIdentity`).toBeLessThan(800);

      const tKillGoalStart = Date.now();
      const killGoalRes = await server.inject({
        method: "POST",
        url: `/v1/goals/${VALID_GOAL_ID}/kill`,
        headers: {
          authorization: `Bearer ${OPERATOR_TOK}`,
          "idempotency-key": "r15-01-hung-kill-goal",
        },
      });
      const killGoalElapsed = Date.now() - tKillGoalStart;
      expect(killGoalRes.status).toBe(503);
      expect(killGoalCalls, "hung storeIdentity must not invoke killGoal").toBe(0);
      expect(killGoalElapsed, `POST /v1/goals/:id/kill took ${killGoalElapsed}ms on hung storeIdentity`).toBeLessThan(
        800,
      );

      // close() must drain cleanly without hanging on abandoned storeIdentity promises!
      await expect(server.close()).resolves.toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1 #2, #3 / A2 #2, #3: host-store.ts opens token file with O_NONBLOCK | O_NOFOLLOW (rejects FIFO/symlink non-blockingly) and rejects non-sqlite fallback", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r15-01-host-store-"));
    try {
      // 1. Source guard: host-store.ts openSync uses O_NONBLOCK alongside O_NOFOLLOW
      const hostStoreSrc = readFileSync(join(REPO_ROOT, "src/control/adapters/http/host-store.ts"), "utf8");
      expect(hostStoreSrc).toContain("O_NONBLOCK");
      expect(hostStoreSrc).toContain("O_NOFOLLOW");

      // 2. Non-sqlite store MUST fail closed without creating any local token file in dataDir!
      const pgDataDir = join(tmp, "pg-data");
      mkdirSync(pgDataDir, { recursive: true, mode: 0o700 });
      expect(() =>
        resolvePersistentHostStoreIdentity({
          store: "postgres",
          dataDir: pgDataDir,
          dbUrl: "postgres://user:pass@127.0.0.1:5432/cimedic",
        }),
      ).toThrow(/sqlite|getInstanceId|postgres/i);
      expect(
        existsSync(join(pgDataDir, ".cimedic-store-instance-id")),
        "non-sqlite store must NOT create local .cimedic-store-instance-id file",
      ).toBe(false);

      // 3. Verify src/main.ts refuses local file + DATABASE_URL fallback when config.store !== "sqlite"
      const mainSrc = readFileSync(join(REPO_ROOT, "src/main.ts"), "utf8");
      expect(mainSrc).not.toContain('env["DATABASE_URL"]');
      expect(mainSrc).toContain('config.store !== "sqlite"');

      // 4. Symlink `.cimedic-store-instance-id` rejected immediately
      const symDir = join(tmp, "sym-data");
      mkdirSync(symDir, { recursive: true, mode: 0o700 });
      const realTarget = join(tmp, "real-token.txt");
      writeFileSync(realTarget, `${"a".repeat(64)}\n`, { mode: 0o600 });
      symlinkSync(realTarget, join(symDir, ".cimedic-store-instance-id"));
      expect(() => resolvePersistentHostStoreIdentity({ store: "sqlite", dataDir: symDir })).toThrow();

      // 5. FIFO `.cimedic-store-instance-id` rejected immediately without blocking!
      const fifoDir = join(tmp, "fifo-data");
      mkdirSync(fifoDir, { recursive: true, mode: 0o700 });
      const fifoPath = join(fifoDir, ".cimedic-store-instance-id");
      const mk = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
      if (mk.status === 0) {
        const t0 = Date.now();
        expect(() => resolvePersistentHostStoreIdentity({ store: "sqlite", dataDir: fifoDir })).toThrow();
        expect(Date.now() - t0, "FIFO open must fail non-blockingly").toBeLessThan(1_000);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
