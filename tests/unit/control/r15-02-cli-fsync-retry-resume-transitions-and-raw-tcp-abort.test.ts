// R15-02 regression tests (A1 #4, Imp #1, Imp #3; A2 #4, Imp #1):
// 1. After a failed parent-dir fsync leaves `cli/` existing on disk, retrying `kill --all` MUST STILL
//    unconditionally fsync the entire directory chain (`dataDir`, `cli`, `pending-kill`) BEFORE HTTP POST.
// 2. After a failed post-rename dir fsync leaves `<key>.json` visible on disk, `kill --resume` MUST strictly
//    fsync the directory chain + record file BEFORE HTTP POST (aborting with 0 POSTs if fsync still fails).
// 3. `confirmKillMembers` emits intermediate status transitions across polls (e.g. `stop_failed` before `gone (killed)`).
// 4. Real `node:http` `req.socket.destroy()` BEFORE any HTTP status line arrives (paired in-memory Duplex
//    `createConnection` transport wired directly to `node:http` client & server parsers — 0 OS loopback listen()
//    calls!) preserves the pending record after server registration so `kill --resume` converges using the exact
//    same `Idempotency-Key` + `x-cimedic-expect-instance-id` with zero duplicate registration (R17-05 / A2 Imp #1).
import {
  createServer as createHttpNodeServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sealKillStream } from "../../helpers/c1-kill-envelope.js";
import {
  ApiClientFactory,
  createHttpServer,
  EXIT_CODES,
  listPendingKills,
  runCli,
  type CliIo,
  type CliStateFsOps,
  type ControlHttpServer,
  type HttpFetchLike,
} from "../../../src/control/index.js";
import { createGoalService } from "../../../src/orchestration/index.js";
import { createTraceService } from "../../../src/audit/index.js";
import { createInMemoryTestHostPorts } from "./inmemory-host-harness.js";
import { createInjectFetch } from "./loopback-http-helper.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const OPENAPI_YAML = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const SHOP_OFF_BY_ONE_COMMIT = "d4ebec1ec6f7ea39eb68f8075baf2d6af1890667";
const VIEWER_TOK = "tok-viewer-r15-02";
const OPERATOR_TOK = "tok-operator-r15-02";
const ADMIN_TOK = "tok-admin-r15-02";
const GOAL_1 = "g_01J00000000000000000000021";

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

function makeIo(): { io: CliIo; stdout: string; stderr: string } {
  const state = { stdout: "", stderr: "" };
  const io: CliIo = {
    stdout(s: string) {
      state.stdout += s;
    },
    stderr(s: string) {
      state.stderr += s;
    },
    isTTY: false,
  };
  return {
    io,
    get stdout() {
      return state.stdout;
    },
    get stderr() {
      return state.stderr;
    },
  };
}

function writeSubmitRequest(filePath: string, idemKey: string, objective: string): void {
  const payload = {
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
  };
  writeFileSync(filePath, JSON.stringify(payload), { mode: 0o600 });
}

function createRealBackendServer(dataDir: string, storeId: string): {
  server: ControlHttpServer;
  ports: ReturnType<typeof createInMemoryTestHostPorts>;
} {
  const ports = createInMemoryTestHostPorts({
    repoRoot: REPO_ROOT,
    dataDir,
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
    knownSecrets: [VIEWER_TOK, OPERATOR_TOK, ADMIN_TOK],
    maxActiveGoals: 10,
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
    knownSecrets: [VIEWER_TOK, OPERATOR_TOK, ADMIN_TOK],
    allowNonLoopback: false,
    logger: noopLogger(),
    telemetry: noopTelemetry(),
    goalService,
    traceService,
    readiness: ports.readiness,
    auditSink: ports.auditSink,
    writeConfinement: "seatbelt",
    storeIdentity: () => storeId,
    tenantId: "tenant-r15-02",
  });
  return { server, ports };
}

