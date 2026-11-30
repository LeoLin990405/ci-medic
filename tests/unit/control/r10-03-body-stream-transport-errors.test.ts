// R10-03 TDD regression tests (Auditor 1 C2: C7-CLI-02b retry, C7-KILL-03, Design §4 ApiClient):
// 1. Post-header response body read disconnect or timeout in `requestOnce` maps to `ApiUnreachableError`
//    (while explicit caller `AbortSignal` maps to `ApiAbortedError`), so `submitGoal` retries with the
//    EXACT SAME `Idempotency-Key` and recovers cleanly on replay (HTTP 200).
// 2. `kill` confirmation polling treats post-header body stream disconnects/timeouts as retryable within
//    the confirmation deadline: recovers when server returns terminal events, or prints member report,
//    exits 11 (NOT_CONFIRMED_IN_TIME), and preserves the pending-kill record when disconnects persist.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stoppedKillEvent } from "../../helpers/c1-kill-envelope.js";
import {
  ApiAbortedError,
  ApiClientFactory,
  EXIT_CODES,
  listPendingKills,
  runCli,
} from "../../../src/control/index.js";

const G1 = "g_01JD00000000000000000000C2";
const KILL_ID = "kill-cccccccccccccccccccccccccccccccc";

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

describe("R10-03 post-header body stream disconnect/timeout transport error mapping", () => {
  it("A1 C2: submitGoal retries with the same Idempotency-Key after post-header body disconnect and body timeout, while caller AbortSignal throws ApiAbortedError without retry", async () => {
    // 1. Post-header disconnect on attempt 1 (server already committed) -> retries same key -> 200 replay succeeds!
    const seenKeys: string[] = [];
    let attempt = 0;
    const clientDisconnect = ApiClientFactory.create("http", {
      baseUrl: "http://127.0.0.1:19911",
      retryDelaysMs: [5, 5],
      writeTimeoutMs: 200,
      fetchImpl: async (_url, init) => {
        attempt += 1;
        seenKeys.push(init?.headers?.["idempotency-key"] ?? "");
        if (attempt === 1) {
          return {
            ok: true,
            status: 201,
            headers: { get: () => null },
            text: async () => {
              throw new TypeError("terminated: premature close after headers");
            },
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ id: G1, state: "classify" }),
        };
      },
    }).port;

    const res1 = await clientDisconnect.submitGoal({ idempotencyKey: "idem-r10-03-body-drop", body: {} }, "tok-op");
    expect(attempt).toBe(2);
    expect(seenKeys).toEqual(["idem-r10-03-body-drop", "idem-r10-03-body-drop"]);
    expect(res1.created).toBe(false);
    expect(res1.goal["id"]).toBe(G1);

    // 2. Post-header hanging body read exceeding writeTimeoutMs -> mapped to ApiUnreachableError & retried with same key!
    let hangAttempt = 0;
    const hangKeys: string[] = [];
    const clientTimeout = ApiClientFactory.create("http", {
      baseUrl: "http://127.0.0.1:19911",
      retryDelaysMs: [5],
      writeTimeoutMs: 40,
      fetchImpl: async (_url, init) => {
        hangAttempt += 1;
        hangKeys.push(init?.headers?.["idempotency-key"] ?? "");
        if (hangAttempt === 1) {
          return {
            ok: true,
            status: 201,
            headers: { get: () => null },
            text: () => new Promise<string>(() => undefined),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ id: G1, state: "classify" }),
        };
      },
    }).port;

    const res2 = await clientTimeout.submitGoal({ idempotencyKey: "idem-r10-03-body-hang", body: {} }, "tok-op");
    expect(hangAttempt).toBe(2);
    expect(hangKeys).toEqual(["idem-r10-03-body-hang", "idem-r10-03-body-hang"]);
    expect(res2.goal["id"]).toBe(G1);

    // 3. Explicit caller AbortSignal during res.text() -> throws ApiAbortedError (0 retries!)
    let abortAttempts = 0;
    const ac = new AbortController();
    const clientAbort = ApiClientFactory.create("http", {
      baseUrl: "http://127.0.0.1:19911",
      retryDelaysMs: [5, 5],
      writeTimeoutMs: 2_000,
      fetchImpl: async () => {
        abortAttempts += 1;
        return {
          ok: true,
          status: 201,
          headers: { get: () => null },
          text: () =>
            new Promise<string>((_res, rej) => {
              setTimeout(() => {
                ac.abort();
                rej(new Error("aborted"));
              }, 15);
            }),
        };
      },
    }).port;

    await expect(
      clientAbort.submitGoal({ idempotencyKey: "idem-r10-03-abort", body: {} }, "tok-op", ac.signal),
    ).rejects.toBeInstanceOf(ApiAbortedError);
    expect(abortAttempts).toBe(1);
  });

  it("A1 C2: kill confirmation retries post-header body disconnects within deadline, and preserves pending-kill record with exit 11 if disconnects persist", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r10-03-kill-body-"));
    try {
      // 1. Two post-header body disconnects on GET /events followed by terminal goal.stopped -> recovers & exits 0!
      const dataDir1 = join(tmp, "data1");
      mkdirSync(dataDir1, { recursive: true, mode: 0o700 });
      let eventReads1 = 0;
      const hdrs1003 = { get: (n: string) => (n.toLowerCase() === "x-cimedic-instance-id" ? "inst-r10-03" : null) };
      const apiRecover = ApiClientFactory.create("http", {
        baseUrl: "http://127.0.0.1:19912",
        readTimeoutMs: 200,
        fetchImpl: async (url) => {
          if (url.endsWith("/healthz")) {
            return { ok: true, status: 200, headers: hdrs1003, text: async () => JSON.stringify({ status: "ok" }) };
          }
          if (url.endsWith(`/v1/goals/${G1}/kill`)) {
            return {
              ok: true,
              status: 202,
              headers: hdrs1003,
              text: async () => JSON.stringify({ accepted: true, request_id: "r_r1003", kill_id: KILL_ID }),
            };
          }
          if (url.endsWith(`/v1/goals/${G1}`)) {
            return {
              ok: true,
              status: 200,
              headers: hdrs1003,
              text: async () => JSON.stringify({ id: G1, state: "stopped", last_seq: 1 }),
            };
          }
          eventReads1 += 1;
          if (eventReads1 <= 2) {
            return {
              ok: true,
              status: 200,
              headers: hdrs1003,
              text: async () => {
                throw new Error("ECONNRESET mid-body");
              },
            };
          }
          return {
            ok: true,
            status: 200,
            headers: hdrs1003,
            text: async () =>
              JSON.stringify({
                events: [stoppedKillEvent(G1)],
                next_after: null,
              }),
          };
        },
      }).port;

      const io1 = makeIo();
      const code1 = await runCli(["kill", G1], {
        env: { CIMEDIC_DATA_DIR: dataDir1, CIMEDIC_API_URL: "http://127.0.0.1:19912", CIMEDIC_TOKEN_OPERATOR: "op-tok" },
        cwd: tmp,
        io: io1.io,
        apiClient: apiRecover,
        pollIntervalMs: 10,
        killConfirmTimeoutMs: 500,
      });
      expect(code1, `stderr=${io1.stderr}`).toBe(EXIT_CODES.SUCCESS);
      expect(eventReads1).toBeGreaterThanOrEqual(3);
      expect(listPendingKills(dataDir1)).toHaveLength(0);

      // 2. Persistent post-header body disconnects past killConfirmTimeoutMs -> prints member report, exits 11, retains record!
      const dataDir2 = join(tmp, "data2");
      mkdirSync(dataDir2, { recursive: true, mode: 0o700 });
      let eventReads2 = 0;
      const apiAlwaysDrop = ApiClientFactory.create("http", {
        baseUrl: "http://127.0.0.1:19912",
        readTimeoutMs: 100,
        fetchImpl: async (url) => {
          if (url.endsWith("/healthz")) {
            return { ok: true, status: 200, headers: hdrs1003, text: async () => JSON.stringify({ status: "ok" }) };
          }
          if (url.endsWith(`/v1/goals/${G1}/kill`)) {
            return {
              ok: true,
              status: 202,
              headers: hdrs1003,
              text: async () => JSON.stringify({ accepted: true, request_id: "r_r1003", kill_id: KILL_ID }),
            };
          }
          eventReads2 += 1;
          return {
            ok: true,
            status: 200,
            headers: hdrs1003,
            text: async () => {
              throw new TypeError("terminated");
            },
          };
        },
      }).port;

      const io2 = makeIo();
      const code2 = await runCli(["kill", G1], {
        env: { CIMEDIC_DATA_DIR: dataDir2, CIMEDIC_API_URL: "http://127.0.0.1:19912", CIMEDIC_TOKEN_OPERATOR: "op-tok" },
        cwd: tmp,
        io: io2.io,
        apiClient: apiAlwaysDrop,
        pollIntervalMs: 10,
        killConfirmTimeoutMs: 70,
      });
      expect(code2, `stdout=${io2.stdout} stderr=${io2.stderr}`).toBe(EXIT_CODES.NOT_CONFIRMED_IN_TIME);
      expect(eventReads2).toBeGreaterThanOrEqual(2);
      expect(io2.stdout).toContain(G1);
      expect(listPendingKills(dataDir2)).toHaveLength(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
