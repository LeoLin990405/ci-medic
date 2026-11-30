// R11-01 TDD regression tests (Auditor 1 C1/C2, Auditor 2 #2: C7-KILL-02, C7-KILL-03, C7-KILL-03b, C1-CFG-01, C1-CON-12):
// 1. Unified WHATWG URL canonicalization: leading-zero ports (:008787 vs :008788), default port stripping,
//    rejection of userinfo/?query/#fragment/non-http(s)/out-of-range ports -> exit 78 with 0 writes & 0 HTTP calls.
// 2. Real HTTP 307/308 redirects refused via redirect: "manual" (wrong target receives 0 requests, record retained).
// 3. Strict HTTP 202 + runtime kill receipt schema validation on initial kill & unreceipted --resume
//    (200, accepted:false, missing/invalid kill_id, missing request_id, missing/invalid goal_ids all fail closed
//    retaining the pending record with original idempotency_key; valid 202 zero-member killAll succeeds).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stoppedKillEvent } from "../../helpers/c1-kill-envelope.js";
import {
  ApiClientFactory,
  EXIT_CODES,
  listPendingKills,
  runCli,
  savePendingKill,
} from "../../../src/control/index.js";
import { canonicalizeApiUrl } from "../../../src/control/adapters/cli/cli-state.js";

const G1 = "g_01JD00000000000000000000A1";
const G2 = "g_01JD00000000000000000000A2";
const KILL_A = "kill-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const KILL_B = "kill-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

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

