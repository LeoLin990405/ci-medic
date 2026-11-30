// R16-03 Canon TDD regression tests (A1 #3 / A2 #4: C7-KILL-03, C7-KILL-03b [resume]):
// Creating a fresh multi-level `dataDir` (`base/l1/l2/data`):
// 1. If `fsync` of a created ancestor or `dirname(dataDir)` (`base`, `l1`, `l2`) fails after `mkdir`,
//    `kill --all` MUST abort with 0 HTTP POSTs even though `l1/l2/data` now exist on disk.
// 2. Subsequent retry when `dataDir` already exists (`!created`) MUST NOT skip syncing `base -> l1 -> l2 -> dataDir`:
//    while `fsync(base)` still fails, retry MUST still send 0 POSTs; once `fsync` recovers, ALL ancestor dirs
//    (`base`, `l1`, `l2`, `dataDir`, `cli`, `pending-kill`) MUST be fsynced BEFORE POST, and lost-receipt
//    `kill --resume` must also fsync the full ancestor chain + record file before replaying the same key.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createTraceService } from "../../../src/audit/index.js";
import {
  ApiClientFactory,
  createHttpServer,
  EXIT_CODES,
  listPendingKills,
  runCli,
  type ControlHttpServer,
  type HttpFetchLike,
} from "../../../src/control/index.js";
import { createGoalService } from "../../../src/orchestration/index.js";
import type { Logger, Telemetry } from "../../../src/shared-kernel/index.js";
import { createInMemoryTestHostPorts } from "./inmemory-host-harness.js";

const REPO_ROOT = resolve(process.cwd());
const OPENAPI_YAML = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const OPERATOR_TOK = "r16-03-operator-token-long";
const ADMIN_TOK = "r16-03-admin-token-long";
const VIEWER_TOK = "r16-03-viewer-token-long";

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

function makeIo() {
  let stdout = "";
  let stderr = "";
  return {
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    io: {
      stdout(s: string) {
        stdout += s;
      },
      stderr(s: string) {
        stderr += s;
      },
      isTTY: false,
    },
  };
}

function createInjectFetch(
  server: ControlHttpServer,
  opts?: { readonly onPost?: () => void; readonly dropFirstKillReceipt?: boolean },
): HttpFetchLike {
  let droppedOnce = false;
  return (async (input, init) => {
    const rawUrl = String(input);
    const u = new URL(rawUrl);
    const headers: Record<string, string> = { host: "127.0.0.1:8787" };
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
      }
    }
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "POST" && u.pathname.endsWith("/kill")) {
      opts?.onPost?.();
    }
    const res = await server.inject({
      method,
      url: `${u.pathname}${u.search}`,
      headers,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    });
    if (opts?.dropFirstKillReceipt && !droppedOnce && method === "POST" && u.pathname === "/v1/kill") {
      droppedOnce = true;
      throw new TypeError("simulated lost receipt after server registration");
    }
    const hdrMap = new Map<string, string>();
    for (const [k, v] of Object.entries(res.headers)) {
      if (typeof v === "string") hdrMap.set(k.toLowerCase(), v);
      else if (Array.isArray(v)) hdrMap.set(k.toLowerCase(), v.join(", "));
    }
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      headers: {
        get(name: string): string | null {
          return hdrMap.get(name.toLowerCase()) ?? null;
        },
      },
      async text(): Promise<string> {
        return res.text;
      },
    };
  }) as HttpFetchLike;
}

