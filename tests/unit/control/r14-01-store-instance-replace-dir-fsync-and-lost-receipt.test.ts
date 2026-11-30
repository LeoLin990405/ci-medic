// R14-01 Canon TDD regression tests (Auditor 1 #5, #6, Imp #1; Auditor 2 #2, #3, Imp #1, #2):
// 1. Replace-sensitive persistent store instance identity:
//    - `resolvePersistentHostStoreIdentity` persists `<dataDir>/.cimedic-store-instance-id` and includes SQLite
//      file `(dev, ino)` so restarting over the SAME intact store yields the exact same identity, while wiping/
//      recreating `dataDir` OR replacing the SQLite file at the exact same path yields a brand-new identity.
//    - Dynamic `storeIdentity: () => string | Promise<string>` (backed by `store.getInstanceId`) resolves live
//      store identity on every request AND enforces server-side `x-cimedic-expect-instance-id` (409 on mismatch).
//    - Real post-register lost-receipt HTTP test (`POST /v1/kill` reaches `goalService` and registers `kill_id` +
//      `goal_ids`, then drops connection BEFORE client receives 202):
//      (a) Restart server over the SAME store at the SAME URL -> `kill --resume` sends the SAME idempotency_key,
//          recovers original `kill_id` + `goal_ids`, confirms, and clears pending record (exit 0).
//      (b) Replace store at the EXACT SAME `dataDir` path & HTTP URL -> `kill --resume` detects mismatch and sends
//          ZERO POST requests (retaining pending record and leaving new store's active Goal untouched).
// 2. Full directory `fsync` before `kill` POST:
//    - Newly created `cli` and `pending-kill` directories (plus their parents) AND the `pending-kill` parent
//      directory AFTER `renameSync` are all `fsync`ed BEFORE `POST /v1/kill` is sent.
//    - `fsyncDirSync` failure (`EIO`) on `pending-kill` aborts before HTTP `POST` (`0` POSTs sent).
// 3. Pre-POST `/healthz` failure does NOT strand `unsubmitted` records or wedge subsequent `kill --resume`:
//    - Unreachable `/healthz` exits `EXIT_CODES.API_UNREACHABLE` (7) with 0 POSTs and 0 stranded pending records;
//      subsequent `kill --resume` once `/healthz` recovers succeeds cleanly (0).
//    - Missing `x-cimedic-instance-id` on `/healthz` exits `EXIT_CODES.UNEXPECTED` (1) with 0 POSTs and 0 stranded records.
//    - Legacy pre-existing `unsubmitted: true` record on disk does NOT wedge `kill --resume` or send a POST for it.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createTraceService } from "../../../src/audit/index.js";
import * as controlMod from "../../../src/control/index.js";
import {
  ApiClientFactory,
  createHttpServer,
  deriveRestartStableInstanceId,
  EXIT_CODES,
  listPendingKills,
  runCli,
  savePendingKill,
  type ControlHttpServer,
  type ControlLogger,
  type ControlTelemetry,
  type HttpFetchLike,
} from "../../../src/control/index.js";
import { createGoalService } from "../../../src/orchestration/index.js";
import { createInMemoryTestHostPorts, type InMemoryTestHostPorts } from "./inmemory-host-harness.js";
import { createInjectFetch } from "./loopback-http-helper.js";

const REPO_ROOT = resolve(process.cwd());
const OPENAPI_YAML = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const SHOP_OFF_BY_ONE_COMMIT = "d4ebec1ec6f7ea39eb68f8075baf2d6af1890667";

const VIEWER_TOK = "viewer_r14_01_token_0123456789abcdef012345";
const OPERATOR_TOK = "operator_r14_01_token_0123456789abcdef0123";
const ADMIN_TOK = "admin_r14_01_token_0123456789abcdef0123456";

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

