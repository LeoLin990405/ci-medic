// R19-01 Canon TDD regression tests (A1 C1 + A2 C4: C7-KILL-03b [resume], C7-API-11):
// 1. Driving async SQLite startup initialization (`resolvePersistentHostStoreIdentityAsync` with
//    `createIfMissing: true`) twice consecutively on the SAME directory MUST preserve the exact
//    persisted identity (never overwriting `.cimedic-store-instance-id` via `renameSync`) and allow
//    `kill --resume` to succeed after a lost receipt on restart.
// 2. Concurrent first-time initialization MUST publish atomically without overwriting (`fsp.link` +
//    `unlink`), converge both starters to the winner's identity, and leave 0 `identity.tmp.*` files.
// 3. Swapping the SQLite DB file at the exact same path yields a distinct identity and causes
//    `kill --resume` to refuse with 0 POSTs (leaving replacement store's active Goal untouched).
// 4. Aborting while async `link` publish is pending rejects promptly with ABORT_ERR and cleans up
//    temp files instead of blocking on synchronous `renameSync`.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createTraceService } from "../../../src/audit/index.js";
import {
  ApiClientFactory,
  createHttpServer,
  deriveRestartStableInstanceId,
  EXIT_CODES,
  listPendingKills,
  resolvePersistentHostStoreIdentityAsync,
  runCli,
  type ControlHttpServer,
  type ControlLogger,
  type ControlTelemetry,
  type HostStoreFsPromisesOps,
  type HttpFetchLike,
} from "../../../src/control/index.js";
import { createGoalService } from "../../../src/orchestration/index.js";
import { createInMemoryTestHostPorts, type InMemoryTestHostPorts } from "./inmemory-host-harness.js";
import { createInjectFetch } from "./loopback-http-helper.js";

const REPO_ROOT = resolve(process.cwd());
const OPENAPI_YAML = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const SHOP_OFF_BY_ONE_COMMIT = "d4ebec1ec6f7ea39eb68f8075baf2d6af1890667";

const VIEWER_TOK = "viewer_r19_01_token_0123456789abcdef012345";
const OPERATOR_TOK = "operator_r19_01_token_0123456789abcdef0123";
const ADMIN_TOK = "admin_r19_01_token_0123456789abcdef0123456";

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

function createServerWithAsyncStartupIdentity(
  ports: InMemoryTestHostPorts,
  initialStoreIdentity: string,
  dataDir: string,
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
    initialStoreIdentity,
    storeIdentity: (signal) =>
      resolvePersistentHostStoreIdentityAsync({
        store: "sqlite",
        dataDir,
        createIfMissing: false,
        ...(signal ? { signal } : {}),
      }),
    tenantId,
  });
}

