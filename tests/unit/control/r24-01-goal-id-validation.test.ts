// R24-01 Canon TDD (Auditor 2 #1): strict GOAL_ID_RE validation across CLI initial kill, resume,
// last-goal, monitor/goal-show, and HTTP client single-Goal endpoints; single-Goal receipts reject
// global `goal_ids`. Invalid IDs MUST produce 0 HTTP requests / 0 POSTs and 0 pending-kill writes.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ApiClientFactory,
  EXIT_CODES,
  runCli,
  savePendingKill,
} from "../../../src/control/index.js";
import {
  validateKillAllReceipt,
  validateKillGoalReceipt,
  type HttpFetchLike,
} from "../../../src/control/adapters/cli/api-client-factory.js";

const VALID_GOAL = "g_01JD00000000000000000000G1";
const KILL_ID = "kill-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const API_URL = "http://127.0.0.1:19960";
const ADMIN_TOKEN = "adm-token-0123456789abcdef01234567";
const OPERATOR_TOKEN = "op-token-0123456789abcdef01234567";
const VIEWER_TOKEN = "vw-token-0123456789abcdef01234567";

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

function countingFetch(): { fetchImpl: HttpFetchLike; calls: string[]; posts: string[] } {
  const calls: string[] = [];
  const posts: string[] = [];
  const headers = {
    get: (n: string) => (n.toLowerCase() === "x-cimedic-instance-id" ? "inst-r24-01" : null),
  };
  const fetchImpl: HttpFetchLike = async (url, init) => {
    calls.push(url);
    if (init?.method === "POST") posts.push(url);
    if (url.endsWith("/healthz")) {
      return { ok: true, status: 200, headers, text: async () => JSON.stringify({ status: "ok" }) };
    }
    if (url.endsWith("/kill") && init?.method === "POST") {
      return {
        ok: true,
        status: 202,
        headers,
        text: async () => JSON.stringify({ accepted: true, request_id: "r_r2401", kill_id: KILL_ID }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers,
      text: async () =>
        JSON.stringify({
          events: [{ goal_seq: 1, type: "goal.stopped", payload: { reason: "kill_switch" } }],
          next_after: null,
          has_more: false,
        }),
    };
  };
  return { fetchImpl, calls, posts };
}

describe("R24-01 strict GOAL_ID_RE validation on CLI & HTTP single-Goal paths", () => {
  it("A2 #1: CLI kill with malformed/path-traversal goal id exits 2 with 0 HTTP calls and 0 pending writes even with admin token", async () => {
    const badIds = ["..", "../kill", ".", "g_short", "g_01JD000000000000000000000I"];
    for (const bad of badIds) {
      const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r24-01-kill-"));
      try {
        const { fetchImpl, calls, posts } = countingFetch();
        const api = ApiClientFactory.create("http", { baseUrl: API_URL, fetchImpl }).port;
        const io = makeIo();
        const code = await runCli(["kill", bad], {
          env: {
            CIMEDIC_DATA_DIR: dataDir,
            CIMEDIC_API_URL: API_URL,
            CIMEDIC_TOKEN_ADMIN: ADMIN_TOKEN,
          },
          cwd: dataDir,
          io: io.io,
          apiClient: api,
          killConfirmTimeoutMs: 50,
          pollIntervalMs: 5,
        });
        expect(code, `kill ${bad} stderr=${io.stderr}`).toBe(EXIT_CODES.USAGE_OR_INPUT);
        expect(calls, `kill ${bad} must issue 0 HTTP requests`).toEqual([]);
        expect(posts, `kill ${bad} must issue 0 POSTs`).toEqual([]);
        expect(existsSync(join(dataDir, "cli", "pending-kill"))).toBe(false);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    }
  });

  it("A2 #1: CLI kill with no arg reads tampered last-goal '..' and exits 2 with 0 HTTP calls", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r24-01-lastgoal-"));
    try {
      // R25-05: saveLastGoal now rejects malformed ids, so write the tampered last-goal raw to disk
      // to still exercise `kill` reading a tampered record without calling saveLastGoal.
      mkdirSync(join(dataDir, "cli"), { recursive: true, mode: 0o700 });
      writeFileSync(join(dataDir, "cli", "last-goal"), "..\n", { mode: 0o600 });
      const { fetchImpl, calls } = countingFetch();
      const api = ApiClientFactory.create("http", { baseUrl: API_URL, fetchImpl }).port;
      const io = makeIo();
      const code = await runCli(["kill"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_API_URL: API_URL,
          CIMEDIC_TOKEN_ADMIN: ADMIN_TOKEN,
        },
        cwd: dataDir,
        io: io.io,
        apiClient: api,
        killConfirmTimeoutMs: 50,
        pollIntervalMs: 5,
      });
      expect(code, `stderr=${io.stderr}`).toBe(EXIT_CODES.USAGE_OR_INPUT);
      expect(calls).toEqual([]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A2 #1: monitor and goal show with malformed goal id exit 2 with 0 HTTP calls", async () => {
    for (const argv of [["monitor", "../kill"], ["goal", "show", ".."]]) {
      const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r24-01-show-"));
      try {
        const { fetchImpl, calls } = countingFetch();
        const api = ApiClientFactory.create("http", { baseUrl: API_URL, fetchImpl }).port;
        const io = makeIo();
        const code = await runCli(argv, {
          env: {
            CIMEDIC_DATA_DIR: dataDir,
            CIMEDIC_API_URL: API_URL,
            CIMEDIC_TOKEN_VIEWER: VIEWER_TOKEN,
          },
          cwd: dataDir,
          io: io.io,
          apiClient: api,
        });
        expect(code, `${argv.join(" ")} stderr=${io.stderr}`).toBe(EXIT_CODES.USAGE_OR_INPUT);
        expect(calls).toEqual([]);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    }
  });

  it("A2 #1: kill --resume with tampered pending-kill goal_id exits UNEXPECTED with 0 HTTP calls and retains record", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r24-01-resume-"));
    try {
      savePendingKill(dataDir, {
        idempotency_key: "cli-kill-r24-tamper-01",
        scope: "goal",
        actor_role: "operator",
        goal_id: "../kill",
        api_url: API_URL,
        instance_id: "inst-r24-01",
      });
      const { fetchImpl, calls, posts } = countingFetch();
      const api = ApiClientFactory.create("http", { baseUrl: API_URL, fetchImpl }).port;
      const io = makeIo();
      const code = await runCli(["kill", "--resume"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_API_URL: API_URL,
          CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOKEN,
        },
        cwd: dataDir,
        io: io.io,
        apiClient: api,
        killConfirmTimeoutMs: 50,
        pollIntervalMs: 5,
      });
      expect(code, `stderr=${io.stderr}`).toBe(EXIT_CODES.UNEXPECTED);
      expect(calls).toEqual([]);
      expect(posts).toEqual([]);
      expect(io.stderr).toContain("corrupt");
      expect(existsSync(join(dataDir, "cli", "pending-kill", "cli-kill-r24-tamper-01.json"))).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A2 #1: kill --resume with tampered global goal_ids entry exits UNEXPECTED with 0 HTTP calls", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r24-01-resume-all-"));
    try {
      savePendingKill(dataDir, {
        idempotency_key: "cli-kill-all-r24-tamper-01",
        scope: "global",
        actor_role: "admin",
        goal_ids: ["../kill"],
        api_url: API_URL,
        instance_id: "inst-r24-01",
      });
      const { fetchImpl, calls } = countingFetch();
      const api = ApiClientFactory.create("http", { baseUrl: API_URL, fetchImpl }).port;
      const io = makeIo();
      const code = await runCli(["kill", "--resume"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_API_URL: API_URL,
          CIMEDIC_TOKEN_ADMIN: ADMIN_TOKEN,
        },
        cwd: dataDir,
        io: io.io,
        apiClient: api,
        killConfirmTimeoutMs: 50,
        pollIntervalMs: 5,
      });
      expect(code, `stderr=${io.stderr}`).toBe(EXIT_CODES.UNEXPECTED);
      expect(calls).toEqual([]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A2 #1: HTTP client single-Goal methods reject invalid goal_id before constructing any URL (0 fetch)", async () => {
    const { fetchImpl, calls } = countingFetch();
    const client = ApiClientFactory.create("http", { baseUrl: API_URL, fetchImpl }).port;
    await expect(client.killGoal("..", "key-01234567", ADMIN_TOKEN)).rejects.toThrow("invalid goal_id");
    await expect(client.getGoal("../kill", VIEWER_TOKEN)).rejects.toThrow("invalid goal_id");
    await expect(client.getGoalEvents(".", { after: 0, limit: 10 }, VIEWER_TOKEN)).rejects.toThrow("invalid goal_id");
    await expect(client.getTrace("g_bad", {}, VIEWER_TOKEN)).rejects.toThrow("invalid goal_id");
    expect(calls).toEqual([]);
  });

  it("A2 #1: single-Goal kill receipt carrying global goal_ids is rejected; global receipt still accepted", async () => {
    const globalReceipt = {
      accepted: true,
      request_id: "r_r2401_global",
      kill_id: KILL_ID,
      goal_ids: [VALID_GOAL],
    };
    expect(validateKillGoalReceipt(globalReceipt)).toBeNull();
    expect(validateKillAllReceipt(globalReceipt)).toMatchObject({ goal_ids: [VALID_GOAL] });
    expect(
      validateKillGoalReceipt({ accepted: true, request_id: "r_r2401_single", kill_id: KILL_ID }),
    ).toMatchObject({ kill_id: KILL_ID });

    const headers = {
      get: (n: string) => (n.toLowerCase() === "x-cimedic-instance-id" ? "inst-r24-01" : null),
    };
    const fetchImpl: HttpFetchLike = async (url, init) => {
      if (url.endsWith("/healthz")) {
        return { ok: true, status: 200, headers, text: async () => "{}" };
      }
      return { ok: true, status: 202, headers, text: async () => JSON.stringify(globalReceipt) };
    };
    const client = ApiClientFactory.create("http", { baseUrl: API_URL, fetchImpl }).port;
    await expect(client.killGoal(VALID_GOAL, "key-01234567", OPERATOR_TOKEN)).rejects.toMatchObject({
      code: "invalid_kill_receipt",
    });
  });
});