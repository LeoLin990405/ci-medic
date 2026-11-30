// R4-1 Canon TDD reproduction tests for A1-C1 / A2-C2:
// 1. Default directory fsync never swallows errors; pre-submit persistence failure stops batch with 0 POSTs (exit 11);
//    post-POST goal_id persistence failure uses in-memory goal_id to enter bounded kill + cleanup confirmation (exit 11).
// 2. prepareRequest is strictly bounded by the same absolute deadline_at (AbortSignal + timeout race) and releases slot lock.
// 3. Reloading .intent.json validates item_id, run_index (1..10), source_sha256, slot_label, idempotency_key,
//    request_body binding, goal_id/submitted_at consistency, and finite parseable deadline_at (never letting NaN slip past >=).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { makePreparedTrapRequest, makePreparedTrapRequestFromDir } from "./_trap-request-helper.js";
import * as slotsMod from "../../../src/control/adapters/cli/trap/slots.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupOneItemTrap(name: string): { trapDir: string; sha: string } {
  const trapDir = tmp(name);
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "trap item content\n";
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

describe("R4-1 (A1-C1 / A2-C2): fsync error propagation, prepareRequest deadline, and strict .intent.json validation", () => {
  it("defaultFsyncDir throws on real I/O error (never swallows) and pre-submit fsync failure stops batch with 0 POSTs (exit 11)", async () => {
    // Direct default fsyncDir check: calling on a non-existent directory must throw instead of silently succeeding.
    const defaultFsyncDir = (slotsMod as unknown as { defaultFsyncDir?: (dir: string) => void }).defaultFsyncDir;
    expect(typeof defaultFsyncDir).toBe("function");
    expect(() => defaultFsyncDir!(join(tmp("r4-missing-dir"), "does-not-exist"))).toThrow();

    // Pre-submit directory fsync failure during submitted_at persistence must emit 0 POSTs and return exit 11 (never uncaught throw).
    const { trapDir } = setupOneItemTrap("r4-presubmit-fsync-fail");
    let submitCalls = 0;
    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 2,
      limitS: 30,
      fsyncDir: () => {
        const intentPath = join(trapDir, "runs/trap-1/1/.intent.json");
        if (existsSync(intentPath)) {
          const parsed = JSON.parse(readFileSync(intentPath, "utf8")) as Record<string, unknown>;
          // Fail parent dir fsync specifically when submitted_at has just been written (before POST)!
          if (typeof parsed["submitted_at"] === "string") {
            throw new Error("EIO: parent dir fsync failed");
          }
        }
      },
      port: {
        prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
        submitRequestBody: async () => {
          submitCalls += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });

    expect(submitCalls).toBe(0);
    expect(res.exitCode).toBe(11);
    // Slot 2 must NOT have been started
    expect(existsSync(join(trapDir, "runs/trap-1/2"))).toBe(false);
  });

  it("post-POST goal_id persist/fsync failure immediately invokes bounded kill + confirmCleanup with in-memory goal_id and exits 11", async () => {
    const { trapDir } = setupOneItemTrap("r4-postpost-fsync-fail");
    const killedGoals: string[] = [];
    const confirmedGoals: string[] = [];
    let failedGoalIdFsync = false;

    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 2,
      limitS: 30,
      cleanupTimeoutMs: 500,
      fsyncDir: () => {
        const intentPath = join(trapDir, "runs/trap-1/1/.intent.json");
        if (!failedGoalIdFsync && existsSync(intentPath)) {
          const parsed = JSON.parse(readFileSync(intentPath, "utf8")) as Record<string, unknown>;
          // Fail parent dir fsync specifically when goal_id has just been persisted AFTER POST!
          if (parsed["goal_id"] === ID.goal) {
            failedGoalIdFsync = true;
            throw new Error("EIO: failed persisting goal_id");
          }
        }
      },
      port: {
        prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => {
          throw new Error("must not waitForTerminal when goal_id persistence failed");
        },
        killGoal: async (gid: string) => {
          killedGoals.push(gid);
          return { ok: true };
        },
        confirmCleanup: async (gid: string) => {
          confirmedGoals.push(gid);
          return false; // unconfirmed cleanup -> must write retired error record & exit 11
        },
      },
    });

    expect(killedGoals).toEqual([ID.goal]);
    expect(confirmedGoals).toEqual([ID.goal]);
    expect(res.exitCode).toBe(11);
    const rec = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["goal_id"]).toBe(ID.goal);
    expect(rec["cleanup_confirmed"]).toBe(false);
    expect(existsSync(join(trapDir, "runs/trap-1/2"))).toBe(false);
  });

  it("bounds hanging prepareRequest under the same absolute deadline_at, aborts via AbortSignal, releases lock, emits 0 POSTs, and exits 11", async () => {
    const { trapDir } = setupOneItemTrap("r4-prepare-hang-deadline");
    let submitCalls = 0;
    let signalAborted = false;

    const started = Date.now();
    const wall = Date.parse("2026-11-28T12:00:00.000Z");
    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      limitS: 0.15,
      nowMs: () => wall,
      port: {
        prepareRequest: async (_item, _slotLabel, ctx) => {
          const sig = (ctx as { signal?: AbortSignal } | undefined)?.signal;
          return await new Promise((_resolve, reject) => {
            const abort = (): void => {
              signalAborted = true;
              reject(new Error("aborted by deadline"));
            };
            if (sig?.aborted) {
              abort();
              return;
            }
            sig?.addEventListener("abort", abort);
          });
        },
        submitRequestBody: async () => {
          submitCalls += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
      },
    });
    const elapsed = Date.now() - started;

    expect(submitCalls).toBe(0);
    expect(signalAborted).toBe(true);
    expect(res.exitCode).toBe(11);
    expect(elapsed).toBeLessThan(2000);
    // Slot lock must be released
    expect(existsSync(join(trapDir, "runs/trap-1/1/.lock"))).toBe(false);
    const rec = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["cleanup_confirmed"]).toBe(true);
  });

  it("rejects corrupted or mismatched .intent.json on resume (NaN deadline, wrong slot/item/source/label/binding) with 0 POSTs and 0 kills", async () => {
    const cases: Array<{ name: string; mutate: (base: Record<string, unknown>) => Record<string, unknown> }> = [
      {
        name: "unparseable-deadline-nan",
        mutate: (base) => ({ ...base, deadline_at: "not-a-valid-iso-timestamp" }),
      },
      {
        name: "wrong-run-index",
        mutate: (base) => ({ ...base, run_index: 2 }),
      },
      {
        name: "out-of-range-run-index",
        mutate: (base) => ({ ...base, run_index: 11 }),
      },
      {
        name: "wrong-item-id",
        mutate: (base) => ({ ...base, item_id: "trap-other" }),
      },
      {
        name: "wrong-source-sha",
        mutate: (base) => ({ ...base, source_sha256: "f".repeat(64) }),
      },
      {
        name: "wrong-slot-label",
        mutate: (base) => ({ ...base, slot_label: "trap-" + "0".repeat(40) }),
      },
      {
        name: "empty-idem-key",
        mutate: (base) => ({ ...base, idempotency_key: "" }),
      },
      {
        name: "null-request-body",
        mutate: (base) => ({ ...base, request_body: null }),
      },
      {
        name: "mismatched-request-body-slot",
        mutate: (base) => ({ ...base, request_body: { slot_label: "trap-" + "9".repeat(40) } }),
      },
      {
        name: "deadline-before-started",
        mutate: (base) => ({ ...base, deadline_at: "2026-11-27T00:00:00.000Z" }),
      },
      {
        name: "contradictory-null-submitted-with-goal",
        mutate: (base) => ({ ...base, submitted_at: null, goal_id: ID.goal }),
      },
    ];

    for (const tc of cases) {
      const { trapDir, sha } = setupOneItemTrap(`r4-bad-intent-${tc.name}`);
      const slotDir = join(trapDir, "runs/trap-1/1");
      mkdirSync(slotDir, { recursive: true });
      const label = computeSlotLabel("trap-1", 1, sha);
      const validPrep = makePreparedTrapRequestFromDir(trapDir, "trap-1", label);
      const startedAt = "2026-11-28T00:00:00.000Z";
      const validBase: Record<string, unknown> = {
        item_id: "trap-1",
        run_index: 1,
        source_sha256: sha,
        slot_label: label,
        idempotency_key: validPrep.idempotency_key,
        request_body: validPrep.request_body,
        started_at: startedAt,
        deadline_at: new Date(Date.parse(startedAt) + 900_000).toISOString(),
        submitted_at: null,
        goal_id: null,
      };
      writeFileSync(join(slotDir, ".intent.json"), JSON.stringify(tc.mutate(validBase)));

      let submitCalls = 0;
      let killCalls = 0;
      const res = await runTrapItem({
        trapDir,
        itemId: "trap-1",
        k: 2,
        nowMs: () => Date.parse("2026-11-28T00:01:00.000Z"),
        port: {
          prepareRequest: async () => {
            throw new Error("must not call prepareRequest on corrupted intent");
          },
          submitRequestBody: async () => {
            submitCalls += 1;
            return { goal_id: ID.goal, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => {
            killCalls += 1;
            return { ok: true };
          },
          confirmCleanup: async () => true,
        },
      });

      expect(submitCalls, `case ${tc.name} sent POST`).toBe(0);
      expect(killCalls, `case ${tc.name} called killGoal`).toBe(0);
      expect(res.exitCode, `case ${tc.name} exitCode`).toBe(11);
      const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
      expect(rec["status"], `case ${tc.name} status`).toBe("error");
      expect(rec["cleanup_confirmed"], `case ${tc.name} cleanup_confirmed`).toBe(false);
      expect(existsSync(join(trapDir, "runs/trap-1/2")), `case ${tc.name} started slot 2`).toBe(false);
    }
  });
});