describe("R19-01 async SQLite store identity persistence across restarts and non-overwriting atomic link", () => {
  it("A1 C1 / A2 C4: consecutive async SQLite startups preserve identical identity, allow lost-receipt kill --resume, and refuse resume when DB file is swapped", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r19-01-async-restart-"));
    const sharedStoreDataDir = join(tmp, "sqlite-data");
    const cliDataDir = join(tmp, "cli-data");
    const sharedOrigin = "http://127.0.0.1:18991";
    mkdirSync(sharedStoreDataDir, { recursive: true, mode: 0o700 });
    mkdirSync(cliDataDir, { recursive: true, mode: 0o700 });

    const sqliteDbPath = join(sharedStoreDataDir, "cimedic.db");
    writeFileSync(sqliteDbPath, "sqlite-generation-1", { mode: 0o600 });

    let server1: ControlHttpServer | null = null;
    let server2: ControlHttpServer | null = null;
    let serverSwapped: ControlHttpServer | null = null;

    try {
      // 1. Two consecutive async startup calls (`createIfMissing: true`) on the SAME directory
      //    MUST return the EXACT SAME identity and leave 0 temp files!
      const startupId1 = await resolvePersistentHostStoreIdentityAsync({
        store: "sqlite",
        dataDir: sharedStoreDataDir,
        createIfMissing: true,
      });
      const startupId2 = await resolvePersistentHostStoreIdentityAsync({
        store: "sqlite",
        dataDir: sharedStoreDataDir,
        createIfMissing: true,
      });
      expect(startupId2, "2nd async SQLite startup on same directory MUST preserve existing identity").toBe(startupId1);
      expect(deriveRestartStableInstanceId(startupId2, "tenant-prod")).toBe(
        deriveRestartStableInstanceId(startupId1, "tenant-prod"),
      );
      expect(readdirSync(sharedStoreDataDir).filter((n) => n.startsWith("identity.tmp."))).toEqual([]);

      // 2. Real lost-receipt `POST /v1/kill` -> restart with async startup (`createIfMissing: true`) -> `kill --resume` succeeds!
      const portsA = createInMemoryTestHostPorts({
        repoRoot: REPO_ROOT,
        dataDir: sharedStoreDataDir,
        fixturesRoot: "./fixtures",
      });
      server1 = createServerWithAsyncStartupIdentity(portsA, startupId1, sharedStoreDataDir, "tenant-prod");
      let activeBackend: ControlHttpServer = server1;
      let dropAfterRegistration = false;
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
        const resp = await createInjectFetch(new Map([[sharedOrigin, activeBackend]]))(url, init);
        if (dropAfterRegistration && method === "POST" && u.pathname === "/v1/kill") {
          dropAfterRegistration = false;
          initialIdemKey = idemKey;
          throw new TypeError("simulated TCP reset after server registered kill");
        }
        return resp;
      };

      const apiClient = ApiClientFactory.create("http", {
        baseUrl: sharedOrigin,
        fetchImpl: routedFetch,
        retryDelaysMs: [],
      }).port;

      const req1 = join(tmp, "req-1.json");
      writeSubmitRequest(req1, "r19-01-goal-1", "Goal before restart");
      const sub1 = makeIo();
      expect(
        await runCli(["goal", "submit", "--request-file", req1], {
          env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
          cwd: tmp,
          io: sub1.io,
          apiClient,
        }),
      ).toBe(EXIT_CODES.SUCCESS);

      dropAfterRegistration = true;
      const dropIo = makeIo();
      expect(
        await runCli(["kill", "--all"], {
          env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
          cwd: tmp,
          io: dropIo.io,
          apiClient,
        }),
      ).toBe(EXIT_CODES.API_UNREACHABLE);
      const pending = listPendingKills(cliDataDir);
      expect(pending).toHaveLength(1);
      const boundInstanceId = pending[0]!.instance_id!;
      expect(boundInstanceId).toBe(deriveRestartStableInstanceId(startupId1, "tenant-prod"));

      // Restart server over SAME SQLite directory via async startup (`createIfMissing: true`)
      await server1.close();
      server1 = null;
      const restartedIdentity = await resolvePersistentHostStoreIdentityAsync({
        store: "sqlite",
        dataDir: sharedStoreDataDir,
        createIfMissing: true,
      });
      expect(restartedIdentity).toBe(startupId1);
      server2 = createServerWithAsyncStartupIdentity(portsA, restartedIdentity, sharedStoreDataDir, "tenant-prod");
      activeBackend = server2;

      postCalls.length = 0;
      const resumeIo = makeIo();
      const resumeCode = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: resumeIo.io,
        apiClient,
        pollIntervalMs: 20,
        killConfirmTimeoutMs: 4_000,
      });
      expect(resumeCode, `stderr=${resumeIo.stderr}`).toBe(EXIT_CODES.SUCCESS);
      expect(postCalls).toEqual([{ path: "/v1/kill", idemKey: initialIdemKey, expectInst: boundInstanceId }]);
      expect(listPendingKills(cliDataDir)).toHaveLength(0);

      // 3. Seed another lost-receipt kill, then swap the SQLite DB file at the EXACT SAME path ->
      //    async startup MUST yield a distinct identity and `kill --resume` MUST refuse with 0 POSTs!
      const req2 = join(tmp, "req-2.json");
      writeSubmitRequest(req2, "r19-01-goal-2", "Goal before DB swap");
      expect(
        await runCli(["goal", "submit", "--request-file", req2], {
          env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
          cwd: tmp,
          io: makeIo().io,
          apiClient,
        }),
      ).toBe(EXIT_CODES.SUCCESS);

      dropAfterRegistration = true;
      expect(
        await runCli(["kill", "--all"], {
          env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
          cwd: tmp,
          io: makeIo().io,
          apiClient,
        }),
      ).toBe(EXIT_CODES.API_UNREACHABLE);
      expect(listPendingKills(cliDataDir)).toHaveLength(1);

      await server2.close();
      server2 = null;
      // Replace SQLite DB file at exact same path with a new inode (keeping the same dataDir!)
      const holdPath = join(sharedStoreDataDir, "cimedic.db.hold");
      writeFileSync(holdPath, "hold-old-inode-slot", { mode: 0o600 });
      unlinkSync(sqliteDbPath);
      writeFileSync(sqliteDbPath, "sqlite-generation-2-swapped", { mode: 0o600 });
      unlinkSync(holdPath);

      const swappedIdentity = await resolvePersistentHostStoreIdentityAsync({
        store: "sqlite",
        dataDir: sharedStoreDataDir,
        createIfMissing: true,
      });
      expect(swappedIdentity, "swapped SQLite DB file MUST produce a distinct identity").not.toBe(startupId1);

      const portsSwapped = createInMemoryTestHostPorts({
        repoRoot: REPO_ROOT,
        dataDir: sharedStoreDataDir,
        fixturesRoot: "./fixtures",
      });
      serverSwapped = createServerWithAsyncStartupIdentity(
        portsSwapped,
        swappedIdentity,
        sharedStoreDataDir,
        "tenant-prod",
      );
      activeBackend = serverSwapped;

      postCalls.length = 0;
      const refusedIo = makeIo();
      const refusedCode = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: refusedIo.io,
        apiClient,
      });
      expect(refusedCode).toBe(EXIT_CODES.USAGE_OR_INPUT);
      expect(refusedIo.stderr).toMatch(/instance_id mismatch/i);
      expect(postCalls, "swapped DB MUST refuse resume with 0 POST requests").toEqual([]);
      expect(listPendingKills(cliDataDir), "pending kill record MUST be retained on mismatch").toHaveLength(1);
    } finally {
      await server1?.close().catch(() => undefined);
      await server2?.close().catch(() => undefined);
      await serverSwapped?.close().catch(() => undefined);
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("A1 C1 / A2 C4: concurrent first-time initialization converges to winner identity via non-overwriting link with 0 leftover temp files", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r19-01-concurrent-"));
    try {
      // 1. Real filesystem concurrent initialization (6 parallel starters on brand-new dir)
      const realDir = join(tmp, "real-concurrent");
      mkdirSync(realDir, { recursive: true, mode: 0o700 });
      const ids = await Promise.all(
        Array.from({ length: 6 }, () =>
          resolvePersistentHostStoreIdentityAsync({
            store: "sqlite",
            dataDir: realDir,
            createIfMissing: true,
          }),
        ),
      );
      expect(new Set(ids).size, `all concurrent starters MUST converge to one identity; got=${JSON.stringify(ids)}`).toBe(1);
      expect(readdirSync(realDir).filter((n) => n.startsWith("identity.tmp."))).toEqual([]);

      // 2. Deterministic simulated EEXIST link race on in-memory fsOps:
      //    Both Starter A and Starter B see ENOENT initially, write distinct temps, and race on `fsp.link`:
      //    Starter A wins `link`, Starter B gets `EEXIST`, unlinks its temp, and reads Starter A's token!
      const memDir = join(tmp, "mem-race");
      const tokenPath = join(memDir, ".cimedic-store-instance-id");
      const files = new Map<string, Buffer>();
      let linkCalls = 0;
      let existingDestReplacements = 0;
      let bothSawEnoent!: () => void;
      let enoentCount = 0;
      const waitBothEnoent = new Promise<void>((r) => {
        bothSawEnoent = r;
      });
      const unlinkedTmps: string[] = [];

      type ExtendedFsOps = Partial<HostStoreFsPromisesOps> & {
        link?: (existingPath: string, newPath: string) => Promise<void>;
        unlink?: (path: string) => Promise<void>;
      };

      const memFsOps: ExtendedFsOps = {
        lstat: async (p: string) => {
          if (p === memDir) {
            return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, size: 0 };
          }
          const buf = files.get(p);
          if (!buf) {
            const e = new Error("ENOENT") as NodeJS.ErrnoException;
            e.code = "ENOENT";
            throw e;
          }
          return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: buf.length };
        },
        mkdir: async () => undefined,
        realpath: async (p: string) => p,
        readdir: async () => [...files.keys()].map((k) => k.slice(memDir.length + 1)),
        open: async (p: string) => {
          if (p === memDir) {
            return {
              stat: async () => ({ isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, size: 0 }),
              read: async () => ({ bytesRead: 0, buffer: Buffer.alloc(0) }),
              write: async () => ({ bytesWritten: 0 }),
              sync: async () => undefined,
              close: async () => undefined,
            };
          }
          if (p === tokenPath) {
            const existing = files.get(tokenPath);
            if (!existing) {
              enoentCount += 1;
              if (enoentCount >= 2) bothSawEnoent();
              await waitBothEnoent;
              const e = new Error("ENOENT") as NodeJS.ErrnoException;
              e.code = "ENOENT";
              throw e;
            }
            return {
              stat: async () => ({
                isDirectory: () => false,
                isFile: () => true,
                isSymbolicLink: () => false,
                size: existing.length,
              }),
              read: async (buf: Uint8Array, offset: number, length: number, position: number | null) => {
                const start = position ?? 0;
                const slice = existing.subarray(start, start + length);
                buf.set(slice, offset);
                return { bytesRead: slice.length, buffer: buf };
              },
              write: async () => ({ bytesWritten: 0 }),
              sync: async () => undefined,
              close: async () => undefined,
            };
          }
          if (p.includes("identity.tmp.")) {
            let written = Buffer.alloc(0);
            files.set(p, written);
            return {
              stat: async () => ({
                isDirectory: () => false,
                isFile: () => true,
                isSymbolicLink: () => false,
                size: written.length,
              }),
              read: async () => ({ bytesRead: 0, buffer: Buffer.alloc(0) }),
              write: async (data: string | Uint8Array) => {
                const chunk = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
                written = Buffer.concat([written, chunk]);
                files.set(p, written);
                return { bytesWritten: chunk.length };
              },
              sync: async () => undefined,
              close: async () => undefined,
            };
          }
          throw new Error(`unexpected open ${p}`);
        },
        link: async (existingPath: string, newPath: string) => {
          linkCalls += 1;
          if (files.has(newPath)) {
            const e = new Error("EEXIST") as NodeJS.ErrnoException;
            e.code = "EEXIST";
            throw e;
          }
          const data = files.get(existingPath);
          if (!data) {
            const e = new Error("ENOENT") as NodeJS.ErrnoException;
            e.code = "ENOENT";
            throw e;
          }
          files.set(newPath, Buffer.from(data));
        },
        unlink: async (p: string) => {
          if (p === tokenPath && files.has(p)) {
            existingDestReplacements += 1;
          }
          unlinkedTmps.push(p);
          files.delete(p);
        },
      };

      const [idA, idB] = await Promise.all([
        resolvePersistentHostStoreIdentityAsync({
          store: "sqlite",
          dataDir: memDir,
          createIfMissing: true,
          fsOps: memFsOps,
        }),
        resolvePersistentHostStoreIdentityAsync({
          store: "sqlite",
          dataDir: memDir,
          createIfMissing: true,
          fsOps: memFsOps,
        }),
      ]);
      expect(linkCalls, "concurrent first-time publish MUST use async fsp.link").toBe(2);
      expect(existingDestReplacements).toBe(0);
      expect(idB, "loser of link EEXIST race MUST read and return winner identity").toBe(idA);
      expect([...files.keys()], "0 temp files may remain after concurrent link race").toEqual([tokenPath]);
      expect(unlinkedTmps.length).toBe(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1 C1: aborting during async fsp.link rejects immediately with ABORT_ERR and cleans up temp file", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r19-01-abort-link-"));
    try {
      const memDir = join(tmp, "mem-abort-link");
      const tokenPath = join(memDir, ".cimedic-store-instance-id");
      const ac = new AbortController();
      let linkEntered = false;
      let resolveLink: (() => void) | null = null;
      const unlinked: string[] = [];

      type ExtendedFsOps = Partial<HostStoreFsPromisesOps> & {
        link?: (existingPath: string, newPath: string) => Promise<void>;
        unlink?: (path: string) => Promise<void>;
      };

      const fsOps: ExtendedFsOps = {
        lstat: async () => ({ isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, size: 0 }),
        mkdir: async () => undefined,
        realpath: async (p: string) => p,
        readdir: async () => [],
        open: async (p: string) => {
          if (p === tokenPath) {
            const e = new Error("ENOENT") as NodeJS.ErrnoException;
            e.code = "ENOENT";
            throw e;
          }
          if (p.includes("identity.tmp.")) {
            return {
              stat: async () => ({ isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: 65 }),
              read: async () => ({ bytesRead: 0, buffer: Buffer.alloc(0) }),
              write: async () => ({ bytesWritten: 65 }),
              sync: async () => undefined,
              close: async () => undefined,
            };
          }
          throw new Error(`unexpected open ${p}`);
        },
        link: async () => {
          linkEntered = true;
          await new Promise<void>((res) => {
            resolveLink = res;
          });
        },
        unlink: async (p: string) => {
          unlinked.push(p);
        },
      };

      const p = resolvePersistentHostStoreIdentityAsync({
        store: "sqlite",
        dataDir: memDir,
        createIfMissing: true,
        signal: ac.signal,
        fsOps,
      });
      p.catch(() => undefined);

      await new Promise<void>((r) => setTimeout(r, 15));
      expect(linkEntered, "publish MUST call async fsp.link instead of sync renameSync").toBe(true);
      ac.abort();
      await expect(p).rejects.toThrow(/aborted/i);
      resolveLink?.();
      await new Promise<void>((r) => setTimeout(r, 20));
      expect(unlinked.some((u) => u.includes("identity.tmp."))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
