// R25-03 Canon TDD (A2 #2): kill confirmation MUST verify per-event goal_id, strictly contiguous
// goal_seq, and pagination cursor integrity. deriveKillReport ignores foreign-goal terminal events
// (confirmed:false, terminal:null); fetchAllEventsBounded rejects foreign goal_id, gapped goal_seq,
// and stalled/truncated pages with a non-transient CorruptConfirmationStreamError so CLI kill and
// kill --resume fail closed (exit != 0) and RETAIN the pending-kill record instead of deleting it.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ApiClientFactory,
  EXIT_CODES,
  listPendingKills,
  runCli,
  savePendingKill,
  type ApiClient,
} from "../../../src/control/index.js";
import { deriveKillReport as deriveKillReportRaw } from "../../../src/orchestration/index.js";
import { sealKillStream } from "../../helpers/c1-kill-envelope.js";

function deriveKillReport(goalId: string, events: Array<Record<string, unknown>>) {
  return deriveKillReportRaw(goalId, sealKillStream(events) as never);
}

const G1 = "g_01JD00000000000000000000G1";
const G2 = "g_01JD00000000000000000000G2";
const API_URL = "http://127.0.0.1:19962";
const OP_TOKEN = ["tok", "op", "r25", "03"].join("-");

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

function fakeApi(events: Array<Record<string, unknown>>, page?: { next_after?: number | null; has_more?: boolean }): ApiClient {
  return ApiClientFactory.create("fake", {
    handler: {
      killGoal: async () => ({ accepted: true, request_id: "r_r2503", kill_id: "kill-0123456789abcdef0123456789abcdef" }),
      getGoal: async (gid: string) => ({ id: gid, state: "stopped" }),
      getGoalEvents: async () => ({
        events,
        next_after: page?.next_after !== undefined ? page.next_after : null,
        has_more: page?.has_more !== undefined ? page.has_more : false,
      }),
    },
  }).port;
}

describe("R25-03 kill confirmation stream integrity (goal_id, contiguous goal_seq, cursor)", () => {
  it("A2 #2: deriveKillReport refuses foreign-goal terminal events, empty streams, gapped seq, and invalid goal id", () => {
    const foreign = deriveKillReport(G1, [
      { goal_id: G2, goal_seq: 1, type: "goal.stopped", task_id: null, payload: { reason: "kill_switch", summary: "killed", side_effects: [] } },
    ]);
    expect(foreign.confirmed).toBe(false);
    expect(foreign.terminal).toBeNull();

    expect(deriveKillReport(G1, []).confirmed).toBe(false);
    expect(deriveKillReport("g_bad", [{ goal_id: "g_bad", goal_seq: 1, type: "goal.stopped", payload: {} }]).confirmed).toBe(false);

    const gapped = deriveKillReport(G1, [
      { goal_id: G1, goal_seq: 1, type: "goal.received", payload: {} },
      { goal_id: G1, goal_seq: 3, type: "goal.stopped", payload: { reason: "kill_switch", summary: "killed", side_effects: [] } },
    ]);
    expect(gapped.confirmed).toBe(false);
    expect(gapped.terminal).toBeNull();

    // Sanity: a valid contiguous same-goal stream still confirms.
    const ok = deriveKillReport(G1, [
      { goal_id: G1, goal_seq: 1, type: "goal.received", payload: {} },
      { goal_id: G1, goal_seq: 2, type: "goal.stopped", payload: { reason: "kill_switch", summary: "killed", side_effects: [] } },
    ]);
    expect(ok.confirmed).toBe(true);
    expect(ok.terminal?.state).toBe("stopped");
  });

  const badStreams: Array<{ name: string; events: Array<Record<string, unknown>>; page?: { next_after?: number | null; has_more?: boolean } }> = [
    {
      name: "foreign goal_id",
      events: [{ goal_id: G2, goal_seq: 1, type: "goal.stopped", payload: { reason: "kill_switch", summary: "killed", side_effects: [] } }],
    },
    {
      name: "gapped goal_seq",
      events: [
        { goal_id: G1, goal_seq: 1, type: "goal.received", payload: {} },
        { goal_id: G1, goal_seq: 5, type: "goal.stopped", payload: { reason: "kill_switch", summary: "killed", side_effects: [] } },
      ],
    },
    {
      name: "truncated page (has_more with empty events)",
      events: [],
      page: { next_after: null, has_more: true },
    },
  ];

  for (const stream of badStreams) {
    it(`A2 #2: CLI kill with ${stream.name} fails closed and retains pending-kill`, async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r25-03-kill-"));
      try {
        const { io, err } = makeIo();
        const code = await runCli(["kill", G1], {
          env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_OPERATOR: OP_TOKEN },
          cwd: dataDir,
          io,
          apiClient: fakeApi(stream.events, stream.page),
          killConfirmTimeoutMs: 200,
          pollIntervalMs: 5,
        });
        expect(code, `${stream.name} stderr=${err()}`).not.toBe(EXIT_CODES.SUCCESS);
        expect(code, `${stream.name} must fail closed with UNEXPECTED`).toBe(EXIT_CODES.UNEXPECTED);
        expect(listPendingKills(dataDir), `${stream.name} pending-kill MUST be retained`).toHaveLength(1);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });

    it(`A2 #2: CLI kill --resume with ${stream.name} fails closed and retains pending-kill`, async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r25-03-resume-"));
      try {
        const key = "cli-kill-r25-03-resume";
        savePendingKill(dataDir, {
          idempotency_key: key,
          scope: "goal",
          actor_role: "operator",
          goal_id: G1,
          api_url: API_URL,
        });
        const { io, err } = makeIo();
        const code = await runCli(["kill", "--resume"], {
          env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_OPERATOR: OP_TOKEN },
          cwd: dataDir,
          io,
          apiClient: fakeApi(stream.events, stream.page),
          killConfirmTimeoutMs: 200,
          pollIntervalMs: 5,
        });
        expect(code, `${stream.name} stderr=${err()}`).not.toBe(EXIT_CODES.SUCCESS);
        expect(existsSync(join(dataDir, "cli", "pending-kill", `${key}.json`)), `${stream.name} record retained`).toBe(true);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });
  }
});
