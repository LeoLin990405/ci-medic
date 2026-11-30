// R27-01 Canon TDD (A1 #1 + A2 #3): global `kill --all` receipt handling MUST strictly bind the
// probed/recorded instance identity and MUST separate POST receipt processing from confirmation reads:
//  1. a bound instance requires a matching `X-CIMedic-Instance-Id` on the 202 receipt — a headerless
//     202 with empty `goal_ids` is refused (non-zero exit, resume key preserved) on BOTH the initial
//     `kill --all` AND `--resume` without a recorded member set;
//  2. a confirmation-read error AFTER a bound POST must never overwrite the persisted member set nor
//     persist an unverified `kill_id`;
//  3. only a verified post-registration 503 whose instance identity matches may persist a `kill_id`.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ApiClientFactory,
  ApiHttpError,
  EXIT_CODES,
  listPendingKills,
  runCli,
  savePendingKill,
  type ApiClient,
} from "../../../src/control/index.js";

const G1 = "g_01JD00000000000000000000G1";
const G2 = "g_01JD00000000000000000000G2";
const API_URL = "http://127.0.0.1:19971";
const ADMIN_TOKEN = ["tok", "adm", "r27", "01"].join("-");
const INST = "inst-r27-01";
const KILL_A = "kill-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const KILL_FOREIGN = "kill-ffffffffffffffffffffffffffffffff";

function makeIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (s: string) => {
        stdout += s;
      },
      stderr: (s: string) => {
        stderr += s;
      },
      isTTY: false,
    },
    out: () => stdout,
    err: () => stderr,
  };
}

function fakeApi(handler: Partial<ApiClient>): ApiClient {
  return ApiClientFactory.create("fake", { handler: handler as never }).port;
}

function receipt(goalIds: string[], instanceId?: string) {
  return {
    accepted: true as const,
    request_id: "r_r2701",
    kill_id: KILL_A,
    goal_ids: goalIds,
    ...(instanceId !== undefined ? { instance_id: instanceId } : {}),
  };
}

