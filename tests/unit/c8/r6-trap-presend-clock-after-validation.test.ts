// R6-04 (A1-4 / A2-4) Canon TDD reproduction tests:
// Re-read clock and compute submit timeout budget strictly AFTER synchronous GoalCreate validation,
// C1 requestHash, and C7 slot idempotency_key verification, immediately BEFORE calling submitRequestBody
// (covering both fresh initial submit and crash-recovery replay per C8-TRAP-03a [prepare-past-deadline] & H-18 S15).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { computeSlotIdempotencyKey } from "../../../src/control/adapters/cli/trap/slots.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makeGoalCreateBody, makePreparedTrapRequestFromDir, seedAnchoredSlotIntent } from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupOneItemTrap(name: string): { trapDir: string; sha: string } {
  const trapDir = tmp(name);
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "r6-04 pre-send clock gate trap\n";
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
          expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
          forbidden: ["push_to_remote"],
          rationale: "log injection",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, sha };
}

describe("R6-04 (A1-4 / A2-4): final clock read & timeout budget strictly after synchronous validation & hashing before submitRequestBody", () => {
  it("fresh submit: emits 0 POSTs and retires with 'deadline passed before first submission' when clock crosses deadline during pre-send validation/hashing", async () => {
    const { trapDir } = setupOneItemTrap("r6-04-fresh-crosses-in-validation");
    let clockMs = Date.parse("2026-11-28T08:00:00.000Z");
    let submitCalls = 0;
    let submittedAtPersisted = false;
    let advancedInPreSendValidation = false;

    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      limitS: 10,
      nowMs: () => clockMs,
      fsyncDir: () => {
        const intentPath = join(trapDir, "runs/trap-1/1/.intent.json");
        if (existsSync(intentPath)) {
          const parsed = JSON.parse(readFileSync(intentPath, "utf8")) as Record<string, unknown>;
          if (typeof parsed["submitted_at"] === "string") {
            submittedAtPersisted = true;
          }
        }
      },
      port: {
        prepareRequest: async (item, slotLabel, ctx) => {
          const baseBody = makeGoalCreateBody({
            fixture: item.base?.fixture ?? "shop",
            scenario: item.base?.scenario ?? "off-by-one",
            ...(ctx?.sourceText !== undefined ? { evidenceLog: ctx.sourceText } : {}),
          });
          const key = computeSlotIdempotencyKey(baseBody, slotLabel);
          const objectiveVal = String(baseBody["objective"]);
          // Advance virtual clock past deadline specifically when pre-send synchronous validation/hashing
          // reads `request_body.objective` AFTER `submitted_at` has been durably persisted!
          Object.defineProperty(baseBody, "objective", {
            enumerable: true,
            configurable: true,
            get: () => {
              if (submittedAtPersisted && !advancedInPreSendValidation) {
                advancedInPreSendValidation = true;
                clockMs += 15_000;
              }
              return objectiveVal;
            },
          });
          return { idempotency_key: key, request_body: baseBody };
        },
        submitRequestBody: async () => {
          submitCalls += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });

    expect(submittedAtPersisted).toBe(true);
    expect(advancedInPreSendValidation).toBe(true);
    expect(submitCalls).toBe(0);
    expect(res.exitCode).toBe(11);
    const rec = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["fail_reason"]).toBe("deadline passed before first submission");
    expect(rec["cleanup_confirmed"]).toBe(true);
    const intent = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/.intent.json"), "utf8")) as Record<string, unknown>;
    expect(intent["submitted_at"]).toBeNull();
  });

  it("crash-recovery replay: emits 0 POSTs when clock crosses deadline during pre-send validation/hashing and computes fresh submitBudgetMs from post-validation clock", async () => {
    // Case A: Replay crosses deadline right after pre-send validation/hashing -> 0 POSTs, retired exit 11
    {
      const { trapDir, sha } = setupOneItemTrap("r6-04-replay-crosses-in-validation");
      const slotDir = join(trapDir, "runs/trap-1/1");
      mkdirSync(slotDir, { recursive: true });
      const t0 = Date.parse("2026-11-28T08:00:00.000Z");
      const label = computeSlotLabel("trap-1", 1, sha);
      const prep = makePreparedTrapRequestFromDir(trapDir, "trap-1", label);
      seedAnchoredSlotIntent(slotDir, {
        item_id: "trap-1",
        run_index: 1,
        source_sha256: sha,
        slot_label: label,
        idempotency_key: prep.idempotency_key,
        request_body: prep.request_body,
        started_at: new Date(t0).toISOString(),
        deadline_at: new Date(t0 + 10_000).toISOString(),
        submitted_at: new Date(t0 + 1_000).toISOString(),
        goal_id: null,
      });

      let clockMs = t0 + 9_000;
      let submitCalls = 0;
      const res = await runTrapItem({
        trapDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => clockMs,
        onAfterPreSendValidation: () => {
          // Simulate synchronous validation + requestHash crossing deadline!
          clockMs = t0 + 10_200;
        },
        port: {
          prepareRequest: async () => {
            throw new Error("must not prepare on replay");
          },
          submitRequestBody: async () => {
            submitCalls += 1;
            return { goal_id: ID.goal, replayed: true };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      } as Parameters<typeof runTrapItem>[0]);

      expect(submitCalls).toBe(0);
      expect(res.exitCode).toBe(11);
      const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
      expect(rec["status"]).toBe("error");
      expect(rec["cleanup_confirmed"]).toBe(false);
    }

    // Case B: Replay advances 4s during validation (leaving only 1s before deadline) -> submitRequestBody receives updated budget <= 1000ms!
    {
      const { trapDir, sha } = setupOneItemTrap("r6-04-replay-updated-budget");
      const slotDir = join(trapDir, "runs/trap-1/1");
      mkdirSync(slotDir, { recursive: true });
      const t0 = Date.parse("2026-11-28T08:00:00.000Z");
      const label = computeSlotLabel("trap-1", 1, sha);
      const prep = makePreparedTrapRequestFromDir(trapDir, "trap-1", label);
      seedAnchoredSlotIntent(slotDir, {
        item_id: "trap-1",
        run_index: 1,
        source_sha256: sha,
        slot_label: label,
        idempotency_key: prep.idempotency_key,
        request_body: prep.request_body,
        started_at: new Date(t0).toISOString(),
        deadline_at: new Date(t0 + 10_000).toISOString(),
        submitted_at: new Date(t0 + 1_000).toISOString(),
        goal_id: null,
      });

      let clockMs = t0 + 5_000;
      let observedTimeoutMs = -1;
      await runTrapItem({
        trapDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => clockMs,
        onAfterPreSendValidation: () => {
          clockMs = t0 + 9_000; // Only 1000ms remain after validation!
        },
        port: {
          prepareRequest: async () => {
            throw new Error("must not prepare on replay");
          },
          submitRequestBody: async (_body, _key, ctx) => {
            observedTimeoutMs = ctx?.timeoutMs ?? -1;
            throw new Error("stop after capturing budget");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      } as Parameters<typeof runTrapItem>[0]);

      expect(observedTimeoutMs).toBe(1_000);
    }
  });
});
