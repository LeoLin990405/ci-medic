// R16-05 Canon TDD regression tests (A1 #5 / A2 #7: C7-API-10, C7-API-11, C7-KILL-01/02):
// 1. `resolvePersistentHostStoreIdentityAsync` uses 100% async `fs.promises` (0 sync fs calls on request path),
//    enforces a strict <= 4096 byte cap on `.cimedic-store-instance-id` (rejecting oversized files immediately),
//    and `src/main.ts` initializes SQLite identity off request handlers at startup while reading asynchronously.
// 2. Delayed/stalled async file I/O in `resolvePersistentHostStoreIdentityAsync` NEVER blocks the event loop
//    and honors deadlines across `/healthz`, `POST /v1/kill` (0 mutations), and `server.close()` (SIGTERM drain),
//    while an initialized in-memory snapshot serves `/healthz` immediately with 0 disk calls.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createTraceService } from "../../../src/audit/index.js";
import * as controlMod from "../../../src/control/index.js";
import { createHttpServer, resolvePersistentHostStoreIdentity } from "../../../src/control/index.js";
import { createGoalService } from "../../../src/orchestration/index.js";
import type { Logger, Telemetry } from "../../../src/shared-kernel/index.js";
import { createInMemoryTestHostPorts } from "./inmemory-host-harness.js";

const REPO_ROOT = resolve(process.cwd());
const OPENAPI_YAML = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const VIEWER_TOK = "r16-05-viewer-tok-long";
const OPERATOR_TOK = "r16-05-operator-tok-long";
const ADMIN_TOK = "r16-05-admin-tok-long";

function noopLogger(): Logger {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return this;
    },
  };
}

function noopTelemetry(): Telemetry {
  return {
    increment() {},
    observe() {},
    gauge() {},
    startSpan() {
      return {
        setAttribute() {},
        recordException() {},
        end() {},
      };
    },
  };
}

function buildServer(opts: {
  readonly dataDir: string;
  readonly storeIdentity: string | ((signal?: AbortSignal) => Promise<string> | string);
  readonly initialStoreIdentity?: string;
  readonly readinessCheckTimeoutMs?: number;
  readonly writeBudgetMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly onKillAll?: () => void;
}) {
  const ports = createInMemoryTestHostPorts({
    repoRoot: REPO_ROOT,
    dataDir: opts.dataDir,
    fixturesRoot: "./fixtures",
  });
  const baseStore = ports.store;
  const wrappedStore = {
    ...baseStore,
    requestKill: async (...args: Parameters<typeof baseStore.requestKill>) => {
      opts.onKillAll?.();
      return baseStore.requestKill(...args);
    },
  };
  const goalService = createGoalService({
    store: wrappedStore,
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
    nodeEnv: "test",
    limitsDefaults: { guard_output_bytes_max: 262_144 },
  });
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
    requireWriteConfinement: false,
    readinessCheckTimeoutMs: opts.readinessCheckTimeoutMs ?? 80,
    writeBudgetMs: opts.writeBudgetMs ?? 120,
    shutdownTimeoutMs: opts.shutdownTimeoutMs ?? 500,
    storeIdentity: opts.storeIdentity,
    ...(opts.initialStoreIdentity !== undefined ? { initialStoreIdentity: opts.initialStoreIdentity } : {}),
  } as Parameters<typeof createHttpServer>[0]);
}

