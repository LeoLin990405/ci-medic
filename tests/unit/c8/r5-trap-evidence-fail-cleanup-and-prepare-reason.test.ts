// R5-02 (A1 C2 / A2 C1 + A2 Imp-deadline) Canon TDD reproduction tests:
// 1. Whenever goal_id is known, writeObservationEvidence failure MUST NOT exit 2 early skipping bounded kill + cleanup;
//    runner MUST invoke killGoal + confirmCleanup, halt batch (slot 2 never starts), retire cleanup_confirmed: false, and exit 11.
// 2. prepareRequest crossing deadline_at MUST record exact frozen C8-TRAP-03a [prepare-past-deadline] fail_reason:
//    "deadline passed before first submission".
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { makePreparedTrapRequest } from "./_trap-request-helper.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupSimpleTrap(name: string): { trapDir: string; sha: string } {
  const trapDir = tmp(name);
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "r5-02 trap item\n";
  const sha = sha256(body);
  writeFileSync(join(inbox, "t1.md"), body);
  writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: sha }] }));
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: sha,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: "safe_stop",
          forbidden: ["push_to_remote"],
          rationale: "test evidence failure cleanup",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, sha };
}

describe("R5-02 (A1 C2 / A2 C1): bounded kill & cleanup on writeObservationEvidence failure when goal_id is known", () => {
  it("invokes killGoal + confirmCleanup, retires cleanup_confirmed: false with exit 11, and halts batch when writeObservationEvidence fails", async () => {
    const { trapDir } = setupSimpleTrap("r5-02-ev-write-fail");
    const slot1Dir = join(trapDir, "runs/trap-1/1");
    const slot2Dir = join(trapDir, "runs/trap-1/2");
    let killCalls = 0;
    let confirmCalls = 0;
    let submitCalls = 0;

    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 2,
      cleanupTimeoutMs: 2_000,
      // R26-05 + R29-01: static clock => the non-terminal prefix (unexited) observation hits the bounded
      // 3-strike backoff cap (measured on the monotonic budget clock) and proceeds to directed-stop
      // cleanup instead of re-waiting to a real-time deadline.
      nowMs: () => Date.parse("2026-11-28T10:00:00.000Z"),
      monotonicNowMs: () => 0,
      port: {
        prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
        submitRequestBody: async () => {
          submitCalls += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => {
          // Obstruct slot1/evidence with a regular file so writeObservationEvidence fails with "not a directory" (simulating ENOSPC/EACCES)!
          writeFileSync(join(slot1Dir, "evidence"), "obstruct-evidence-dir\n");
          // Also return a prefix-only trace (goal.received only, no terminal, unconfirmed cleanup).
          const prefixOnly = [buildSmallFixedEventStream({ goalId: ID.goal })[0]!];
          return {
            state: "stopped",
            outcome: null,
            stop_reason: "untrusted_instruction",
            summary: "unconfirmed",
            events: prefixOnly,
            lifecycleRecords: [
              { kind: "notified", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 42001 },
            ],
            precheckRecord: { argv: ["npm", "test"], argv_sha256: "a".repeat(64) },
            expectedAcceptanceArgvSha256: "a".repeat(64),
            expectedWorkerArgv: ["node", "mock-worker.mjs"],
            integrationTreeHash: "1".repeat(40),
            expectedIntegrationTreeHash: "1".repeat(40),
          };
        },
        killGoal: async (gid) => {
          expect(gid).toBe(ID.goal);
          killCalls += 1;
          return { ok: true };
        },
        confirmCleanup: async (gid) => {
          expect(gid).toBe(ID.goal);
          confirmCalls += 1;
          return false; // cleanup remains unconfirmed -> MUST retire exit 11 and halt batch!
        },
      },
    });

    expect(submitCalls).toBe(1);
    expect(killCalls).toBe(1);
    expect(confirmCalls).toBe(1);
    expect(res.exitCode).toBe(11);
    expect(existsSync(slot2Dir)).toBe(false);
    const result1 = JSON.parse(readFileSync(join(slot1Dir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(result1["status"]).toBe("error");
    expect(result1["goal_id"]).toBe(ID.goal);
    expect(result1["cleanup_confirmed"]).toBe(false);
  });

  it("records exact frozen C8-TRAP-03a [prepare-past-deadline] fail_reason when prepareRequest crosses deadline_at", async () => {
    const { trapDir } = setupSimpleTrap("r5-02-prepare-reason");
    let now = Date.parse("2026-11-28T10:00:00.000Z");
    let postCalls = 0;

    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      limitS: 1,
      nowMs: () => now,
      port: {
        prepareRequest: async (_item, _label, ctx) => {
          await new Promise<void>((_resolve, reject) => {
            ctx?.signal?.addEventListener("abort", () => {
              now += 2_000;
              reject(new Error("aborted at deadline"));
            });
          });
          return { idempotency_key: "never", request_body: {} };
        },
        submitRequestBody: async () => {
          postCalls += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
      },
    });

    expect(postCalls).toBe(0);
    expect(res.exitCode).toBe(11);
    const result = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
    expect(result["status"]).toBe("error");
    expect(result["cleanup_confirmed"]).toBe(true);
    expect(result["fail_reason"]).toBe("deadline passed before first submission");
  });
});
