// R31-03: confirmation requires a full C1 envelope and a recomputed hash chain.
// A schema-valid exit with a mismatched hash, and a known non-stop event missing
// tenant_id/id/hash, must not confirm or delete the pending-kill key.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ApiClientFactory, EXIT_CODES, listPendingKills, runCli, type ApiClient } from "../../../src/control/index.js";
import { deriveKillReport } from "../../../src/orchestration/index.js";
import type { EventEnvelopeRecord } from "../../../src/orchestration/ports/goal-service-ports.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { sealC1Event } from "../../helpers/c1-kill-envelope.js";

const G1 = "g_01JD00000000000000000000G1";
const T1 = "t_01JD00000000000000000000T1";
const O1 = "o_01JD00000000000000000000A1";
const API_URL = "http://127.0.0.1:19931";
const OP_TOKEN = "tok-op-r31-03-confirm";

function ev(type: string, payload: Record<string, unknown>, taskId: string | null = null): EventEnvelopeRecord {
  return sealC1Event({ goal_id: G1, goal_seq: 0, type, task_id: taskId, payload }) as unknown as EventEnvelopeRecord;
}

function sealStream(events: EventEnvelopeRecord[]): EventEnvelopeRecord[] {
  return events.map(
    (event, index) =>
      sealC1Event({ ...(event as unknown as Record<string, unknown>), goal_seq: index + 1 }) as unknown as EventEnvelopeRecord,
  );
}

function chained(events: Array<Record<string, unknown>>): EventEnvelopeRecord[] {
  let prev = genesisHash(G1);
  return events.map((event, index) => {
    const payload = event["payload"];
    const row: Record<string, unknown> = {
      ...event,
      goal_id: G1,
      goal_seq: index + 1,
      prev_hash: prev,
      payload_sha256: payloadSha256(payload),
    };
    delete row["hash"];
    row["hash"] = eventHash(row);
    prev = String(row["hash"]);
    return row as unknown as EventEnvelopeRecord;
  });
}

const stopped = ev("goal.stopped", { reason: "kill_switch", summary: "killed", side_effects: [] });

function cancelled(): EventEnvelopeRecord[] {
  const sealed = sealStream([
    ev("outbox.enqueued", { outbox_id: O1, kind: "start_worker", task_id: T1, idem_key: `start_worker:${T1}` }, T1),
    ev(
      "worker.exited",
      {
        task_id: T1,
        outbox_id: O1,
        exit_code: null,
        signal: null,
        reason: "cancelled",
        duration_ms: 0,
        detail: "cancelled before start",
      },
      T1,
    ),
    stopped,
  ]);
  return chained(sealed.map((event) => ({ ...(event as unknown as Record<string, unknown>) })));
}

function fakeApi(events: EventEnvelopeRecord[], lastSeq: number): ApiClient {
  return ApiClientFactory.create("fake", {
    handler: {
      killGoal: async () => ({
        accepted: true,
        request_id: "r_r3103",
        kill_id: "kill-0123456789abcdef0123456789abcdef",
      }),
      getGoal: async (gid: string) => ({ id: gid, state: "stopped", last_seq: lastSeq }),
      getGoalEvents: async () => ({ events, next_after: null, has_more: false }),
    },
  }).port;
}

async function kill(events: EventEnvelopeRecord[], lastSeq: number): Promise<{ code: number; keys: number }> {
  const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r31-03-kill-"));
  try {
    const code = await runCli(["kill", G1], {
      env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_OPERATOR: OP_TOKEN },
      cwd: dataDir,
      io: { stdout: () => undefined, stderr: () => undefined, isTTY: false },
      apiClient: fakeApi(events, lastSeq),
      killConfirmTimeoutMs: 200,
      pollIntervalMs: 5,
    });
    return { code, keys: listPendingKills(dataDir).length + (existsSync(join(dataDir, "cli", "pending-kill")) ? 0 : 0) };
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

describe("R31-03 full C1 envelope and hash chain before deleting pending-kill", () => {
  it("a schema-valid exit event with a mismatched hash does not confirm", async () => {
    const events = cancelled();
    const tampered = events.map((event, index) =>
      index === 1 ? ({ ...event, hash: "cd".repeat(32) } as EventEnvelopeRecord) : event,
    );
    const report = deriveKillReport(G1, tampered);
    expect(report.confirmed, "mismatched exit hash must fail closed").toBe(false);
    expect(report.rows.some((row) => row.state.startsWith("gone"))).toBe(false);
    const cli = await kill(tampered, tampered.length);
    expect(cli.code).not.toBe(EXIT_CODES.SUCCESS);
    expect(cli.keys).not.toBe(0);
  });

  it("a known non-stop event missing tenant_id, id, and hash does not confirm and keeps the pending-kill key", async () => {
    const partial = {
      goal_id: G1,
      goal_seq: 1,
      type: "goal.received",
      v: 1,
      payload: { objective: "partial projection" },
    } as unknown as EventEnvelopeRecord;
    const stoppedAt2 = sealC1Event({
      goal_id: G1,
      goal_seq: 2,
      type: "goal.stopped",
      task_id: null,
      payload: { reason: "kill_switch", summary: "killed", side_effects: [] },
    }) as unknown as EventEnvelopeRecord;
    const events = [partial, stoppedAt2];
    const report = deriveKillReport(G1, events);
    expect(report.confirmed, "incomplete known non-stop event must not be skipped").toBe(false);
    expect(report.terminal).toBeNull();
    const cli = await kill(events, events.length);
    expect(cli.code).not.toBe(EXIT_CODES.SUCCESS);
    expect(cli.keys).not.toBe(0);
  });

  it("a corrupt start_worker is not dropped just because another record is a partial projection", () => {
    const events = [
      {
        goal_id: G1,
        goal_seq: 1,
        type: "goal.received",
        payload: { objective: "partial" },
      },
      {
        goal_id: G1,
        goal_seq: 2,
        type: "start_worker",
        payload: { outbox_id: O1, kind: "start_worker", task_id: T1 },
      },
      sealC1Event({
        goal_id: G1,
        goal_seq: 3,
        type: "goal.stopped",
        task_id: null,
        payload: { reason: "kill_switch", summary: "killed", side_effects: [] },
      }) as unknown as EventEnvelopeRecord,
    ] as EventEnvelopeRecord[];
    const report = deriveKillReport(G1, events);
    expect(report.confirmed).toBe(false);
    expect(report.rows.some((row) => row.state.startsWith("gone"))).toBe(false);
  });

  it("a fully chained unstarted cancel still confirms", () => {
    const report = deriveKillReport(G1, cancelled());
    expect(report.confirmed, "legitimate chained cancel must still confirm").toBe(true);
    expect(report.rows.map((row) => row.state)).toEqual(["never_started"]);
  });
});