function writeSubmitRequest(path: string, idemKey: string, objective: string): void {
  writeFileSync(
    path,
    JSON.stringify({
      idempotency_key: idemKey,
      body: {
        trigger: "manual",
        objective,
        target: {
          kind: "local-fixture",
          fixture: "shop",
          scenario: "off-by-one",
          base_commit: SHOP_OFF_BY_ONE_COMMIT,
          allowed_scope: ["src/**"],
        },
        acceptance: { command_id: "test" },
        evidence_inline: [{ kind: "ci_log", content: `FAIL ${objective}` }],
      },
    }),
  );
}

function createServerOverDynamicStore(
  ports: InMemoryTestHostPorts,
  storeIdentityProvider: string | (() => Promise<string> | string),
  tenantId = "tenant-prod",
): ControlHttpServer {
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
    allowNonLoopback: false,
    logger: noopLogger(),
    telemetry: noopTelemetry(),
    goalService,
    traceService,
    readiness: ports.readiness,
    auditSink: ports.auditSink,
    requireWriteConfinement: false,
    storeIdentity: storeIdentityProvider as unknown as string,
    tenantId,
  });
}

describe("R14-01 replace-sensitive store identity, full dir fsync before POST, and clean pre-POST probe handling", () => {
  it("A1 #6 / A2 #2, Imp #2: persistent store identity distinguishes same-path DB/dir replacement, and real post-register lost-receipt resume succeeds on same store restart while sending 0 POSTs on replaced store", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r14-01-store-replace-"));
    const sharedStoreDataDir = join(tmp, "shared-host-data");
    const sharedOrigin = "http://127.0.0.1:18941";
    const cliDataDir = join(tmp, "cli-data");
    mkdirSync(cliDataDir, { recursive: true, mode: 0o700 });

    const resolvePersistent = (controlMod as Record<string, unknown>)["resolvePersistentHostStoreIdentity"] as
      | ((opts: { readonly store: string; readonly dataDir: string; readonly dbUrl?: string }) => string)
      | undefined;
    expect(
      typeof resolvePersistent,
      "resolvePersistentHostStoreIdentity must be exported from src/control/index.ts",
    ).toBe("function");

    let serverA1: ControlHttpServer | null = null;
    let serverA2: ControlHttpServer | null = null;
    let serverReplaced: ControlHttpServer | null = null;

    try {
      // 1. Verify persistent host store identity:
      //    (a) Same intact dataDir + SQLite file across restart -> IDENTICAL identity!
      mkdirSync(sharedStoreDataDir, { recursive: true, mode: 0o700 });
      const sqliteDbPath = join(sharedStoreDataDir, "cimedic.db");
      writeFileSync(sqliteDbPath, "sqlite-db-generation-1", { mode: 0o600 });

      const idGen1Run1 = resolvePersistent!({ store: "sqlite", dataDir: sharedStoreDataDir });
      const idGen1Run2 = resolvePersistent!({ store: "sqlite", dataDir: sharedStoreDataDir });
      expect(idGen1Run2, "restarting over same intact store must preserve identity").toBe(idGen1Run1);
      expect(deriveRestartStableInstanceId(idGen1Run2, "tenant-prod")).toBe(
        deriveRestartStableInstanceId(idGen1Run1, "tenant-prod"),
      );

      //    (b) Replace ONLY the SQLite DB file at the EXACT SAME path -> BRAND-NEW identity!
      const tempOtherPath = join(sharedStoreDataDir, "cimedic.db.fresh");
      writeFileSync(tempOtherPath, "sqlite-db-generation-2", { mode: 0o600 });
      unlinkSync(sqliteDbPath);
      writeFileSync(sqliteDbPath, "sqlite-db-generation-2-new-inode", { mode: 0o600 });
      unlinkSync(tempOtherPath);
      const idGen2SameDir = resolvePersistent!({ store: "sqlite", dataDir: sharedStoreDataDir });
      expect(
        idGen2SameDir,
        "replacing SQLite file at the exact same path must yield a distinct store identity",
      ).not.toBe(idGen1Run1);

      //    (c) Wipe and recreate the ENTIRE dataDir at the EXACT SAME path -> BRAND-NEW identity!
      rmSync(sharedStoreDataDir, { recursive: true, force: true });
      mkdirSync(sharedStoreDataDir, { recursive: true, mode: 0o700 });
      writeFileSync(sqliteDbPath, "sqlite-db-generation-3", { mode: 0o600 });
      const idGen3RecreatedDir = resolvePersistent!({ store: "sqlite", dataDir: sharedStoreDataDir });
      expect(
        idGen3RecreatedDir,
        "wiping and recreating dataDir at the exact same path must yield a distinct store identity",
      ).not.toBe(idGen2SameDir);
      expect(idGen3RecreatedDir).not.toBe(idGen1Run1);

      //    (d) Verify src/main.ts wires resolvePersistentHostStoreIdentity / store.getInstanceId (not raw path hash!)
      const mainSrc = readFileSync(join(REPO_ROOT, "src/main.ts"), "utf8");
      expect(mainSrc).toContain("resolvePersistentHostStoreIdentity");

      // 2. Real post-register lost-receipt flow over HTTP:
      //    POST /v1/kill ACTUALLY executes on serverA1 (`goalService.killAll` registers `kill_id` & `goal_ids`),
      //    then transport drops AFTER server registration BEFORE client receives 202!
      const portsA = createInMemoryTestHostPorts({
        repoRoot: REPO_ROOT,
        dataDir: sharedStoreDataDir,
        fixturesRoot: "./fixtures",
      });
      serverA1 = createServerOverDynamicStore(
        portsA,
        () => resolvePersistent!({ store: "sqlite", dataDir: sharedStoreDataDir }),
        "tenant-prod",
      );

      const hA1 = await serverA1.inject({ method: "GET", url: "/healthz" });
      const instA1 = String(hA1.headers["x-cimedic-instance-id"]);
      expect(instA1).toMatch(/^inst_[0-9a-f]{32}$/);

      let activeBackend: ControlHttpServer = serverA1;
      let dropAfterServerRegistration = false;
      let serverRegisteredKillId: string | null = null;
      let serverRegisteredGoalIds: string[] = [];
      let initialIdemKey: string | null = null;
      const postCalls: Array<{ path: string; idemKey: string | null; expectInst: string | null }> = [];

      const routedFetch: HttpFetchLike = async (url, init) => {
        const u = new URL(url);
        const method = (init?.method ?? "GET").toUpperCase();
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        const idemKey = hdrs["Idempotency-Key"] ?? hdrs["idempotency-key"] ?? null;
        const expectInst = hdrs["x-cimedic-expect-instance-id"] ?? null;
        if (method === "POST") {
          postCalls.push({ path: u.pathname, idemKey, expectInst });
        }
        // ALWAYS execute the real server request first so the server genuinely registers the kill!
        const resp = await createInjectFetch(new Map([[sharedOrigin, activeBackend]]))(url, init);
        if (dropAfterServerRegistration && method === "POST" && u.pathname === "/v1/kill") {
          dropAfterServerRegistration = false;
          initialIdemKey = idemKey;
          const body = JSON.parse(await resp.text()) as { kill_id: string; goal_ids: string[] };
          serverRegisteredKillId = body.kill_id;
          serverRegisteredGoalIds = body.goal_ids;
          throw new TypeError("simulated TCP reset AFTER server registered kill_id");
        }
        return resp;
      };

      const apiClient = ApiClientFactory.create("http", {
        baseUrl: sharedOrigin,
        fetchImpl: routedFetch,
        retryDelaysMs: [],
      }).port;

      // Seed two active Goals on Store A
      const req1 = join(tmp, "req-1.json");
      const req2 = join(tmp, "req-2.json");
      writeSubmitRequest(req1, "r14-01-goal-a1", "Goal A1");
      writeSubmitRequest(req2, "r14-01-goal-a2", "Goal A2");
      const sub1 = makeIo();
      expect(
        await runCli(["goal", "submit", "--request-file", req1], {
          env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
          cwd: tmp,
          io: sub1.io,
          apiClient,
        }),
      ).toBe(EXIT_CODES.SUCCESS);
      const goalA1 = /g_[0-9A-HJKMNP-TV-Z]{26}/.exec(sub1.stdout)![0];

      const sub2 = makeIo();
      expect(
        await runCli(["goal", "submit", "--request-file", req2], {
          env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
          cwd: tmp,
          io: sub2.io,
          apiClient,
        }),
      ).toBe(EXIT_CODES.SUCCESS);
      const goalA2 = /g_[0-9A-HJKMNP-TV-Z]{26}/.exec(sub2.stdout)![0];

      // Initiate `kill --all`: server registers kill_id + [goalA1, goalA2], THEN TCP drops before client sees 202!
      dropAfterServerRegistration = true;
      const ioDrop = makeIo();
      const dropCode = await runCli(["kill", "--all"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioDrop.io,
        apiClient,
      });
      expect(dropCode).toBe(EXIT_CODES.API_UNREACHABLE);
      expect(serverRegisteredKillId).toMatch(/^kill-[0-9a-f]{32}$/);
      expect(new Set(serverRegisteredGoalIds)).toEqual(new Set([goalA1, goalA2]));
      const pendingAfterDrop = listPendingKills(cliDataDir);
      expect(pendingAfterDrop).toHaveLength(1);
      expect(pendingAfterDrop[0]!.idempotency_key).toBe(initialIdemKey);
      expect(pendingAfterDrop[0]!.instance_id).toBe(instA1);
      expect(pendingAfterDrop[0]!.kill_id).toBeUndefined();

      // (a) Restart HTTP server over the EXACT SAME intact store at the SAME URL -> `kill --resume` recovers same key!
      await serverA1.close();
      serverA1 = null;
      serverA2 = createServerOverDynamicStore(
        portsA,
        () => resolvePersistent!({ store: "sqlite", dataDir: sharedStoreDataDir }),
        "tenant-prod",
      );
      activeBackend = serverA2;

      postCalls.length = 0;
      const ioResumeSame = makeIo();
      const resumeSameCode = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioResumeSame.io,
        apiClient,
        pollIntervalMs: 20,
        killConfirmTimeoutMs: 4_000,
      });
      expect(resumeSameCode, `stderr=${ioResumeSame.stderr}`).toBe(EXIT_CODES.SUCCESS);
      expect(postCalls).toEqual([{ path: "/v1/kill", idemKey: initialIdemKey, expectInst: instA1 }]);
      expect(listPendingKills(cliDataDir)).toHaveLength(0);

      // (b) Now seed another Goal on Store A, trigger lost-receipt kill, THEN WIPE & REPLACE the store at the
      //     EXACT SAME `sharedStoreDataDir` path AND SAME HTTP URL!
      const req3 = join(tmp, "req-3.json");
      writeSubmitRequest(req3, "r14-01-goal-a3", "Goal A3 before wipe");
      const sub3 = makeIo();
      expect(
        await runCli(["goal", "submit", "--request-file", req3], {
          env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
          cwd: tmp,
          io: sub3.io,
          apiClient,
        }),
      ).toBe(EXIT_CODES.SUCCESS);

      dropAfterServerRegistration = true;
      const ioDrop2 = makeIo();
      expect(
        await runCli(["kill", "--all"], {
          env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
          cwd: tmp,
          io: ioDrop2.io,
          apiClient,
        }),
      ).toBe(EXIT_CODES.API_UNREACHABLE);
      expect(listPendingKills(cliDataDir)).toHaveLength(1);
      expect(listPendingKills(cliDataDir)[0]!.instance_id).toBe(instA1);

      // Wipe & recreate `sharedStoreDataDir` at the EXACT SAME path + start fresh server at the EXACT SAME URL!
      await serverA2.close();
      serverA2 = null;
      rmSync(sharedStoreDataDir, { recursive: true, force: true });
      mkdirSync(sharedStoreDataDir, { recursive: true, mode: 0o700 });
      writeFileSync(sqliteDbPath, "sqlite-db-replacement-brand-new", { mode: 0o600 });

      const portsReplaced = createInMemoryTestHostPorts({
        repoRoot: REPO_ROOT,
        dataDir: sharedStoreDataDir,
        fixturesRoot: "./fixtures",
      });
      serverReplaced = createServerOverDynamicStore(
        portsReplaced,
        () => resolvePersistent!({ store: "sqlite", dataDir: sharedStoreDataDir }),
        "tenant-prod",
      );
      activeBackend = serverReplaced;

      // Seed an innocent active Goal on the replacement store
      const seedOtherDir = join(tmp, "seed-other");
      mkdirSync(seedOtherDir, { recursive: true, mode: 0o700 });
      const reqNew = join(tmp, "req-new.json");
      writeSubmitRequest(reqNew, "r14-01-goal-new", "Innocent Goal on Replaced Store");
      const subNew = makeIo();
      expect(
        await runCli(["goal", "submit", "--request-file", reqNew], {
          env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: seedOtherDir, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
          cwd: tmp,
          io: subNew.io,
          apiClient,
        }),
      ).toBe(EXIT_CODES.SUCCESS);
      const goalNew = /g_[0-9A-HJKMNP-TV-Z]{26}/.exec(subNew.stdout)![0];

      const hRep = await serverReplaced.inject({ method: "GET", url: "/healthz" });
      expect(hRep.headers["x-cimedic-instance-id"]).not.toBe(instA1);

      // `kill --resume` MUST detect mismatch and send ZERO POSTs!
      postCalls.length = 0;
      const ioResumeReplaced = makeIo();
      const resumeReplacedCode = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioResumeReplaced.io,
        apiClient,
      });
      expect(resumeReplacedCode).toBe(EXIT_CODES.USAGE_OR_INPUT);
      expect(postCalls, "kill --resume against replaced store at same path/URL MUST send 0 POSTs").toEqual([]);
      expect(portsReplaced.getGoalRecord(goalNew)?.goal["state"], "replacement store Goal MUST stay active").toBe(
        "classify",
      );
      expect(listPendingKills(cliDataDir)).toHaveLength(1);

      // Server-side defense-in-depth: direct POST /v1/kill with stale `x-cimedic-expect-instance-id` returns 409!
      const stalePost = await serverReplaced.inject({
        method: "POST",
        url: "/v1/kill",
        headers: {
          authorization: `Bearer ${ADMIN_TOK}`,
          "idempotency-key": "cli-kill-all-stale-header-check",
          "x-cimedic-expect-instance-id": instA1,
        },
      });
      expect(stalePost.status).toBe(409);
      expect(portsReplaced.getGoalRecord(goalNew)?.goal["state"]).toBe("classify");
    } finally {
      await serverA1?.close().catch(() => undefined);
      await serverA2?.close().catch(() => undefined);
      await serverReplaced?.close().catch(() => undefined);
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 #5 / A2 #3: savePendingKill fsyncs newly created state dirs and pending-kill parent dir after renameSync BEFORE HTTP POST, and EIO aborts with 0 POSTs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r14-01-dir-fsync-"));
    const sharedOrigin = "http://127.0.0.1:18942";
    const ports = createInMemoryTestHostPorts({
      repoRoot: REPO_ROOT,
      dataDir: join(tmp, "host-data"),
      fixturesRoot: "./fixtures",
    });
    const server = createServerOverDynamicStore(ports, () => ports.storeIdentity, "tenant-prod");

    try {
      // 1. Brand-new non-existent cliDataDir -> spy proves newly created dirs, temp file, AND pending-kill dir
      //    after renameSync are ALL fsynced BEFORE POST /v1/kill!
      const freshCliDataDir = join(tmp, "fresh-cli-data");
      const events: string[] = [];
      const postSpyFetch: HttpFetchLike = async (url, init) => {
        const u = new URL(url);
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "POST") events.push(`POST:${u.pathname}`);
        return createInjectFetch(new Map([[sharedOrigin, server]]))(url, init);
      };
      const apiClient = ApiClientFactory.create("http", {
        baseUrl: sharedOrigin,
        fetchImpl: postSpyFetch,
        retryDelaysMs: [],
      }).port;

      const ioOk = makeIo();
      const okCode = await runCli(["kill", "--all"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: freshCliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioOk.io,
        apiClient,
        stateFsOps: {
          fsyncFileSync: (_fd: number, filePath: string) => {
            events.push(`fsyncFile:${filePath}`);
          },
          fsyncDirSync: (_fd: number, dirPath: string) => {
            events.push(`fsyncDir:${dirPath}`);
          },
        },
      } as Parameters<typeof runCli>[1] & { stateFsOps?: unknown });

      expect(okCode, `stderr=${ioOk.stderr}`).toBe(EXIT_CODES.SUCCESS);
      const postIdx = events.indexOf("POST:/v1/kill");
      expect(postIdx, `events=${JSON.stringify(events)}`).toBeGreaterThan(-1);
      const beforePost = events.slice(0, postIdx);
      expect(
        beforePost.some((e) => e.startsWith("fsyncDir:") && e.endsWith("/cli")),
        `newly created cli dir must be fsynced before POST: ${JSON.stringify(beforePost)}`,
      ).toBe(true);
      expect(
        beforePost.some((e) => e.startsWith("fsyncDir:") && e.endsWith("/cli/pending-kill")),
        `pending-kill dir must be fsynced after renameSync before POST: ${JSON.stringify(beforePost)}`,
      ).toBe(true);
      const lastFileSyncIdx = beforePost.reduce((acc, e, i) => (e.startsWith("fsyncFile:") ? i : acc), -1);
      const lastPendingDirSyncIdx = beforePost.reduce(
        (acc, e, i) => (e.startsWith("fsyncDir:") && e.endsWith("/cli/pending-kill") ? i : acc),
        -1,
      );
      expect(
        lastPendingDirSyncIdx,
        `pending-kill dir fsync must occur AFTER temp file fsync+rename and BEFORE POST: ${JSON.stringify(beforePost)}`,
      ).toBeGreaterThan(lastFileSyncIdx);

      // 2. Fault-inject EIO during pending-kill parent dir fsync after renameSync -> MUST abort with 0 POSTs!
      const faultCliDataDir = join(tmp, "fault-cli-data");
      mkdirSync(join(faultCliDataDir, "cli", "pending-kill"), { recursive: true, mode: 0o700 });
      const faultPosts: string[] = [];
      const faultApiClient = ApiClientFactory.create("http", {
        baseUrl: sharedOrigin,
        fetchImpl: async (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "POST") faultPosts.push(`${method} ${new URL(url).pathname}`);
          return createInjectFetch(new Map([[sharedOrigin, server]]))(url, init);
        },
        retryDelaysMs: [],
      }).port;

      const ioFault = makeIo();
      const faultCode = await runCli(["kill", "--all"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: faultCliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioFault.io,
        apiClient: faultApiClient,
        stateFsOps: {
          fsyncDirSync: (_fd: number, dirPath: string) => {
            if (dirPath.endsWith("/pending-kill")) {
              const e = new Error("EIO: simulated directory fsync failure") as Error & { code: string };
              e.code = "EIO";
              throw e;
            }
          },
        },
      } as Parameters<typeof runCli>[1] & { stateFsOps?: unknown });

      expect(faultCode).not.toBe(EXIT_CODES.SUCCESS);
      expect(faultPosts, "fsyncDir failure on pending-kill MUST prevent HTTP POST").toEqual([]);
    } finally {
      await server.close().catch(() => undefined);
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 Imp #1 / A2 Imp #1: unreachable or headerless /healthz writes 0 stranded records, and legacy unsubmitted records do not wedge kill --resume", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r14-01-probe-clean-"));
    const sharedOrigin = "http://127.0.0.1:18943";
    const ports = createInMemoryTestHostPorts({
      repoRoot: REPO_ROOT,
      dataDir: join(tmp, "host-data"),
      fixturesRoot: "./fixtures",
    });
    const server = createServerOverDynamicStore(ports, () => ports.storeIdentity, "tenant-prod");

    try {
      const cliDataDir = join(tmp, "cli-data");
      mkdirSync(cliDataDir, { recursive: true, mode: 0o700 });

      // 1. Unreachable /healthz -> exits API_UNREACHABLE (7), 0 POSTs, 0 pending records stranded!
      let healthzDown = true;
      let healthzOmitHeader = false;
      const postUrls: string[] = [];
      const apiClient = ApiClientFactory.create("http", {
        baseUrl: sharedOrigin,
        retryDelaysMs: [],
        fetchImpl: async (url, init) => {
          const u = new URL(url);
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "POST") postUrls.push(u.pathname);
          if (u.pathname === "/healthz") {
            if (healthzDown) throw new TypeError("ECONNREFUSED simulated");
            if (healthzOmitHeader) {
              return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{"status":"ok"}' };
            }
          }
          return createInjectFetch(new Map([[sharedOrigin, server]]))(url, init);
        },
      }).port;

      const ioDown = makeIo();
      const downCode = await runCli(["kill", "--all"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioDown.io,
        apiClient,
      });
      expect(downCode).toBe(EXIT_CODES.API_UNREACHABLE);
      expect(postUrls).toEqual([]);
      expect(listPendingKills(cliDataDir), "failed pre-POST /healthz probe MUST NOT strand pending record").toHaveLength(
        0,
      );

      // 2. /healthz 200 without x-cimedic-instance-id -> exits UNEXPECTED (1), 0 POSTs, 0 pending records stranded!
      healthzDown = false;
      healthzOmitHeader = true;
      const ioNoHdr = makeIo();
      const noHdrCode = await runCli(["kill", "--all"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioNoHdr.io,
        apiClient,
      });
      expect(noHdrCode).toBe(EXIT_CODES.UNEXPECTED);
      expect(postUrls).toEqual([]);
      expect(listPendingKills(cliDataDir)).toHaveLength(0);

      // 3. Once /healthz recovers, `kill --resume` is NOT wedged!
      healthzOmitHeader = false;
      const ioResumeClean = makeIo();
      const resumeCleanCode = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioResumeClean.io,
        apiClient,
      });
      expect(resumeCleanCode, `stderr=${ioResumeClean.stderr}`).toBe(EXIT_CODES.SUCCESS);

      // 4. Legacy pre-existing `unsubmitted: true` record on disk -> cleaned without sending POST for it,
      //    allowing subsequent/co-existing bound pending record to resume & succeed cleanly!
      const hOk = await server.inject({ method: "GET", url: "/healthz" });
      const liveInst = String(hOk.headers["x-cimedic-instance-id"]);
      savePendingKill(cliDataDir, {
        idempotency_key: "cli-kill-all-legacy-unsubmitted-01",
        scope: "global",
        actor_role: "admin",
        api_url: sharedOrigin,
        unsubmitted: true,
      });
      savePendingKill(cliDataDir, {
        idempotency_key: "cli-kill-all-real-bound-02",
        scope: "global",
        actor_role: "admin",
        api_url: sharedOrigin,
        instance_id: liveInst,
      });

      postUrls.length = 0;
      const ioMixed = makeIo();
      const mixedCode = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioMixed.io,
        apiClient,
        pollIntervalMs: 20,
        killConfirmTimeoutMs: 4_000,
      });
      expect(mixedCode, `stderr=${ioMixed.stderr}`).toBe(EXIT_CODES.SUCCESS);
      expect(postUrls, "only the real bound record should POST; legacy unsubmitted record sends 0 POSTs").toEqual([
        "/v1/kill",
      ]);
      expect(listPendingKills(cliDataDir)).toHaveLength(0);
    } finally {
      await server.close().catch(() => undefined);
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
