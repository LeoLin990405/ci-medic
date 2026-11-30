// R32-02: a known event with a valid hash chain digest still has to pass full C1
// validateEvent before the chain is trusted. Missing tenant_id must not confirm
// and must not delete the pending-kill key.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ApiClientFactory, EXIT_CODES, listPendingKills, runCli, type ApiClient } from "../../../src/control/index.js";
import { deriveKillReport } from "../../../src/orchestration/index.js";
import type { EventEnvelopeRecord } from "../../../src/orchestration/ports/goal-service-ports.js";
import { eventHash } from "../../../src/shared-kernel/index.js";
import { sealC1Event } from "../../helpers/c1-kill-envelope.js";

const G1 = "g_01JD00000000000000000000G1";
const API_URL = "http://127.0.0.1:19932";
const OP_TOKEN = "tok-op-r32-02-confirm";

function hashedIncompleteReceived(): EventEnvelopeRecord[] {
  const received = sealC1Event({
    goal_id: G1,
    goal_seq: 1,
    type: "goal.received",
    task_id: null,
    payload: { objective: "hashed projection missing tenant_id" },
  });
  delete received["tenant_id"];
  delete received["hash"];
  received["hash"] = eventHash(received);
  const stopped = sealC1Event({
    goal_id: G1,
    goal_seq: 2,
    type: "goal.stopped",
    task_id: null,
    causation_id: received["id"],
    prev_hash: received["hash"],
    payload: { reason: "kill_switch", summary: "killed", side_effects: [] },
  });
  return [received, stopped] as unknown as EventEnvelopeRecord[];
}

function fakeApi(events: EventEnvelopeRecord[], lastSeq: number): ApiClient {
  return ApiClientFactory.create("fake", {
    handler: {
      killGoal: async () => ({
        accepted: true,
        request_id: "r_r3202",
        kill_id: "kill-0123456789abcdef0123456789abcdef",
      }),
      getGoal: async (gid: string) => ({ id: gid, state: "stopped", last_seq: lastSeq }),
      getGoalEvents: async () => ({ events, next_after: null, has_more: false }),
    },
  }).port;
}

describe("R32-02 full C1 validateEvent before the kill hash chain", () => {
  it("a properly hashed goal.received missing tenant_id does not confirm and keeps the pending-kill key", async () => {
    const events = hashedIncompleteReceived();
    expect(typeof events[0]?.["hash"]).toBe("string");
    expect(String(events[0]?.["hash"])).toMatch(/^[0-9a-f]{64}$/);
    expect(events[0]?.["tenant_id"]).toBeUndefined();
    const report = deriveKillReport(G1, events);
    expect(report.confirmed, "hashed incomplete goal.received must not confirm").toBe(false);
    expect(report.terminal).toBeNull();
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r32-02-kill-"));
    try {
      const code = await runCli(["kill", G1], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_OPERATOR: OP_TOKEN },
        cwd: dataDir,
        io: { stdout: () => undefined, stderr: () => undefined, isTTY: false },
        apiClient: fakeApi(events, events.length),
        killConfirmTimeoutMs: 200,
        pollIntervalMs: 5,
      });
      expect(code).not.toBe(EXIT_CODES.SUCCESS);
      expect(listPendingKills(dataDir).length).toBeGreaterThan(0);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