async function startLocalServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ readonly port: number; readonly url: string; readonly close: () => Promise<void> }> {
  const srv = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = srv.address() as AddressInfo;
  return {
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

describe("R11-01 unified URL canonicalization, redirect:manual refusal, and strict 202 kill receipt validation", () => {
  it("A1 C1: normalizes leading-zero ports identically across URL check & HTTP client, isolates distinct instances, and exits 78 on invalid URLs with 0 writes/requests", async () => {
    // 1. WHATWG URL canonicalization contract
    expect(canonicalizeApiUrl("http://127.0.0.1:008787")).toBe("http://127.0.0.1:8787");
    expect(canonicalizeApiUrl("http://127.0.0.1:008788/")).toBe("http://127.0.0.1:8788");
    expect(canonicalizeApiUrl("http://127.0.0.1:000080/api/")).toBe("http://127.0.0.1/api");
    expect(canonicalizeApiUrl("https://[::1]:000443/")).toBe("https://[::1]");
    expect(canonicalizeApiUrl("http://[::1]:008787/")).toBe("http://[::1]:8787");
    for (const bad of [
      "http://user:secret@127.0.0.1:8787",
      "http://@127.0.0.1:8787",
      "http://127.0.0.1:8787?foo=1",
      "http://127.0.0.1:8787?",
      "http://127.0.0.1:8787#frag",
      "ftp://127.0.0.1:8787",
      "http://127.0.0.1:0",
      "http://127.0.0.1:00000",
      "http://127.0.0.1:65536",
      "http://127.0.0.1:99999",
    ]) {
      expect(canonicalizeApiUrl(bad), `expected null for ${bad}`).toBeNull();
    }

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r11-01-url-"));
    try {
      // 2. Two synthetic instances reached via leading-zero ports (:008787 vs :008788)
      const dataDir = join(tmp, "data");
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const posts8787: string[] = [];
      const posts8788: string[] = [];
      let terminal8787 = false;
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
        const u = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();
        if (u.port === "8787") {
          const hdrs8787 = { get: (n: string) => (n.toLowerCase() === "x-cimedic-instance-id" ? "inst-r11-8787" : null) };
          if (u.pathname === "/healthz") {
            return { ok: true, status: 200, headers: hdrs8787, text: async () => JSON.stringify({ status: "ok" }) };
          }
          if (method === "POST") posts8787.push(u.href);
          if (u.pathname === "/v1/kill") {
            return {
              ok: true,
              status: 202,
              headers: hdrs8787,
              text: async () =>
                JSON.stringify({ accepted: true, request_id: "r_8787", kill_id: KILL_A, goal_ids: [G1] }),
            };
          }
          if (u.pathname.endsWith("/events")) {
            const gid = u.pathname.match(/\/v1\/goals\/([^/]+)\/events/)?.[1] ?? "";
            return {
              ok: true,
              status: 200,
              headers: hdrs8787,
              text: async () =>
                JSON.stringify({
                  events: terminal8787
                    ? [stoppedKillEvent(gid)]
                    : [{ goal_id: gid, goal_seq: 1, type: "goal.started", ts: "2026-11-28T14:00:00Z", payload: {} }],
                  next_after: null,
                }),
            };
          }
          if (/\/v1\/goals\/[^/]+$/.test(u.pathname)) {
            const gid = u.pathname.match(/\/v1\/goals\/([^/]+)$/)?.[1] ?? "";
            return {
              ok: true,
              status: 200,
              headers: hdrs8787,
              text: async () => JSON.stringify({ id: gid, state: terminal8787 ? "stopped" : "classify", last_seq: 1 }),
            };
          }
        }
        if (u.port === "8788") {
          const hdrs8788 = { get: (n: string) => (n.toLowerCase() === "x-cimedic-instance-id" ? "inst-r11-8788" : null) };
          if (u.pathname === "/healthz") {
            return { ok: true, status: 200, headers: hdrs8788, text: async () => JSON.stringify({ status: "ok" }) };
          }
          if (method === "POST") posts8788.push(u.href);
          return {
            ok: true,
            status: 202,
            headers: hdrs8788,
            text: async () => JSON.stringify({ accepted: true, request_id: "r_8788", kill_id: KILL_B, goal_ids: [] }),
          };
        }
        return {
          ok: false,
          status: 404,
          headers: { get: () => null },
          text: async () => JSON.stringify({ error: { code: "not_found", message: "nf" } }),
        };
      }) as unknown as typeof fetch;

      try {
        // Initial kill --all with leading-zero port :008787 times out confirmation -> persists canonical :8787
        const io1 = makeIo();
        const code1 = await runCli(["kill", "--all"], {
          env: {
            CIMEDIC_DATA_DIR: dataDir,
            CIMEDIC_API_URL: "http://127.0.0.1:008787",
            CIMEDIC_TOKEN_ADMIN: "adm-tok-r11-01",
          },
          cwd: tmp,
          io: io1.io,
          killConfirmTimeoutMs: 40,
          pollIntervalMs: 10,
        });
        expect(code1).toBe(EXIT_CODES.NOT_CONFIRMED_IN_TIME);
        expect(posts8787).toEqual(["http://127.0.0.1:8787/v1/kill"]);
        const pending1 = listPendingKills(dataDir);
        expect(pending1).toHaveLength(1);
        expect(pending1[0]!.api_url).toBe("http://127.0.0.1:8787");

        // Switch to :008788 -> MUST fail closed BEFORE POST (0 requests to port 8788!)
        const io2 = makeIo();
        const code2 = await runCli(["kill", "--resume"], {
          env: {
            CIMEDIC_DATA_DIR: dataDir,
            CIMEDIC_API_URL: "http://127.0.0.1:008788",
            CIMEDIC_TOKEN_ADMIN: "adm-tok-r11-01",
          },
          cwd: tmp,
          io: io2.io,
          killConfirmTimeoutMs: 50,
          pollIntervalMs: 10,
        });
        expect(code2).not.toBe(EXIT_CODES.SUCCESS);
        expect(posts8788, "distinct leading-zero instance :008788 MUST receive 0 POSTs").toEqual([]);
        expect(listPendingKills(dataDir)).toHaveLength(1);

        // Resume against equivalent canonical URL (http://127.0.0.1:8787/) -> succeeds & clears record
        terminal8787 = true;
        const io3 = makeIo();
        const code3 = await runCli(["kill", "--resume"], {
          env: {
            CIMEDIC_DATA_DIR: dataDir,
            CIMEDIC_API_URL: "http://127.0.0.1:8787/",
            CIMEDIC_TOKEN_ADMIN: "adm-tok-r11-01",
          },
          cwd: tmp,
          io: io3.io,
          killConfirmTimeoutMs: 200,
          pollIntervalMs: 10,
        });
        expect(code3, `stderr=${io3.stderr}`).toBe(EXIT_CODES.SUCCESS);
        expect(listPendingKills(dataDir)).toHaveLength(0);

        // 3. Invalid URLs MUST exit 78 (CONFIG_ERROR) with 0 pending-kill writes and 0 HTTP requests
        let invalidUrlFetches = 0;
        globalThis.fetch = (async () => {
          invalidUrlFetches += 1;
          throw new Error("fetch MUST NOT be called for invalid api_url");
        }) as unknown as typeof fetch;

        for (const badUrl of [
          "http://user:pw@127.0.0.1:8787",
          "http://127.0.0.1:8787?debug=1",
          "http://127.0.0.1:8787#frag",
          "ftp://127.0.0.1:8787",
          "http://127.0.0.1:0",
          "http://127.0.0.1:65536",
        ]) {
          const badDataDir = mkdtempSync(join(tmp, "bad-url-data-"));
          const ioBad = makeIo();
          const codeBad = await runCli(["kill", "--all"], {
            env: {
              CIMEDIC_DATA_DIR: badDataDir,
              CIMEDIC_API_URL: badUrl,
              CIMEDIC_TOKEN_ADMIN: "adm-tok-r11-01",
            },
            cwd: tmp,
            io: ioBad.io,
          });
          expect(codeBad, `badUrl=${badUrl} stderr=${ioBad.stderr}`).toBe(EXIT_CODES.CONFIG_ERROR);
          expect(listPendingKills(badDataDir), `badUrl=${badUrl} must write 0 pending kills`).toHaveLength(0);
          expect(ioBad.stderr).not.toContain("pw@");
        }
        expect(invalidUrlFetches).toBe(0);
      } finally {
        globalThis.fetch = origFetch;
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A2 #2: refuses HTTP 307 and 308 redirects with redirect:manual so wrong target receives 0 requests and pending-kill is retained", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r11-01-redirect-"));
    const targetBRequests: Array<{ method: string; url: string }> = [];
    let redirectStatus = 307;

    let serverAUrl = "http://127.0.0.1:18791";
    let closeServers = async () => undefined as void;
    let fallbackApiClient: ReturnType<typeof ApiClientFactory.create>["port"] | undefined;

    try {
      const serverB = await startLocalServer((req, res) => {
        targetBRequests.push({ method: req.method ?? "", url: req.url ?? "" });
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: true, request_id: "r_b", kill_id: KILL_B, goal_ids: [] }));
      });
      try {
        const serverA = await startLocalServer((req, res) => {
          if (req.method === "GET" && req.url === "/healthz") {
            res.writeHead(200, {
              "content-type": "application/json",
              "x-cimedic-instance-id": "inst_r11_01_redirect_source",
            });
            res.end('{"status":"ok"}');
            return;
          }
          res.writeHead(redirectStatus, { location: `${serverB.url}${req.url ?? "/v1/kill"}` });
          res.end();
        });
        serverAUrl = serverA.url;
        closeServers = async () => {
          await serverA.close();
          await serverB.close();
        };
      } catch (innerErr) {
        await serverB.close();
        throw innerErr;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EACCES") {
        rmSync(tmp, { recursive: true, force: true });
        throw err;
      }
      // Restricted sandbox disallows loopback TCP listen (EPERM): preserve exact redirect: "manual" contract in-process!
      fallbackApiClient = ApiClientFactory.create("http", {
        baseUrl: serverAUrl,
        retryDelaysMs: [],
        fetchImpl: async (url, init) => {
          const u = new URL(url);
          if ((init?.method ?? "GET").toUpperCase() === "GET" && u.pathname === "/healthz") {
            return {
              ok: true,
              status: 200,
              headers: {
                get(name: string) {
                  return name.toLowerCase() === "x-cimedic-instance-id" ? "inst_r11_01_redirect_source" : null;
                },
              },
              text: async () => '{"status":"ok"}',
            };
          }
          const location = `http://127.0.0.1:18792${u.pathname}`;
          if (init?.redirect !== "manual") {
            targetBRequests.push({ method: init?.method ?? "GET", url: u.pathname });
            return {
              ok: true,
              status: 202,
              text: async () => JSON.stringify({ accepted: true, request_id: "r_b", kill_id: KILL_B, goal_ids: [] }),
            };
          }
          return {
            ok: false,
            status: redirectStatus,
            headers: {
              get(name: string) {
                return name.toLowerCase() === "location" ? location : null;
              },
            },
            text: async () => "",
          };
        },
      }).port;
    }

    try {
      // 1. Initial kill --all against 307 redirect -> fails closed, 0 requests to Target B, record retained!
      const dataDir307 = join(tmp, "data-307");
      mkdirSync(dataDir307, { recursive: true, mode: 0o700 });
      const io307 = makeIo();
      const code307 = await runCli(["kill", "--all"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir307,
          CIMEDIC_API_URL: serverAUrl,
          CIMEDIC_TOKEN_ADMIN: "adm-tok-redirect-test",
        },
        cwd: tmp,
        io: io307.io,
        ...(fallbackApiClient ? { apiClient: fallbackApiClient } : {}),
        killConfirmTimeoutMs: 200,
        pollIntervalMs: 10,
      });
      expect(code307, `stdout=${io307.stdout} stderr=${io307.stderr}`).not.toBe(EXIT_CODES.SUCCESS);
      expect(targetBRequests, "Target B MUST receive 0 requests on 307 redirect").toEqual([]);
      const pending307 = listPendingKills(dataDir307);
      expect(pending307, "pending-kill record MUST be retained after refused 307").toHaveLength(1);
      expect(pending307[0]!.kill_id).toBeUndefined();

      // 2. kill --resume against 308 redirect -> fails closed, 0 requests to Target B, record retained with original key!
      redirectStatus = 308;
      const origKey = pending307[0]!.idempotency_key;
      const io308 = makeIo();
      const code308 = await runCli(["kill", "--resume"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir307,
          CIMEDIC_API_URL: serverAUrl,
          CIMEDIC_TOKEN_ADMIN: "adm-tok-redirect-test",
        },
        cwd: tmp,
        io: io308.io,
        ...(fallbackApiClient ? { apiClient: fallbackApiClient } : {}),
        killConfirmTimeoutMs: 200,
        pollIntervalMs: 10,
      });
      expect(code308, `stdout=${io308.stdout} stderr=${io308.stderr}`).not.toBe(EXIT_CODES.SUCCESS);
      expect(targetBRequests, "Target B MUST receive 0 requests on 308 redirect").toEqual([]);
      const pending308 = listPendingKills(dataDir307);
      expect(pending308).toHaveLength(1);
      expect(pending308[0]!.idempotency_key).toBe(origKey);
      expect(pending308[0]!.kill_id).toBeUndefined();
    } finally {
      await closeServers();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1 C2: requires HTTP 202 and runtime-valid kill receipt on initial kill & unreceipted --resume, while accepting valid 202 zero-member killAll", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r11-01-receipt-"));
    try {
      const invalidCases: ReadonlyArray<{
        readonly label: string;
        readonly status: number;
        readonly body: Record<string, unknown>;
      }> = [
        {
          label: "HTTP 200 with otherwise valid body",
          status: 200,
          body: { accepted: true, request_id: "r_200", kill_id: KILL_A, goal_ids: [] },
        },
        {
          label: "HTTP 202 with accepted: false and empty goal_ids",
          status: 202,
          body: { accepted: false, request_id: "r_false", kill_id: KILL_A, goal_ids: [] },
        },
        {
          label: "HTTP 202 missing kill_id",
          status: 202,
          body: { accepted: true, request_id: "r_nokill", goal_ids: [] },
        },
        {
          label: "HTTP 202 malformed kill_id",
          status: 202,
          body: { accepted: true, request_id: "r_badkill", kill_id: "kill-not-hex", goal_ids: [] },
        },
        {
          label: "HTTP 202 missing request_id",
          status: 202,
          body: { accepted: true, kill_id: KILL_A, goal_ids: [] },
        },
        {
          label: "HTTP 202 missing goal_ids on global kill",
          status: 202,
          body: { accepted: true, request_id: "r_nogids", kill_id: KILL_A },
        },
        {
          label: "HTTP 202 invalid goal_id entry in goal_ids",
          status: 202,
          body: { accepted: true, request_id: "r_badgid", kill_id: KILL_A, goal_ids: ["not-a-goal-id"] },
        },
        {
          label: "HTTP 200 accepted:false missing kill_id goal_ids:[] (Auditor 1 exact repro)",
          status: 200,
          body: { accepted: false, goal_ids: [] },
        },
      ];

      const hdrsR11Receipt = {
        get: (n: string) => (n.toLowerCase() === "x-cimedic-instance-id" ? "inst-r11-receipt" : null),
      };

      // 1. Initial `kill --all` against every invalid receipt -> non-zero exit & pending record retained without fake kill_id/goal_ids
      for (const tc of invalidCases) {
        const dataDir = mkdtempSync(join(tmp, "init-all-"));
        const api = ApiClientFactory.create("http", {
          baseUrl: "http://127.0.0.1:19950",
          retryDelaysMs: [1],
          fetchImpl: async (url) => {
            if (url.endsWith("/healthz")) {
              return { ok: true, status: 200, headers: hdrsR11Receipt, text: async () => JSON.stringify({ status: "ok" }) };
            }
            return {
              ok: tc.status >= 200 && tc.status < 300,
              status: tc.status,
              headers: hdrsR11Receipt,
              text: async () => JSON.stringify(tc.body),
            };
          },
        }).port;

        const io = makeIo();
        const code = await runCli(["kill", "--all"], {
          env: {
            CIMEDIC_DATA_DIR: dataDir,
            CIMEDIC_API_URL: "http://127.0.0.1:19950",
            CIMEDIC_TOKEN_ADMIN: "adm-tok",
          },
          cwd: tmp,
          io: io.io,
          apiClient: api,
          killConfirmTimeoutMs: 100,
          pollIntervalMs: 10,
        });
        expect(code, `initial kill --all [${tc.label}] must exit non-zero`).not.toBe(EXIT_CODES.SUCCESS);
        const pending = listPendingKills(dataDir);
        expect(pending, `initial kill --all [${tc.label}] must retain pending record`).toHaveLength(1);
        expect(pending[0]!.kill_id, `[${tc.label}] must NOT persist unverified kill_id`).toBeUndefined();
        expect(pending[0]!.goal_ids, `[${tc.label}] must NOT persist unverified goal_ids`).toBeUndefined();
      }

      // 2. Unreceipted `kill --resume` (bound to instance_id, no kill_id/goal_ids recorded yet) against invalid receipts -> retains original key & record!
      for (const tc of [invalidCases[0]!, invalidCases[1]!, invalidCases[2]!, invalidCases[5]!, invalidCases[7]!]) {
        const dataDir = mkdtempSync(join(tmp, "resume-unreceipted-"));
        const origKey = "cli-kill-all-unreceipted-01";
        savePendingKill(dataDir, {
          idempotency_key: origKey,
          scope: "global",
          actor_role: "admin",
          api_url: "http://127.0.0.1:19950",
          instance_id: "inst-r11-receipt",
        });
        const recPath = join(dataDir, "cli", "pending-kill", `${origKey}.json`);
        const api = ApiClientFactory.create("http", {
          baseUrl: "http://127.0.0.1:19950",
          retryDelaysMs: [1],
          fetchImpl: async (url) => {
            if (url.endsWith("/healthz")) {
              return { ok: true, status: 200, headers: hdrsR11Receipt, text: async () => JSON.stringify({ status: "ok" }) };
            }
            return {
              ok: tc.status >= 200 && tc.status < 300,
              status: tc.status,
              headers: hdrsR11Receipt,
              text: async () => JSON.stringify(tc.body),
            };
          },
        }).port;

        const io = makeIo();
        const code = await runCli(["kill", "--resume"], {
          env: {
            CIMEDIC_DATA_DIR: dataDir,
            CIMEDIC_API_URL: "http://127.0.0.1:19950",
            CIMEDIC_TOKEN_ADMIN: "adm-tok",
          },
          cwd: tmp,
          io: io.io,
          apiClient: api,
          killConfirmTimeoutMs: 100,
          pollIntervalMs: 10,
        });
        expect(code, `resume [${tc.label}] must exit non-zero`).not.toBe(EXIT_CODES.SUCCESS);
        expect(existsSync(recPath), `resume [${tc.label}] MUST retain pending record`).toBe(true);
        const saved = JSON.parse(readFileSync(recPath, "utf8")) as Record<string, unknown>;
        expect(saved["idempotency_key"]).toBe(origKey);
        expect(saved["kill_id"]).toBeUndefined();
        expect(saved["goal_ids"]).toBeUndefined();
      }

      // 3. Single-goal `kill <id>` also rejects HTTP 200 and malformed 202 receipt, retaining pending record!
      const singleDataDir = join(tmp, "single-invalid");
      mkdirSync(singleDataDir, { recursive: true, mode: 0o700 });
      const apiSingleBad = ApiClientFactory.create("http", {
        baseUrl: "http://127.0.0.1:19950",
        retryDelaysMs: [1],
        fetchImpl: async (url) => {
          if (url.endsWith("/healthz")) {
            return { ok: true, status: 200, headers: hdrsR11Receipt, text: async () => JSON.stringify({ status: "ok" }) };
          }
          return {
            ok: true,
            status: 200,
            headers: hdrsR11Receipt,
            text: async () => JSON.stringify({ accepted: true, request_id: "r_200", kill_id: KILL_A }),
          };
        },
      }).port;
      const ioSingle = makeIo();
      const codeSingle = await runCli(["kill", G1], {
        env: {
          CIMEDIC_DATA_DIR: singleDataDir,
          CIMEDIC_API_URL: "http://127.0.0.1:19950",
          CIMEDIC_TOKEN_OPERATOR: "op-tok",
        },
        cwd: tmp,
        io: ioSingle.io,
        apiClient: apiSingleBad,
      });
      expect(codeSingle).not.toBe(EXIT_CODES.SUCCESS);
      expect(listPendingKills(singleDataDir)).toHaveLength(1);
      expect(listPendingKills(singleDataDir)[0]!.kill_id).toBeUndefined();

      // 4. Valid HTTP 202 zero-member global kill receipt -> succeeds cleanly (exit 0) and deletes pending record!
      const validZeroDir = join(tmp, "valid-zero-members");
      mkdirSync(validZeroDir, { recursive: true, mode: 0o700 });
      const apiValidZero = ApiClientFactory.create("http", {
        baseUrl: "http://127.0.0.1:19950",
        retryDelaysMs: [1],
        fetchImpl: async (url) => {
          if (url.endsWith("/healthz")) {
            return { ok: true, status: 200, headers: hdrsR11Receipt, text: async () => JSON.stringify({ status: "ok" }) };
          }
          return {
            ok: true,
            status: 202,
            headers: hdrsR11Receipt,
            text: async () =>
              JSON.stringify({ accepted: true, request_id: "r_zero_ok", kill_id: KILL_A, goal_ids: [] }),
          };
        },
      }).port;
      const ioZero = makeIo();
      const codeZero = await runCli(["kill", "--all"], {
        env: {
          CIMEDIC_DATA_DIR: validZeroDir,
          CIMEDIC_API_URL: "http://127.0.0.1:19950",
          CIMEDIC_TOKEN_ADMIN: "adm-tok",
        },
        cwd: tmp,
        io: ioZero.io,
        apiClient: apiValidZero,
      });
      expect(codeZero, `stderr=${ioZero.stderr}`).toBe(EXIT_CODES.SUCCESS);
      expect(ioZero.stdout).toContain("no active goals to kill");
      expect(listPendingKills(validZeroDir)).toHaveLength(0);

      // 5. Valid HTTP 202 with valid ULID goal_ids also passes runtime schema validation
      const validMembersDir = join(tmp, "valid-members");
      mkdirSync(validMembersDir, { recursive: true, mode: 0o700 });
      const apiValidMembers = ApiClientFactory.create("http", {
        baseUrl: "http://127.0.0.1:19950",
        retryDelaysMs: [1],
        fetchImpl: async (url) => {
          if (url.endsWith("/healthz")) {
            return { ok: true, status: 200, headers: hdrsR11Receipt, text: async () => JSON.stringify({ status: "ok" }) };
          }
          if (url.endsWith("/v1/kill")) {
            return {
              ok: true,
              status: 202,
              headers: hdrsR11Receipt,
              text: async () =>
                JSON.stringify({ accepted: true, request_id: "r_mem_ok", kill_id: KILL_A, goal_ids: [G1, G2] }),
            };
          }
          if (/\/v1\/goals\/[^/]+$/.test(url)) {
            const gid = url.match(/\/v1\/goals\/([^/]+)$/)?.[1] ?? "";
            return {
              ok: true,
              status: 200,
              headers: hdrsR11Receipt,
              text: async () => JSON.stringify({ id: gid, state: "stopped", last_seq: 1 }),
            };
          }
          const gid = url.match(/\/v1\/goals\/([^/]+)\/events/)?.[1] ?? "";
          return {
            ok: true,
            status: 200,
            headers: hdrsR11Receipt,
            text: async () =>
              JSON.stringify({
                events: [stoppedKillEvent(gid)],
                next_after: null,
              }),
          };
        },
      }).port;
      const ioMem = makeIo();
      const codeMem = await runCli(["kill", "--all"], {
        env: {
          CIMEDIC_DATA_DIR: validMembersDir,
          CIMEDIC_API_URL: "http://127.0.0.1:19950",
          CIMEDIC_TOKEN_ADMIN: "adm-tok",
        },
        cwd: tmp,
        io: ioMem.io,
        apiClient: apiValidMembers,
        pollIntervalMs: 10,
        killConfirmTimeoutMs: 200,
      });
      expect(codeMem, `stderr=${ioMem.stderr}`).toBe(EXIT_CODES.SUCCESS);
      expect(listPendingKills(validMembersDir)).toHaveLength(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