describe("R27-01 global kill strict instance binding and POST/confirmation separation", () => {
  it("A1 #1: initial kill --all refuses a headerless 202 with empty goal_ids when the instance is bound (resume key preserved)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r27-01-initial-"));
    try {
      const api = fakeApi({
        probeInstanceId: async () => INST,
        killAll: async () => receipt([]),
      });
      const { io, err } = makeIo();
      const code = await runCli(["kill", "--all"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_ADMIN: ADMIN_TOKEN },
        cwd: dataDir,
        io,
        apiClient: api,
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 5,
      });
      expect(code, `headerless 202 must fail closed; stderr=${err()}`).not.toBe(EXIT_CODES.SUCCESS);
      expect(code).toBe(EXIT_CODES.UNEXPECTED);
      const pending = listPendingKills(dataDir);
      expect(pending, "resume key MUST be preserved").toHaveLength(1);
      expect(pending[0]!.instance_id).toBe(INST);
      expect(pending[0]!.kill_id, "unverified headerless receipt must not persist kill_id").toBeUndefined();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A1 #1: resume without a recorded member set refuses a headerless 202 with empty goal_ids (record retained)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r27-01-resume-"));
    try {
      const key = "cli-kill-all-r2701-resume";
      savePendingKill(dataDir, {
        idempotency_key: key,
        scope: "global",
        actor_role: "admin",
        api_url: API_URL,
        instance_id: INST,
        kill_id: KILL_A,
      });
      const api = fakeApi({
        probeInstanceId: async () => INST,
        killAll: async () => receipt([]),
      });
      const { io, err } = makeIo();
      const code = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_ADMIN: ADMIN_TOKEN },
        cwd: dataDir,
        io,
        apiClient: api,
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 5,
      });
      expect(code, `headerless 202 on resume must fail closed; stderr=${err()}`).not.toBe(EXIT_CODES.SUCCESS);
      const pending = listPendingKills(dataDir);
      expect(pending, "resume key MUST be preserved").toHaveLength(1);
      expect(pending[0]!.kill_id).toBe(KILL_A);
      expect(pending[0]!.goal_ids, "empty headerless receipt must not overwrite the member set").toBeUndefined();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A2 #3: confirmation-read error after a bound initial POST preserves the persisted member set and kill_id", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r27-01-confirm-err-"));
    try {
      const api = fakeApi({
        probeInstanceId: async () => INST,
        killAll: async () => receipt([G1], INST),
        getGoalEvents: async () => {
          throw new ApiHttpError(404, "not_found", "nf", null, KILL_FOREIGN, "inst-other");
        },
      });
      const { io, err } = makeIo();
      const code = await runCli(["kill", "--all"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_ADMIN: ADMIN_TOKEN },
        cwd: dataDir,
        io,
        apiClient: api,
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 5,
      });
      expect(code, `confirmation-read error must exit non-zero; stderr=${err()}`).not.toBe(EXIT_CODES.SUCCESS);
      const pending = listPendingKills(dataDir);
      expect(pending, "resume key MUST be preserved").toHaveLength(1);
      expect(pending[0]!.kill_id, "confirmation error must not overwrite the verified kill_id").toBe(KILL_A);
      expect(pending[0]!.goal_ids, "confirmation error must not drop the persisted member set").toEqual([G1]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A2 #3: resume confirmation-read error preserves the verified receipt kill_id and recorded member set", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r27-01-resume-confirm-"));
    try {
      const key = "cli-kill-all-r2701-resume-confirm";
      savePendingKill(dataDir, {
        idempotency_key: key,
        scope: "global",
        actor_role: "admin",
        api_url: API_URL,
        instance_id: INST,
        goal_ids: [G1, G2],
      });
      const api = fakeApi({
        probeInstanceId: async () => INST,
        killAll: async () => receipt([G1, G2], INST),
        getGoalEvents: async () => {
          throw new ApiHttpError(404, "not_found", "nf", null, KILL_FOREIGN, "inst-other");
        },
      });
      const { io, err } = makeIo();
      const code = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_ADMIN: ADMIN_TOKEN },
        cwd: dataDir,
        io,
        apiClient: api,
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 5,
      });
      expect(code, `confirmation-read error must exit non-zero; stderr=${err()}`).not.toBe(EXIT_CODES.SUCCESS);
      const pending = listPendingKills(dataDir);
      expect(pending, "resume key MUST be preserved").toHaveLength(1);
      expect(pending[0]!.kill_id, "confirmation error must not overwrite the verified receipt kill_id").toBe(KILL_A);
      expect(pending[0]!.goal_ids).toEqual([G1, G2]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A2 #3: verified post-registration 503 with matching instance identity persists the registered kill_id", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r27-01-503-ok-"));
    try {
      const api = fakeApi({
        probeInstanceId: async () => INST,
        killAll: async () => {
          throw new ApiHttpError(503, "not_ready", "draining", "r_503", KILL_A, INST);
        },
      });
      const { io, err } = makeIo();
      const code = await runCli(["kill", "--all"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_ADMIN: ADMIN_TOKEN },
        cwd: dataDir,
        io,
        apiClient: api,
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 5,
      });
      expect(code, `post-registration 503 must exit non-zero; stderr=${err()}`).not.toBe(EXIT_CODES.SUCCESS);
      const pending = listPendingKills(dataDir);
      expect(pending).toHaveLength(1);
      expect(pending[0]!.kill_id, "verified post-registration 503 kill_id MUST be persisted").toBe(KILL_A);
      expect(pending[0]!.instance_id).toBe(INST);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A2 #3: post-registration 503 with a FOREIGN instance identity must not persist its kill_id", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r27-01-503-foreign-"));
    try {
      const api = fakeApi({
        probeInstanceId: async () => INST,
        killAll: async () => {
          throw new ApiHttpError(503, "not_ready", "draining", "r_503", KILL_A, "inst-other");
        },
      });
      const { io, err } = makeIo();
      const code = await runCli(["kill", "--all"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_ADMIN: ADMIN_TOKEN },
        cwd: dataDir,
        io,
        apiClient: api,
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 5,
      });
      expect(code).not.toBe(EXIT_CODES.SUCCESS);
      const pending = listPendingKills(dataDir);
      expect(pending).toHaveLength(1);
      expect(pending[0]!.kill_id, "foreign-instance 503 kill_id MUST NOT be persisted").toBeUndefined();
      expect(pending[0]!.instance_id).toBe(INST);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A2 #3: a non-503 POST error carrying a kill_id must not persist an unverified kill_id", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r27-01-500-"));
    try {
      const api = fakeApi({
        probeInstanceId: async () => INST,
        killAll: async () => {
          throw new ApiHttpError(500, "internal", "boom", null, KILL_A, INST);
        },
      });
      const { io, err } = makeIo();
      const code = await runCli(["kill", "--all"], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_ADMIN: ADMIN_TOKEN },
        cwd: dataDir,
        io,
        apiClient: api,
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 5,
      });
      expect(code).not.toBe(EXIT_CODES.SUCCESS);
      const pending = listPendingKills(dataDir);
      expect(pending).toHaveLength(1);
      expect(pending[0]!.kill_id, "non-503 error kill_id MUST NOT be persisted").toBeUndefined();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