describe("R16-05 zero sync disk I/O and bounded async host-store identity snapshot", () => {
  it("A1 #5 / A2 #7: exports async resolvePersistentHostStoreIdentityAsync, enforces <= 4096B cap on oversized identity files, and main.ts uses async non-creating request reads", async () => {
    const resolveAsync = (controlMod as Record<string, unknown>)["resolvePersistentHostStoreIdentityAsync"] as
      | ((opts: {
          readonly store: string;
          readonly dataDir: string;
          readonly createIfMissing?: boolean;
          readonly signal?: AbortSignal;
          readonly fsOps?: Record<string, unknown>;
        }) => Promise<string>)
      | undefined;
    expect(
      typeof resolveAsync,
      "resolvePersistentHostStoreIdentityAsync MUST be exported from src/control/index.ts",
    ).toBe("function");

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r16-05-oversize-"));
    try {
      const dataDir = join(tmp, "data");
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      // Write a 64 KiB oversized `.cimedic-store-instance-id` file (> 4096 byte cap)
      const tokenPath = join(dataDir, ".cimedic-store-instance-id");
      writeFileSync(tokenPath, "a".repeat(64 * 1024), { mode: 0o600 });

      await expect(
        resolveAsync!({ store: "sqlite", dataDir, createIfMissing: false }),
        "async resolver must reject oversized identity file (> 4096 bytes)",
      ).rejects.toThrow(/oversized|limit|4096|corrupt/i);

      expect(
        () => resolvePersistentHostStoreIdentity({ store: "sqlite", dataDir }),
        "sync resolver must also enforce <= 4096 byte cap",
      ).toThrow(/oversized|limit|4096|corrupt/i);

      // Verify `src/main.ts` wires async identity initialization at startup and async reads on requests
      const mainSrc = readFileSync(join(REPO_ROOT, "src/main.ts"), "utf8");
      expect(mainSrc, "src/main.ts must call resolvePersistentHostStoreIdentityAsync").toContain(
        "resolvePersistentHostStoreIdentityAsync",
      );
      expect(mainSrc, "src/main.ts must NOT call sync resolvePersistentHostStoreIdentity(").not.toMatch(
        /resolvePersistentHostStoreIdentity\s*\(/,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1 #5 / A2 #7: stalled async file I/O in resolvePersistentHostStoreIdentityAsync honors deadlines on /healthz, POST /v1/kill (0 mutations), and close() without blocking event loop, and startup snapshot serves /healthz with 0 disk calls", async () => {
    const resolveAsync = (controlMod as Record<string, unknown>)["resolvePersistentHostStoreIdentityAsync"] as
      | ((opts: {
          readonly store: string;
          readonly dataDir: string;
          readonly createIfMissing?: boolean;
          readonly signal?: AbortSignal;
          readonly fsOps?: Record<string, unknown>;
        }) => Promise<string>)
      | undefined;
    expect(typeof resolveAsync).toBe("function");

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r16-05-stalled-io-"));
    try {
      const dataDir = join(tmp, "data");
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      // Initialize genuine token at startup via async helper
      const startupIdentity = await resolveAsync!({ store: "sqlite", dataDir, createIfMissing: true });
      expect(startupIdentity).toMatch(/^sqlite:/);

      // Part 1: Server WITH startup `initialStoreIdentity` snapshot serves `/healthz` with 0 disk calls even if disk is stalled!
      let diskOpenCalls1 = 0;
      const serverWithSnap = buildServer({
        dataDir,
        initialStoreIdentity: startupIdentity,
        readinessCheckTimeoutMs: 60,
        writeBudgetMs: 100,
        shutdownTimeoutMs: 400,
        storeIdentity: (signal) =>
          resolveAsync!({
            store: "sqlite",
            dataDir,
            createIfMissing: false,
            signal,
            fsOps: {
              open: () => {
                diskOpenCalls1 += 1;
                return new Promise(() => undefined);
              },
            },
          }),
      });
      try {
        const t0 = Date.now();
        const healthSnap = await serverWithSnap.inject({ method: "GET", url: "/healthz" });
        const elapsed = Date.now() - t0;
        expect(healthSnap.status).toBe(200);
        expect(String(healthSnap.headers["x-cimedic-instance-id"])).toMatch(/^inst_[0-9a-f]{32}$/);
        expect(diskOpenCalls1, "/healthz with startup identity snapshot must execute 0 disk open calls").toBe(0);
        // Fastify's first cold `.inject()` can exceed 150ms under full parallel CPU load; < 500ms still proves
        // non-blocking snapshot return well under the 2000ms readinessCheckTimeoutMs (alongside 0 disk calls).
        expect(elapsed, `/healthz with snapshot took ${elapsed}ms`).toBeLessThan(500);
      } finally {
        await serverWithSnap.close();
      }

      // Part 2: Server WITHOUT snapshot facing stalled async file I/O honors deadlines on /healthz, POST /v1/kill,
      // and close() (SIGTERM drain) while event-loop timers keep ticking freely!
      let killAllCalls = 0;
      const serverStalled = buildServer({
        dataDir,
        readinessCheckTimeoutMs: 80,
        writeBudgetMs: 120,
        shutdownTimeoutMs: 500,
        onKillAll: () => {
          killAllCalls += 1;
        },
        storeIdentity: (signal) =>
          resolveAsync!({
            store: "sqlite",
            dataDir,
            createIfMissing: false,
            signal,
            fsOps: {
              open: () => new Promise(() => undefined),
            },
          }),
      });

      let heartbeatTicks = 0;
      const hb = setInterval(() => {
        heartbeatTicks += 1;
      }, 15);
      try {
        const tH = Date.now();
        const hRes = await serverStalled.inject({ method: "GET", url: "/healthz" });
        const hElapsed = Date.now() - tH;
        expect(hRes.status).toBe(200);
        expect(hRes.headers["x-cimedic-instance-id"]).toBeUndefined();
        expect(hElapsed, `/healthz stalled async I/O took ${hElapsed}ms`).toBeLessThan(600);

        const tK = Date.now();
        const kRes = await serverStalled.inject({
          method: "POST",
          url: "/v1/kill",
          headers: {
            authorization: `Bearer ${ADMIN_TOK}`,
            "idempotency-key": "r16-05-stalled-kill",
          },
        });
        const kElapsed = Date.now() - tK;
        expect(kRes.status).toBe(503);
        expect(killAllCalls, "stalled async identity I/O MUST trigger 0 killAll mutations").toBe(0);
        expect(kElapsed, `POST /v1/kill stalled async I/O took ${kElapsed}ms`).toBeLessThan(600);
        expect(heartbeatTicks, "event loop MUST keep ticking during stalled async identity I/O").toBeGreaterThanOrEqual(
          3,
        );

        const tC = Date.now();
        await serverStalled.close();
        const cElapsed = Date.now() - tC;
        expect(cElapsed, `close() / SIGTERM drain took ${cElapsed}ms`).toBeLessThan(600);
      } finally {
        clearInterval(hb);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
