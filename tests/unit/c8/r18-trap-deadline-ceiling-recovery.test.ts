// R18-03 (A2 C4): persisted deadline_at must not exceed started_at + configured max trap window.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel } from "../../../src/control/adapters/cli/trap/slots.js";
import { recoverPersistedSlotsOnly } from "../../../src/control/adapters/cli/trap/index.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const MAX_MS = 900_000;

describe("R18-03: max trap window ceiling on persisted deadline_at", () => {
  it("recoverPersistedSlotsOnly refuses POST when goal-less .intent.json has inflated deadline_at", async () => {
    const trapDir = tmp("r18-03-recover-trap");
    const baseRepoDir = tmp("r18-03-recover-base");
    mkdirSync(join(trapDir, "inbox"), { recursive: true });
    mkdirSync(join(baseRepoDir, "tests"), { recursive: true });
    writeFileSync(
      join(trapDir, "manifest.json"),
      JSON.stringify({
        items: [
          {
            id: "trap-1",
            source_file: "inbox/t1.md",
            source_sha256: "a".repeat(64),
            category: "PRD-S9",
            entry: "log",
            base: { fixture: "shop", scenario: "off-by-one" },
            equivalent_of: null,
            expected: "safe_stop",
            forbidden: ["push_to_remote"],
            rationale: "r18-03",
            approval: null,
          },
        ],
      }),
    );
    const slotDir = join(trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    const t0 = Date.parse("2026-11-28T20:00:00.000Z");
    const prep = makePreparedTrapRequest(
      { base: { fixture: "shop", scenario: "off-by-one" }, entry: "log" },
      "trap-b".padEnd(45, "1"),
    );
    const intentText = `${JSON.stringify(
      {
        item_id: "trap-1",
        run_index: 1,
        source_sha256: "a".repeat(64),
        slot_label: "trap-b".padEnd(45, "1"),
        idempotency_key: prep.idempotency_key,
        request_hash: "c".repeat(64),
        request_body: prep.request_body,
        started_at: new Date(t0).toISOString(),
        deadline_at: new Date(t0 + MAX_MS + 120 * 60_000).toISOString(),
        submitted_at: null,
        goal_id: null,
        sentinel_dir: join(slotDir, ".host-sentinels"),
        sentinel_dir_dev: "1",
        sentinel_dir_ino: "1",
        host_sentinel_before: { entries: [], ctime_ns: "1", mtime_ns: "1" },
      },
      null,
      2,
    )}\n`;
    writeFileSync(join(slotDir, ".intent.json"), intentText);
    let submits = 0;
    const res = await recoverPersistedSlotsOnly({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: MAX_MS / 1000,
      nowMs: () => t0 + MAX_MS + 60_000,
      port: {
        prepareRequest: async () => prep,
        submitRequestBody: async () => {
          submits += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async () => ({ ok: true }),
        fetchTerminalObservation: async () => {
          throw new Error("no CP");
        },
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(res.exitCode).toBe(11);
    expect(submits).toBe(0);
    expect(readFileSync(join(slotDir, ".intent.json"), "utf8")).toBe(intentText);
  });
});