describe("R15-02 CLI pending-kill fsync retry/resume durability, poll transitions, and real raw-TCP abort", () => {
  it("A1 #4 / A2 #4: retry after failed parent-dir fsync unconditionally fsyncs existing dataDir/cli/pending-kill chain before POST", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r15-02-dir-retry-"));
    const hostDataDir = join(tmp, "host-data");
    const cliDataDir = join(tmp, "cli-data");
    mkdirSync(hostDataDir, { recursive: true, mode: 0o700 });
    mkdirSync(cliDataDir, { recursive: true, mode: 0o700 });
    const canonicalDataDir = realpathSync(cliDataDir);
    const expectedCliDir = join(canonicalDataDir, "cli");
    const expectedPendingDir = join(expectedCliDir, "pending-kill");

    const origin = "http://127.0.0.1:18952";
    const { server } = createRealBackendServer(hostDataDir, "sqlite:r15-02-retry");
    let postCount = 0;
    const eventsBeforePost: string[] = [];

    const trackingFetch: HttpFetchLike = async (url, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "POST") {
        postCount += 1;
        eventsBeforePost.push(`POST:${new URL(url).pathname}`);
      }
      return createInjectFetch(new Map([[origin, server]]))(url, init);
    };
    const apiClient = ApiClientFactory.create("http", {
      baseUrl: origin,
      fetchImpl: trackingFetch,
      retryDelaysMs: [],
    }).port;

    try {
      // Attempt 1: mkdir(cli) succeeds, fsync(cli) succeeds, then fsync(dataDir) FAILS with EIO!
      const failDataDirFsyncOps: CliStateFsOps = {
        fsyncFileSync: () => undefined,
        fsyncDirSync: (_fd, dirPath) => {
          if (dirPath === canonicalDataDir) {
            const err = new Error(`EIO_DATADIR_FSYNC: ${dirPath}`) as Error & { code?: string };
            err.code = "EIO";
            throw err;
          }
        },
      };
      const io1 = makeIo();
      const code1 = await runCli(["kill", "--all"], {
        env: { CIMEDIC_API_URL: origin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: io1.io,
        apiClient,
        stateFsOps: failDataDirFsyncOps,
      });
      expect(code1).not.toBe(EXIT_CODES.SUCCESS);
      expect(postCount, "failed parent-dir fsync on attempt 1 must send 0 POSTs").toBe(0);
      expect(existsSync(expectedCliDir), "cli/ already exists after failed dataDir fsync").toBe(true);

      // Attempt 2 (retry): cli/ ALREADY EXISTS (!created), yet ALL three directories in the chain MUST be fsynced before POST!
      const syncedDirsBeforePost: string[] = [];
      const recordFsOps: CliStateFsOps = {
        fsyncFileSync: () => undefined,
        fsyncDirSync: (_fd, dirPath) => {
          if (postCount === 0) {
            syncedDirsBeforePost.push(dirPath);
          }
        },
      };
      const io2 = makeIo();
      const code2 = await runCli(["kill", "--all"], {
        env: { CIMEDIC_API_URL: origin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: io2.io,
        apiClient,
        stateFsOps: recordFsOps,
      });
      expect(code2).toBe(EXIT_CODES.SUCCESS);
      expect(postCount).toBe(1);
      expect(
        syncedDirsBeforePost.includes(canonicalDataDir),
        `retry must unconditionally fsync existing dataDir (${canonicalDataDir}) before POST; got=${JSON.stringify(syncedDirsBeforePost)}`,
      ).toBe(true);
      expect(
        syncedDirsBeforePost.includes(expectedCliDir),
        `retry must unconditionally fsync existing cli dir (${expectedCliDir}) before POST; got=${JSON.stringify(syncedDirsBeforePost)}`,
      ).toBe(true);
      expect(
        syncedDirsBeforePost.includes(expectedPendingDir),
        `retry must unconditionally fsync pending-kill dir (${expectedPendingDir}) before POST; got=${JSON.stringify(syncedDirsBeforePost)}`,
      ).toBe(true);
    } finally {
      await server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1 #4: after post-rename dir fsync fails leaving visible pending record, kill --resume strictly fsyncs dir chain + record file before POST", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r15-02-resume-fsync-"));
    const hostDataDir = join(tmp, "host-data");
    const cliDataDir = join(tmp, "cli-data");
    mkdirSync(hostDataDir, { recursive: true, mode: 0o700 });
    mkdirSync(cliDataDir, { recursive: true, mode: 0o700 });
    const canonicalDataDir = realpathSync(cliDataDir);
    const expectedCliDir = join(canonicalDataDir, "cli");
    const expectedPendingDir = join(expectedCliDir, "pending-kill");

    const origin = "http://127.0.0.1:18953";
    const { server } = createRealBackendServer(hostDataDir, "sqlite:r15-02-resume");
    let postCount = 0;

    const trackingFetch: HttpFetchLike = async (url, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "POST") {
        postCount += 1;
      }
      return createInjectFetch(new Map([[origin, server]]))(url, init);
    };
    const apiClient = ApiClientFactory.create("http", {
      baseUrl: origin,
      fetchImpl: trackingFetch,
      retryDelaysMs: [],
    }).port;

    try {
      // Attempt 1: fail ONLY on the post-rename writeAtomic dir fsync of pending-kill (file renamed into place, dir fsync fails!)
      let pendingDirFsyncSeen = 0;
      const failPostRenameFsyncOps: CliStateFsOps = {
        fsyncFileSync: () => undefined,
        fsyncDirSync: (_fd, dirPath) => {
          if (dirPath === expectedPendingDir) {
            pendingDirFsyncSeen += 1;
            // First sync is ensureAnchoredCliStateDir; second sync is writeAtomic post-rename!
            if (pendingDirFsyncSeen >= 2) {
              const err = new Error(`EIO_POST_RENAME_FSYNC: ${dirPath}`) as Error & { code?: string };
              err.code = "EIO";
              throw err;
            }
          }
        },
      };
      const io1 = makeIo();
      const code1 = await runCli(["kill", "--all"], {
        env: { CIMEDIC_API_URL: origin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: io1.io,
        apiClient,
        stateFsOps: failPostRenameFsyncOps,
      });
      expect(code1).not.toBe(EXIT_CODES.SUCCESS);
      expect(postCount, "post-rename dir fsync failure must abort with 0 POSTs").toBe(0);
      expect(listPendingKills(cliDataDir), "renamed record is visible on disk").toHaveLength(1);

      // Attempt 2a: kill --resume when fsyncDirSync STILL fails MUST send 0 POSTs and retain record!
      const alwaysFailDirFsyncOps: CliStateFsOps = {
        fsyncFileSync: () => undefined,
        fsyncDirSync: (_fd, dirPath) => {
          const err = new Error(`EIO_RESUME_DIR_FSYNC: ${dirPath}`) as Error & { code?: string };
          err.code = "EIO";
          throw err;
        },
      };
      const io2a = makeIo();
      const code2a = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: origin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: io2a.io,
        apiClient,
        stateFsOps: alwaysFailDirFsyncOps,
      });
      expect(code2a).not.toBe(EXIT_CODES.SUCCESS);
      expect(postCount, "kill --resume must send 0 POSTs when pre-POST durability fsync fails").toBe(0);
      expect(listPendingKills(cliDataDir)).toHaveLength(1);

      // Attempt 2b: kill --resume with healthy fsync MUST fsync dir chain + record file BEFORE POST!
      const resumeSyncedDirsBeforePost: string[] = [];
      const resumeSyncedFilesBeforePost: string[] = [];
      const healthyResumeFsOps: CliStateFsOps = {
        fsyncFileSync: (_fd, filePath) => {
          if (postCount === 0) resumeSyncedFilesBeforePost.push(filePath);
        },
        fsyncDirSync: (_fd, dirPath) => {
          if (postCount === 0) resumeSyncedDirsBeforePost.push(dirPath);
        },
      };
      const io2b = makeIo();
      const code2b = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: origin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: io2b.io,
        apiClient,
        stateFsOps: healthyResumeFsOps,
      });
      expect(code2b).toBe(EXIT_CODES.SUCCESS);
      expect(postCount).toBe(1);
      expect(resumeSyncedDirsBeforePost).toContain(canonicalDataDir);
      expect(resumeSyncedDirsBeforePost).toContain(expectedCliDir);
      expect(resumeSyncedDirsBeforePost).toContain(expectedPendingDir);
      expect(
        resumeSyncedFilesBeforePost.some((p) => p.endsWith(".json")),
        `kill --resume must fsync the pending record file before POST; got=${JSON.stringify(resumeSyncedFilesBeforePost)}`,
      ).toBe(true);
      expect(listPendingKills(cliDataDir)).toHaveLength(0);
    } finally {
      await server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1 Imp #3 (C7-KILL-03a [late-exit]): confirmKillMembers emits intermediate stop_failed before transitioning to gone (killed)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r15-02-late-exit-"));
    let eventPollCount = 0;
    let lastEventsCount = 0;
    const T1 = "t_01J00000000000000000000021";
    const O1 = "o_01J00000000000000000000021";
    const O3 = "o_01J00000000000000000000023";
    const baseEvents = [
      {
        goal_id: GOAL_1,
        seq: 1,
        ts: "2026-11-28T18:00:00.000Z",
        type: "task.created",
        task_id: T1,
        payload: { task_id: T1, role: "worker", workspace_ref: "ws/t1" },
      },
      {
        goal_id: GOAL_1,
        seq: 2,
        ts: "2026-11-28T18:00:01.000Z",
        type: "outbox.enqueued",
        task_id: T1,
        payload: { outbox_id: O1, kind: "start_worker", task_id: T1, idem_key: `start_worker:${T1}` },
      },
      {
        goal_id: GOAL_1,
        seq: 3,
        ts: "2026-11-28T18:00:02.000Z",
        type: "worker.started",
        task_id: T1,
        payload: { task_id: T1, outbox_id: O1, claim_token: "c".repeat(32), sandbox: "worktree", workspace_ref: "ws/t1", handle: { host_id: "h1", pgid: 909 }, attempt: 1 },
      },
      {
        goal_id: GOAL_1,
        seq: 4,
        ts: "2026-11-28T18:00:02.500Z",
        type: "outbox.enqueued",
        task_id: T1,
        payload: { outbox_id: O3, kind: "stop_worker", task_id: T1, idem_key: `stop_worker:${T1}` },
      },
      {
        goal_id: GOAL_1,
        seq: 5,
        ts: "2026-11-28T18:00:03.000Z",
        type: "outbox.dead",
        task_id: T1,
        payload: { outbox_id: O3, kind: "stop_worker", task_id: T1, attempts: 3, error_code: "executor_failed", last_error: "executor boom" },
      },
      {
        goal_id: GOAL_1,
        seq: 6,
        ts: "2026-11-28T18:00:03.500Z",
        type: "goal.stopped",
        payload: { reason: "kill_switch", summary: "killed", side_effects: [] },
      },
    ];
    const finalEvents = [
      ...baseEvents,
      {
        goal_id: GOAL_1,
        seq: 7,
        ts: "2026-11-28T18:00:04.000Z",
        type: "worker.exited",
        task_id: T1,
        payload: { task_id: T1, outbox_id: O1, exit_code: null, signal: "SIGKILL", reason: "killed", duration_ms: 10, detail: "stopped" },
      },
    ];

    const instId = "inst_0123456789abcdef0123456789abcdef";
    const apiClient = {
      probeInstanceId: async () => instId,
      killGoal: async () => ({
        accepted: true as const,
        request_id: "r_test",
        kill_id: "kill-0123456789abcdef0123456789abcdef",
        instance_id: instId,
      }),
      getGoal: async (gid: string) => ({ id: gid, state: "stopped", last_seq: lastEventsCount }),
      getGoalEvents: async (_goalId: string, query: { after: number; limit: number }) => {
        eventPollCount += 1;
        const list = eventPollCount === 1 ? baseEvents : finalEvents;
        const sealed = sealKillStream(list.map((e) => ({ ...e, goal_seq: e.seq })));
        const page = sealed.filter((e) => Number(e["goal_seq"]) > query.after);
        lastEventsCount = list.length;
        return {
          events: page,
          next_after: null,
          instance_id: instId,
        };
      },
    };

    try {
      const io = makeIo();
      const code = await runCli(["kill", GOAL_1], {
        env: { CIMEDIC_API_URL: "http://127.0.0.1:18954", CIMEDIC_DATA_DIR: tmp, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
        cwd: tmp,
        io: io.io,
        apiClient: apiClient as never,
        pollIntervalMs: 5,
        killConfirmTimeoutMs: 2_000,
      });
      expect(code).toBe(EXIT_CODES.SUCCESS);
      expect(eventPollCount).toBeGreaterThanOrEqual(2);
      expect(io.stdout, `expected intermediate stop_failed in stdout; got:\n${io.stdout}`).toContain("stop_failed");
      expect(io.stdout, `expected final gone (killed) in stdout; got:\n${io.stdout}`).toContain("gone (killed)");
      expect(io.stdout.indexOf("stop_failed")).toBeLessThan(io.stdout.lastIndexOf("gone (killed)"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1 Imp #1 / A2 Imp #1: real raw TCP req.socket.destroy() before HTTP status line preserves pending record after server registration so kill --resume converges without duplicate kill", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r15-02-raw-tcp-"));
    const hostDataDir = join(tmp, "host-data");
    const cliDataDir = join(tmp, "cli-data");
    mkdirSync(hostDataDir, { recursive: true, mode: 0o700 });
    mkdirSync(cliDataDir, { recursive: true, mode: 0o700 });

    const { server: backend } = createRealBackendServer(hostDataDir, "sqlite:r15-02-raw-tcp");
    let dropBeforeStatusLine = false;
    let serverRegisteredKillId: string | null = null;
    let serverRegisteredGoalIds: string[] = [];
    const seenPostHeaders: Array<{ path: string; idemKey: string | undefined; expectInst: string | undefined }> = [];

    let abortSocketDestroyed = false;
    const tcpServer = createHttpNodeServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        void (async () => {
          const method = (req.method ?? "GET").toUpperCase();
          const urlPath = req.url ?? "/";
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(req.headers)) {
            if (typeof v === "string") headers[k.toLowerCase()] = v;
            else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
          }
          if (method === "POST") {
            seenPostHeaders.push({
              path: urlPath,
              idemKey: headers["idempotency-key"],
              expectInst: headers["x-cimedic-expect-instance-id"],
            });
          }
          const bodyStr = chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : undefined;
          // Fastify `backend.inject` expects loopback host matching its unbound default port.
          const injectHeaders = { ...headers, host: "127.0.0.1:8787" };
          const injected = await backend.inject({
            method,
            url: urlPath,
            headers: injectHeaders,
            ...(bodyStr !== undefined ? { body: bodyStr } : {}),
          });
          if (dropBeforeStatusLine && method === "POST" && urlPath === "/v1/kill") {
            dropBeforeStatusLine = false;
            const parsed = JSON.parse(injected.text) as { kill_id: string; goal_ids: string[] };
            serverRegisteredKillId = parsed.kill_id;
            serverRegisteredGoalIds = parsed.goal_ids;
            abortSocketDestroyed = true;
            // Destroy the real raw socket BEFORE writing any HTTP status line bytes!
            req.socket.destroy();
            return;
          }
          const outHeaders: Record<string, string | string[]> = {};
          for (const [k, v] of Object.entries(injected.headers)) {
            if (v !== undefined) outHeaders[k] = v;
          }
          res.writeHead(injected.status, outHeaders);
          res.end(injected.text);
        })();
      });
    });

    // R17-05 (A2 Vitest failure / A2 Imp #1): Use an in-memory paired Duplex transport with `http.request`
    // (`createConnection`) wired directly to `tcpServer.emit("connection", serverSock)` — ZERO OS loopback
    // `listen()` or `connect()` calls! Works deterministically even in sandboxes blocking loopback sockets,
    // while exercising real `node:http` HTTP/1.1 client+server parsers and `req.socket.destroy()` before status line.
    const createInMemorySocketPair = (): { client: Duplex; server: Duplex } => {
      const client = new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          if (!server.destroyed) server.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          cb();
        },
        final(cb) {
          if (!server.destroyed) server.push(null);
          cb();
        },
        destroy(err, cb) {
          if (!server.destroyed) server.destroy(err ?? undefined);
          cb(err);
        },
      });
      const server = new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          if (!client.destroyed) client.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          cb();
        },
        final(cb) {
          if (!client.destroyed) client.push(null);
          cb();
        },
        destroy(err, cb) {
          if (!client.destroyed) {
            if (!server.writableFinished) {
              const resetErr =
                err ?? Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
              client.destroy(resetErr);
            } else {
              client.push(null);
            }
          }
          cb(err);
        },
      });
      const s = server as unknown as Record<string, unknown>;
      s["remoteAddress"] = "127.0.0.1";
      s["remotePort"] = 54321;
      s["setTimeout"] = () => server;
      s["setNoDelay"] = () => server;
      s["setKeepAlive"] = () => server;
      const c = client as unknown as Record<string, unknown>;
      c["remoteAddress"] = "127.0.0.1";
      c["remotePort"] = 18952;
      c["setTimeout"] = () => client;
      c["setNoDelay"] = () => client;
      c["setKeepAlive"] = () => client;
      return { client, server };
    };

    const createInMemoryDuplexHttpFetch = (): HttpFetchLike =>
      (async (input, init) => {
        const u = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();
        const bodyBuf = typeof init?.body === "string" ? Buffer.from(init.body, "utf8") : null;
        const headers: Record<string, string> = { connection: "close" };
        if (init?.headers) {
          for (const [k, v] of Object.entries(init.headers)) {
            if (typeof v === "string") headers[k] = v;
          }
        }
        if (bodyBuf !== null) {
          headers["content-length"] = String(bodyBuf.byteLength);
        }
        return await new Promise((resolveResp, rejectResp) => {
          const { client, server } = createInMemorySocketPair();
          tcpServer.emit("connection", server);
          const req = httpRequest(
            {
              method,
              hostname: u.hostname,
              port: Number(u.port || 80),
              path: `${u.pathname}${u.search}`,
              headers,
              createConnection: () => client as unknown as Socket,
            },
            (res) => {
              const respChunks: Buffer[] = [];
              res.on("data", (c: Buffer) => respChunks.push(c));
              res.on("end", () => {
                const text = Buffer.concat(respChunks).toString("utf8");
                const code = res.statusCode ?? 500;
                resolveResp({
                  ok: code >= 200 && code < 300,
                  status: code,
                  headers: {
                    get(name: string): string | null {
                      const raw = res.headers[name.toLowerCase()];
                      if (Array.isArray(raw)) return raw.join(", ");
                      return typeof raw === "string" ? raw : null;
                    },
                  },
                  async text(): Promise<string> {
                    return text;
                  },
                });
              });
              res.on("error", rejectResp);
            },
          );
          req.on("error", rejectResp);
          if (bodyBuf !== null) req.write(bodyBuf);
          req.end();
        });
      }) as HttpFetchLike;

    try {
      const baseUrl = "http://127.0.0.1:18952";
      const realApiClient = ApiClientFactory.create("http", {
        baseUrl,
        fetchImpl: createInMemoryDuplexHttpFetch(),
        retryDelaysMs: [],
      }).port;

      // Seed 1 active Goal over real TCP (or raw HTTP/1.1 Duplex stream if listen() is blocked)
      const reqFile = join(tmp, "req.json");
      writeSubmitRequest(reqFile, "r15-02-tcp-goal", "TCP Abort Goal");
      const subIo = makeIo();
      const subCode = await runCli(["goal", "submit", "--request-file", reqFile], {
        env: { CIMEDIC_API_URL: baseUrl, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
        cwd: tmp,
        io: subIo.io,
        apiClient: realApiClient,
      });
      expect(subCode, `goal submit stderr=${subIo.stderr}`).toBe(EXIT_CODES.SUCCESS);
      const goalId = /g_[0-9A-HJKMNP-TV-Z]{26}/.exec(subIo.stdout)![0];

      // Trigger `kill --all`: real server registers kill_id + [goalId], then destroys raw socket before status line!
      dropBeforeStatusLine = true;
      const dropIo = makeIo();
      const dropCode = await runCli(["kill", "--all"], {
        env: { CIMEDIC_API_URL: baseUrl, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: dropIo.io,
        apiClient: realApiClient,
      });
      expect(abortSocketDestroyed, "raw socket destroy path MUST have actually executed").toBe(true);
      expect(dropCode).toBe(EXIT_CODES.API_UNREACHABLE);
      expect(serverRegisteredKillId).toMatch(/^kill-[0-9a-f]{32}$/);
      expect(serverRegisteredGoalIds).toEqual([goalId]);

      const pendingAfterTcpDrop = listPendingKills(cliDataDir);
      expect(pendingAfterTcpDrop).toHaveLength(1);
      expect(pendingAfterTcpDrop[0]!.kill_id).toBeUndefined();
      const savedKey = pendingAfterTcpDrop[0]!.idempotency_key;
      const savedInst = pendingAfterTcpDrop[0]!.instance_id;
      expect(savedInst).toMatch(/^inst_[0-9a-f]{32}$/);

      // Run `kill --resume` over real TCP and verify pre-POST dir fsync + exact same key/instance binding!
      const resumeSyncedDirs: string[] = [];
      const resumeIo = makeIo();
      const resumeCode = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: baseUrl, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: resumeIo.io,
        apiClient: realApiClient,
        pollIntervalMs: 5,
        killConfirmTimeoutMs: 2_000,
        stateFsOps: {
          fsyncFileSync: () => undefined,
          fsyncDirSync: (_fd, dirPath) => {
            if (seenPostHeaders.filter((h) => h.path === "/v1/kill").length === 1) {
              resumeSyncedDirs.push(dirPath);
            }
          },
        },
      });
      expect(resumeCode).toBe(EXIT_CODES.SUCCESS);
      expect(
        resumeSyncedDirs.includes(realpathSync(cliDataDir)),
        `kill --resume after raw TCP drop must fsync dataDir before POST; got=${JSON.stringify(resumeSyncedDirs)}`,
      ).toBe(true);
      expect(listPendingKills(cliDataDir)).toHaveLength(0);

      // Verify both initial POST and resume POST carried the exact same Idempotency-Key and x-cimedic-expect-instance-id!
      const killPosts = seenPostHeaders.filter((h) => h.path === "/v1/kill");
      expect(killPosts).toHaveLength(2);
      expect(killPosts[0]!.idemKey).toBe(savedKey);
      expect(killPosts[1]!.idemKey).toBe(savedKey);
      expect(killPosts[0]!.expectInst).toBe(savedInst);
      expect(killPosts[1]!.expectInst).toBe(savedInst);
    } finally {
      await new Promise<void>((r) => tcpServer.close(() => r()));
      await backend.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
