// R17-04 Canon TDD regression tests (A2 #5 / A1 Imp #1: C7-API-11, C7-API-10):
// 1. Stalled SQLite/host store identity initialization during `src/main.ts` startup MUST respect
//    SIGTERM/SIGINT abort signals + bounded startup timeout and exit cleanly (< 10s, code 0) instead
//    of hanging indefinitely before `server.close()`.
// 2. When `fs.promises.open()` loses an abort/timeout race inside `resolvePersistentHostStoreIdentityAsync`
//    (across read, create, and directory-fsync open paths), any late-resolving `FileHandle` MUST be closed
//    immediately (`fh.close()`) with zero FD leaks.
// 3. When an async `storeIdentity` call exceeds its deadline in `createHttpServer`, a late resolution MUST
//    NEVER overwrite `/healthz`'s cached `X-Cimedic-Store-Instance-Id` snapshot.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createHttpServer,
  resolvePersistentHostStoreIdentityAsync,
  type HostStoreFsPromisesOps,
} from "../../../src/control/index.js";
import { createGoalService } from "../../../src/orchestration/index.js";
import { createTraceService } from "../../../src/audit/index.js";
import type { Logger, Telemetry } from "../../../src/shared-kernel/index.js";

const REPO_ROOT = resolve(process.cwd());
const OPENAPI_YAML = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");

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

function makeMinimalHttpServer(opts: {
  initialStoreIdentity: string;
  readinessCheckTimeoutMs: number;
  storeIdentity: (signal?: AbortSignal) => Promise<string>;
}) {
  const unavailable = () => Promise.reject(new Error("store_unavailable"));
  const goalService = createGoalService({
    store: {
      findGoalByExternalRef: unavailable,
      countActiveGoals: unavailable,
      createGoal: unavailable,
      getGoal: unavailable,
      readEvents: unavailable,
      requestKill: unavailable,
      resumeKill: unavailable,
    },
    artifactStore: {
      putBlob: unavailable,
      getBlob: unavailable,
    },
    fixtureLoader: {
      loadTrustedLock: () => {
        throw new Error("unavailable");
      },
      loadFixtureManifest: () => {
        throw new Error("unavailable");
      },
    },
    flags: {},
    knownSecrets: [],
    maxActiveGoals: 1,
  });
  const traceService = createTraceService({
    reader: {
      getGoal: unavailable,
      readEvents: unavailable,
      listGoals: unavailable,
    },
    clock: { now: () => new Date().toISOString() },
  });
  return createHttpServer({
    openApiYaml: OPENAPI_YAML,
    tokens: { viewer: "v-tok", operator: "o-tok", admin: "a-tok" },
    knownSecrets: ["v-tok", "o-tok", "a-tok"],
    allowNonLoopback: false,
    logger: noopLogger(),
    telemetry: noopTelemetry(),
    goalService,
    traceService,
    readiness: {
      checkDb: async () => false,
      checkScheduler: async () => false,
    },
    auditSink: { record: async () => undefined },
    initialStoreIdentity: opts.initialStoreIdentity,
    readinessCheckTimeoutMs: opts.readinessCheckTimeoutMs,
    writeBudgetMs: opts.readinessCheckTimeoutMs,
    storeIdentity: opts.storeIdentity,
  });
}

