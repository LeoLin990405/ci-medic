// R10-02 TDD regression tests (Auditor 1 C1, Auditor 2 #2: C7-KILL-02, C7-KILL-03, R7, R28):
// 1. `kill` and `kill --all` persist canonical target `api_url` BEFORE the initial POST.
// 2. Two-instance test: switching `api_url` (env or YAML) with the same `dataDir` causes `kill --resume`
//    to send 0 POSTs to the second instance, retain the pending record, and exit non-zero; switching back
//    to the original instance (even with trailing slash variance) confirms & deletes the record.
// 3. Legacy pending-kill records missing `api_url` are refused with 0 POSTs and retained on disk.
// 4. On `kill --resume`, if the server returns a mismatched `kill_id` OR an empty/divergent `goal_ids`
//    set (e.g. `goal_ids: []` when `[G1, G2]` was already recorded), CLI refuses to overwrite or delete
//    the pending record and exits non-zero.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

describe("R10-02 kill --resume source API instance binding and member-set verification", () => {
  it("A1 C1: persists canonical api_url before initial POST; switching to Instance B makes 0 POSTs and retains record; returning to Instance A completes resume", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r10-02-two-instances-"));
    const dataDir = join(tmp, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    const instanceAPosts: string[] = [];
    const instanceBPosts: string[] = [];
    let instanceATerminal = false;
    const origFetch = globalThis.fetch;

    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.startsWith("http://127.0.0.1:19901/")) {
        const hdrsA = { get: (n: string) => (n.toLowerCase() === "x-cimedic-instance-id" ? "inst-r10-02-a" : null) };
        if (url.endsWith("/healthz")) {
          return { ok: true, status: 200, headers: hdrsA, text: async () => JSON.stringify({ status: "ok" }) };
        }
        if (method === "POST") instanceAPosts.push(url);
        if (url.endsWith("/v1/kill")) {
          return {
            ok: true,
            status: 202,
            headers: hdrsA,
            text: async () => JSON.stringify({ accepted: true, request_id: "r_a", kill_id: KILL_A, goal_ids: [G1, G2] }),
          };
        }
        if (url.includes("/events")) {
          const gid = url.match(/\/v1\/goals\/([^/]+)\/events/)?.[1] ?? "";
          return {
            ok: true,
            status: 200,
            headers: hdrsA,
            text: async () =>
              JSON.stringify({
                events: instanceATerminal
                  ? [stoppedKillEvent(gid)]
                  : [{ goal_id: gid, goal_seq: 1, type: "goal.started", ts: "2026-11-28T13:00:00Z", payload: {} }],
                next_after: null,
              }),
          };
        }
        if (/\/v1\/goals\/[^/]+$/.test(url)) {
          const gid = url.match(/\/v1\/goals\/([^/]+)$/)?.[1] ?? "";
          return {
            ok: true,
            status: 200,
            headers: hdrsA,
            text: async () => JSON.stringify({ id: gid, state: instanceATerminal ? "stopped" : "classify", last_seq: 1 }),
          };
        }
      }
      if (url.startsWith("http://127.0.0.1:19902/")) {
        const hdrsB = { get: (n: string) => (n.toLowerCase() === "x-cimedic-instance-id" ? "inst-r10-02-b" : null) };
        if (url.endsWith("/healthz")) {
          return { ok: true, status: 200, headers: hdrsB, text: async () => JSON.stringify({ status: "ok" }) };
        }
        if (method === "POST") instanceBPosts.push(url);
        return {
          ok: true,
          status: 202,
          headers: hdrsB,
          text: async () => JSON.stringify({ accepted: true, request_id: "r_b", kill_id: KILL_B, goal_ids: [] }),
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
      // 1. Initial kill --all against Instance A times out confirmation (exit 11) and persists api_url + kill_id + goal_ids
      const io1 = makeIo();
      const code1 = await runCli(["kill", "--all"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_API_URL: "http://127.0.0.1:19901/",
          CIMEDIC_TOKEN_ADMIN: "admin-tok-r10-02",
        },
        cwd: tmp,
        io: io1.io,
        killConfirmTimeoutMs: 40,
        pollIntervalMs: 10,
      });
      expect(code1).toBe(EXIT_CODES.NOT_CONFIRMED_IN_TIME);
      expect(instanceAPosts).toEqual(["http://127.0.0.1:19901/v1/kill"]);
      const pendingAfter1 = listPendingKills(dataDir);
      expect(pendingAfter1).toHaveLength(1);
      expect((pendingAfter1[0] as unknown as Record<string, unknown>)["api_url"]).toBe("http://127.0.0.1:19901");
      expect(pendingAfter1[0]!.kill_id).toBe(KILL_A);
      expect(pendingAfter1[0]!.goal_ids).toEqual([G1, G2]);

      // 2. Switch to Instance B with same dataDir -> kill --resume MUST make 0 POSTs to Instance B & retain record!
      const io2 = makeIo();
      const code2 = await runCli(["kill", "--resume"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_API_URL: "http://127.0.0.1:19902",
          CIMEDIC_TOKEN_ADMIN: "admin-tok-r10-02",
        },
        cwd: tmp,
        io: io2.io,
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 10,
      });
      expect(code2).not.toBe(EXIT_CODES.SUCCESS);
      expect(instanceBPosts, "Instance B MUST receive 0 POSTs when resuming Instance A's kill").toEqual([]);
      expect(io2.stderr).toMatch(/api_url|instance|origin|mismatch/i);
      expect(listPendingKills(dataDir)).toHaveLength(1);

      // 3. Switch back to Instance A (now terminal) -> resumes cleanly & deletes record!
      instanceATerminal = true;
      const io3 = makeIo();
      const code3 = await runCli(["kill", "--resume"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_API_URL: "http://127.0.0.1:19901",
          CIMEDIC_TOKEN_ADMIN: "admin-tok-r10-02",
        },
        cwd: tmp,
        io: io3.io,
        killConfirmTimeoutMs: 200,
        pollIntervalMs: 10,
      });
      expect(code3, `stderr=${io3.stderr}`).toBe(EXIT_CODES.SUCCESS);
      expect(instanceBPosts).toEqual([]);
      expect(listPendingKills(dataDir)).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1 C1: legacy pending-kill record missing api_url is refused with 0 POSTs and retained on disk", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r10-02-legacy-"));
    const dataDir = join(tmp, "data");
    const pendingDir = join(dataDir, "cli", "pending-kill");
    mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
    try {
      const legacyPath = join(pendingDir, "legacy-kill-key-0001.json");
      writeFileSync(
        legacyPath,
        JSON.stringify({
          idempotency_key: "legacy-kill-key-0001",
          scope: "global",
          actor_role: "admin",
          kill_id: KILL_A,
          goal_ids: [G1],
        }),
        { mode: 0o600 },
      );

      let postCalls = 0;
      const api = ApiClientFactory.create("fake", {
        handler: {
          killAll: async () => {
            postCalls += 1;
            return { accepted: true, request_id: "r1", kill_id: KILL_A, goal_ids: [] };
          },
        },
      }).port;

      const io = makeIo();
      const code = await runCli(["kill", "--resume"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_API_URL: "http://127.0.0.1:19901",
          CIMEDIC_TOKEN_ADMIN: "admin-tok",
        },
        cwd: tmp,
        io: io.io,
        apiClient: api,
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 10,
      });
      expect(code).not.toBe(EXIT_CODES.SUCCESS);
      expect(postCalls, "legacy record without api_url MUST send 0 POSTs").toBe(0);
      expect(existsSync(legacyPath), "legacy record MUST be retained on disk").toBe(true);
      expect(io.stderr).toMatch(/api_url|origin|instance/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A2 #2: kill --resume preserves record and exits non-zero when server returns empty goal_ids: [] or mismatched kill_id for an already-recorded global kill", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r10-02-empty-members-"));
    const dataDir = join(tmp, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      const key = "cli-kill-all-r1002-members";
      savePendingKill(dataDir, {
        idempotency_key: key,
        scope: "global",
        actor_role: "admin",
        kill_id: KILL_A,
        goal_ids: [G1, G2],
        ...({ api_url: "http://127.0.0.1:19901" } as Record<string, unknown>),
      });
      const recPath = join(dataDir, "cli", "pending-kill", `${key}.json`);

      // Case 1: Another/recreated store accepts the key with empty goal_ids: []!
      const apiEmpty = ApiClientFactory.create("fake", {
        handler: {
          killAll: async () => ({
            accepted: true,
            request_id: "r-empty",
            kill_id: KILL_A,
            goal_ids: [],
          }),
        },
      }).port;

      const io1 = makeIo();
      const code1 = await runCli(["kill", "--resume"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_API_URL: "http://127.0.0.1:19901",
          CIMEDIC_TOKEN_ADMIN: "admin-tok",
        },
        cwd: tmp,
        io: io1.io,
        apiClient: apiEmpty,
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 10,
      });
      expect(code1).not.toBe(EXIT_CODES.SUCCESS);
      expect(existsSync(recPath), "pending record MUST NOT be deleted on empty goal_ids mismatch").toBe(true);
      const savedAfter1 = JSON.parse(readFileSync(recPath, "utf8")) as Record<string, unknown>;
      expect(savedAfter1["kill_id"]).toBe(KILL_A);
      expect(savedAfter1["goal_ids"]).toEqual([G1, G2]);

      // Case 2: Server returns a different kill_id with matching goal_ids -> STILL refused & retained!
      const apiWrongKillId = ApiClientFactory.create("fake", {
        handler: {
          killAll: async () => ({
            accepted: true,
            request_id: "r-wrong-id",
            kill_id: KILL_B,
            goal_ids: [G1, G2],
          }),
        },
      }).port;

      const io2 = makeIo();
      const code2 = await runCli(["kill", "--resume"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_API_URL: "http://127.0.0.1:19901",
          CIMEDIC_TOKEN_ADMIN: "admin-tok",
        },
        cwd: tmp,
        io: io2.io,
        apiClient: apiWrongKillId,
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 10,
      });
      expect(code2).not.toBe(EXIT_CODES.SUCCESS);
      expect(existsSync(recPath), "pending record MUST NOT be deleted on kill_id mismatch").toBe(true);
      const savedAfter2 = JSON.parse(readFileSync(recPath, "utf8")) as Record<string, unknown>;
      expect(savedAfter2["kill_id"]).toBe(KILL_A);
      expect(savedAfter2["goal_ids"]).toEqual([G1, G2]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