describe("R16-03 CLI multi-level dataDir ancestor directory entry fsync continuity", () => {
  it("A1 #3 / A2 #4: retry on already-existing multi-level dataDir unconditionally fsyncs parent & created ancestors before POST and on kill --resume", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r16-03-ancestor-fsync-"));
    const hostDataDir = join(tmp, "host-data");
    mkdirSync(hostDataDir, { recursive: true, mode: 0o700 });

    const baseDir = join(tmp, "durable-base");
    mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    // Fresh multi-level dataDir that does NOT exist yet!
    const l1Dir = join(baseDir, "l1");
    const l2Dir = join(l1Dir, "l2");
    const cliDataDir = join(l2Dir, "data");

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
      allowNonLoopback: false,
      logger: noopLogger(),
      telemetry: noopTelemetry(),
      goalService,
      traceService,
      readiness: ports.readiness,
      auditSink: ports.auditSink,
      requireWriteConfinement: false,
      storeIdentity: "sqlite:r16-03-ancestor-test",
    });

    try {
      const origin = "http://127.0.0.1:18963";
      // Seed 1 goal
      const reqFile = join(tmp, "req.json");
      writeFileSync(
        reqFile,
        JSON.stringify({
          idempotency_key: "r16-03-goal-key",
          body: {
            trigger: "manual",
            objective: "Ancestor Fsync Goal",
            target: {
              kind: "local-fixture",
              fixture: "shop",
              scenario: "off-by-one",
              base_commit: "d4ebec1ec6f7ea39eb68f8075baf2d6af1890667",
              allowed_scope: ["src/**"],
            },
            acceptance: { command_id: "test" },
            evidence_inline: [{ kind: "ci_log", content: "FAIL Ancestor Fsync Goal" }],
          },
        }),
        { mode: 0o600 },
      );
      const seedApi = ApiClientFactory.create("http", {
        baseUrl: origin,
        fetchImpl: createInjectFetch(server),
        retryDelaysMs: [],
      }).port;
      const seedIo = makeIo();
      const seedCode = await runCli(["goal", "submit", "--request-file", reqFile], {
        env: { CIMEDIC_API_URL: origin, CIMEDIC_DATA_DIR: hostDataDir, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
        cwd: tmp,
        io: seedIo.io,
        apiClient: seedApi,
      });
      expect(seedCode, seedIo.stderr).toBe(EXIT_CODES.SUCCESS);

      const canonicalBase = realpathSync(baseDir);
      let postCount = 0;
      const apiWithCount = ApiClientFactory.create("http", {
        baseUrl: origin,
        fetchImpl: createInjectFetch(server, {
          onPost: () => {
            postCount += 1;
          },
          dropFirstKillReceipt: true,
        }),
        retryDelaysMs: [],
      }).port;

      // Attempt 1: Fresh multi-level dataDir (`base/l1/l2/data`).
      // Allow `mkdir` of `l1/l2/data`, then FAIL `fsync` of `dirname(dataDir)` (`l2`)!
      // Result: `l1/l2/data` now EXIST on disk, Attempt 1 fails with 0 POSTs!
      const io1 = makeIo();
      const code1 = await runCli(["kill", "--all"], {
        env: { CIMEDIC_API_URL: origin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: io1.io,
        apiClient: apiWithCount,
        stateFsOps: {
          fsyncFileSync: () => undefined,
          fsyncDirSync: (_fd, dirPath) => {
            if (dirPath === join(canonicalBase, "l1", "l2") && existsSync(cliDataDir)) {
              const e = new Error("EIO: parent dir fsync failed after mkdir(dataDir)") as NodeJS.ErrnoException;
              e.code = "EIO";
              throw e;
            }
          },
        },
      });
      expect(code1).not.toBe(EXIT_CODES.SUCCESS);
      expect(postCount, "Attempt 1 MUST send 0 POSTs when dirname(dataDir) fsync fails").toBe(0);
      // Confirm `dataDir` now already exists on disk!
      const canonicalL1 = realpathSync(l1Dir);
      const canonicalL2 = realpathSync(l2Dir);
      const canonicalData = realpathSync(cliDataDir);

      // Attempt 2: Retry while `fsync(baseDir)` STILL fails!
      // Because `dataDir` already exists (`!created`), old code skipped syncing `base/l1/l2` and sent POST!
      const io2 = makeIo();
      const code2 = await runCli(["kill", "--all"], {
        env: { CIMEDIC_API_URL: origin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: io2.io,
        apiClient: apiWithCount,
        stateFsOps: {
          fsyncFileSync: () => undefined,
          fsyncDirSync: (_fd, dirPath) => {
            if (dirPath === canonicalBase) {
              const e = new Error("EIO: durable-base ancestor fsync still failing") as NodeJS.ErrnoException;
              e.code = "EIO";
              throw e;
            }
          },
        },
      });
      expect(code2).not.toBe(EXIT_CODES.SUCCESS);
      expect(
        postCount,
        "Attempt 2 retry MUST send 0 POSTs while ancestor durable-base fsync is still failing",
      ).toBe(0);

      // Attempt 3: Ancestor fsync recovers; first POST registers on server then drops receipt!
      // Verify ALL ancestor dirs (`base`, `l1`, `l2`, `data`, `cli`, `pending-kill`) were fsynced BEFORE POST!
      const syncedBeforePost3: string[] = [];
      const io3 = makeIo();
      const code3 = await runCli(["kill", "--all"], {
        env: { CIMEDIC_API_URL: origin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: io3.io,
        apiClient: apiWithCount,
        stateFsOps: {
          fsyncFileSync: () => undefined,
          fsyncDirSync: (_fd, dirPath) => {
            if (postCount === 0) {
              syncedBeforePost3.push(dirPath);
            }
          },
        },
      });
      expect(code3).toBe(EXIT_CODES.API_UNREACHABLE);
      expect(postCount).toBe(1);
      for (const requiredDir of [
        canonicalBase,
        canonicalL1,
        canonicalL2,
        canonicalData,
        join(canonicalData, "cli"),
        join(canonicalData, "cli", "pending-kill"),
      ]) {
        expect(
          syncedBeforePost3.includes(requiredDir),
          `Attempt 3 retry MUST fsync ${requiredDir} before POST; got=${JSON.stringify(syncedBeforePost3)}`,
        ).toBe(true);
      }
      expect(listPendingKills(cliDataDir)).toHaveLength(1);

      // Attempt 4: `kill --resume` MUST ALSO fsync full ancestor chain (`base`, `l1`, `l2`, `data`, `cli`, `pending-kill`)
      // before replaying POST with the same key and confirming cleanly!
      const syncedBeforeResumePost: string[] = [];
      const io4 = makeIo();
      const code4 = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: origin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: io4.io,
        apiClient: apiWithCount,
        pollIntervalMs: 5,
        killConfirmTimeoutMs: 2_000,
        stateFsOps: {
          fsyncFileSync: () => undefined,
          fsyncDirSync: (_fd, dirPath) => {
            if (postCount === 1) {
              syncedBeforeResumePost.push(dirPath);
            }
          },
        },
      });
      expect(code4, io4.stderr).toBe(EXIT_CODES.SUCCESS);
      expect(postCount).toBe(2);
      for (const requiredDir of [
        canonicalBase,
        canonicalL1,
        canonicalL2,
        canonicalData,
        join(canonicalData, "cli"),
        join(canonicalData, "cli", "pending-kill"),
      ]) {
        expect(
          syncedBeforeResumePost.includes(requiredDir),
          `kill --resume MUST fsync ${requiredDir} before POST; got=${JSON.stringify(syncedBeforeResumePost)}`,
        ).toBe(true);
      }
      expect(listPendingKills(cliDataDir)).toHaveLength(0);
    } finally {
      await server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