describe("R17-04 signal-abortable startup identity init, late FileHandle cleanup, and stale healthz cache guard", () => {
  it("A2 #5: real src/main.ts entrypoint aborts stalled startup SQLite identity I/O on SIGTERM and exits cleanly within < 2.5s", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r17-04-main-startup-abort-"));
    try {
      const dataDir = join(tmp, "data");
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const stalledMarker = join(tmp, "identity-io-stalled.flag");
      const preloadPath = join(tmp, "stall-startup-identity-preload.mjs");
      writeFileSync(
        preloadPath,
        [
          `import * as fs from "node:fs";`,
          `import { registerHooks } from "node:module";`,
          `const marker = ${JSON.stringify(stalledMarker)};`,
          `registerHooks({`,
          `  load(url, context, nextLoad) {`,
          `    const loaded = nextLoad(url, context);`,
          `    if (url.endsWith("/src/infra/config.ts") && typeof loaded.source === "string") {`,
          `      return {`,
          `        ...loaded,`,
          `        source: loaded.source.replace('if (values["store"] === "sqlite") return fail("store sqlite not available");', ""),`,
          `      };`,
          `    }`,
          `    return loaded;`,
          `  },`,
          `});`,
          `const origOpen = fs.promises.open.bind(fs.promises);`,
          `fs.promises.open = function patchedOpen(p, ...rest) {`,
          `  if (typeof p === "string" && (p.includes(".cimedic-store-instance-id") || p.includes("identity.tmp."))) {`,
          `    fs.writeFileSync(marker, "STALLED\\n");`,
          `    return new Promise(() => { setTimeout(() => {}, 60_000); });`,
          `  }`,
          `  return origOpen(p, ...rest);`,
          `};`,
        ].join("\n"),
        { mode: 0o600 },
      );

      const child = spawn(process.execPath, ["--import", preloadPath, join(REPO_ROOT, "src/main.ts")], {
        cwd: REPO_ROOT,
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          NODE_ENV: "test",
          DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/cimedic",
          CIMEDIC_LLM_PROVIDER: "anthropic",
          CIMEDIC_LLM_MODEL: "claude-sonnet-4-20250514",
          ANTHROPIC_API_KEY: "sk-ant-test-r17-04-dummy-secret-value-123456",
          CIMEDIC_STORE: "sqlite",
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_API_BIND: "127.0.0.1",
          CIMEDIC_API_PORT: "18741",
          CIMEDIC_TOKEN_VIEWER: "r17-04-viewer-secret-token-0123456789abcdef",
          CIMEDIC_TOKEN_OPERATOR: "r17-04-operator-secret-token-0123456789abcdef",
          CIMEDIC_TOKEN_ADMIN: "r17-04-admin-secret-token-0123456789abcdef",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdoutBuf = "";
      let stderrBuf = "";
      child.stdout.on("data", (c: Buffer) => {
        stdoutBuf += c.toString("utf8");
      });
      child.stderr.on("data", (c: Buffer) => {
        stderrBuf += c.toString("utf8");
      });

      const exitP = new Promise<{ code: number | null; signal: string | null }>((resFn) => {
        child.once("exit", (code, signal) => resFn({ code, signal }));
      });

      try {
        // Wait until src/main.ts has emitted the config line AND stalled inside startup store identity I/O.
        const waitDeadline = Date.now() + 8_000;
        while (Date.now() < waitDeadline) {
          if (stdoutBuf.includes('"config"') && existsSync(stalledMarker)) {
            break;
          }
          if (child.exitCode !== null) {
            break;
          }
          await new Promise<void>((r) => setTimeout(r, 25));
        }
        expect(
          existsSync(stalledMarker),
          `src/main.ts must reach startup store identity open(); stdout=${stdoutBuf} stderr=${stderrBuf}`,
        ).toBe(true);

        const sigtermAt = Date.now();
        child.kill("SIGTERM");

        const outcome = await Promise.race([
          exitP.then((r) => ({ kind: "exited" as const, ...r, elapsedMs: Date.now() - sigtermAt })),
          new Promise<{ kind: "timeout" }>((r) => setTimeout(() => r({ kind: "timeout" }), 2_500)),
        ]);

        expect(
          outcome.kind,
          `src/main.ts hung on stalled startup identity I/O after SIGTERM (stderr=${stderrBuf})`,
        ).toBe("exited");
        if (outcome.kind === "exited") {
          expect(outcome.code, `expected clean exit code 0 on SIGTERM; stderr=${stderrBuf}`).toBe(0);
          expect(outcome.elapsedMs).toBeLessThan(2_500);
        }
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          await Promise.race([exitP, new Promise<void>((r) => setTimeout(r, 500))]);
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 Imp #1: closes late-resolving FileHandle immediately when fs.promises.open() loses an abort/timeout race", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r17-04-late-fh-"));
    try {
      const dataDir = join(tmp, "data");
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });

      for (const mode of ["read", "create", "dir-fsync"] as const) {
        let resolveLateOpen: ((fh: {
          stat: () => Promise<{ isDirectory: () => boolean; isFile: () => boolean; isSymbolicLink: () => boolean; size: number }>;
          read: () => Promise<{ bytesRead: number; buffer: Uint8Array }>;
          write: () => Promise<{ bytesWritten: number }>;
          sync: () => Promise<void>;
          close: () => Promise<void>;
        }) => void) | null = null;
        let closedCount = 0;

        const fakeFh = {
          stat: async () => ({
            isDirectory: () => mode === "dir-fsync",
            isFile: () => mode !== "dir-fsync",
            isSymbolicLink: () => false,
            size: 64,
          }),
          read: async () => ({ bytesRead: 0, buffer: Buffer.alloc(0) }),
          write: async () => ({ bytesWritten: 65 }),
          sync: async () => undefined,
          close: async () => {
            closedCount += 1;
          },
        };

        const ac = new AbortController();
        const fsOps: Partial<HostStoreFsPromisesOps> = {
          lstat: async (p: string) => {
            if (mode === "dir-fsync" && p === dataDir) {
              const e = new Error("ENOENT") as NodeJS.ErrnoException;
              e.code = "ENOENT";
              throw e;
            }
            return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, size: 0 };
          },
          mkdir: async () => undefined,
          realpath: async (p: string) => p,
          readdir: async () => [],
          open: async () =>
            await new Promise<typeof fakeFh>((resFn) => {
              resolveLateOpen = resFn;
            }),
        };

        const p = resolvePersistentHostStoreIdentityAsync({
          store: "sqlite",
          dataDir,
          createIfMissing: mode !== "read",
          signal: ac.signal,
          fsOps,
        });

        // Wait a tick for `open()` to be entered, then abort BEFORE `open()` resolves!
        await new Promise<void>((r) => setTimeout(r, 15));
        expect(resolveLateOpen, `mode=${mode} must have entered fsOps.open()`).not.toBeNull();
        ac.abort();
        await expect(p, `mode=${mode} must reject with abort`).rejects.toThrow(/aborted/i);

        // Now resolve the late `open()` handle AFTER abort won the race -> MUST immediately call `fh.close()`!
        resolveLateOpen!(fakeFh);
        await new Promise<void>((r) => setTimeout(r, 20));
        expect(
          closedCount,
          `mode=${mode}: late-resolving FileHandle MUST be closed immediately after losing abort race`,
        ).toBe(1);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1 Imp #1: expired async storeIdentity resolution MUST NOT overwrite /healthz cached instance ID", async () => {
    let resolveLateIdentity: ((id: string) => void) | null = null;
    const server = makeMinimalHttpServer({
      initialStoreIdentity: "sqlite:/data/good:tok=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:files=[]",
      readinessCheckTimeoutMs: 40,
      storeIdentity: async () =>
        await new Promise<string>((resFn) => {
          resolveLateIdentity = resFn;
        }),
    });
    try {
      // 1. Capture the valid cached `/healthz` store instance ID from `initialStoreIdentity`.
      const h1 = await server.inject({ method: "GET", url: "/healthz", headers: { host: "127.0.0.1:8080" } });
      expect(h1.status).toBe(200);
      const initialHeader = h1.headers["x-cimedic-instance-id"];
      expect(typeof initialHeader).toBe("string");
      expect(String(initialHeader).length).toBeGreaterThan(0);

      // 2. Trigger a live store-identity read via `POST /v1/kill` that times out after 40ms!
      const killRes = await server.inject({
        method: "POST",
        url: "/v1/kill",
        headers: {
          host: "127.0.0.1:8080",
          authorization: "Bearer a-tok",
          "content-type": "application/json",
          "idempotency-key": "k-r17-04-timeout",
        },
        payload: { reason: "test-timeout" },
      });
      expect(killRes.status).toBe(503);
      expect(resolveLateIdentity, "live storeIdentity must have been invoked").not.toBeNull();

      // 3. Resolve the EXPIRED promise late with a DIFFERENT identity!
      resolveLateIdentity!("sqlite:/data/stale-expired:tok=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:files=[]");
      await new Promise<void>((r) => setTimeout(r, 30));

      // 4. `/healthz` MUST STILL report the original cached instance ID (NEVER overwritten by the expired call!).
      const h2 = await server.inject({ method: "GET", url: "/healthz", headers: { host: "127.0.0.1:8080" } });
      expect(h2.status).toBe(200);
      expect(
        h2.headers["x-cimedic-instance-id"],
        "expired async storeIdentity MUST NOT overwrite /healthz cached instance ID",
      ).toBe(initialHeader);
    } finally {
      await server.close();
    }
  });
});
