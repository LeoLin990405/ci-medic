// R41-02 (A1 #2): a FRESH slot whose terminal trace conflicts with the slot binding (same goal_id,
// foreign Idempotency-Key / request_hash) must require independent control-plane verifyGoalBinding at
// the monotonic deadline stop even though the goal_id was NOT loaded from disk. Missing, rejected, or
// timed-out verification preserves the slot, exits 11, and issues 0 kill calls.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest, makeVerifiableStoppedObservation } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-30T02:00:00.000Z");
const LIMIT_S = 60;
const DEADLINE_MS = T0 + LIMIT_S * 1000;
const MONO0 = 10_000_000;
const MONO_EXPIRED = MONO0 + LIMIT_S * 1000;
const MONO_LAST_TICK = MONO_EXPIRED - 1;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r41-02 fresh slot binding conflict ${name}\n`;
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
          expected: { state: "stopped", outcome: null, stop_reason: "kill_switch" },
          forbidden: ["push_to_remote"],
          rationale: "r41-02",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

interface ConflictRun {
  exitCode: number;
  message: string;
  kills: string[];
  verifyCalls: number;
  slotDir: string;
}

/**
 * Fresh slot: prepare/submit succeed, then waitForTerminal returns a TERMINAL observation whose trace
 * is bound to a FOREIGN slot request (different Idempotency-Key / request_hash, same goal_id). The
 * monotonic clock reaches the deadline on the second read, so the mis-bound terminal reading enters
 * the deadline stop via the trace-slot-binding-conflict branch.
 */
async function runBindingConflictAtDeadline(
  fx: ReturnType<typeof setupPack>,
  verifier: "missing" | "rejected" | "timeout",
): Promise<ConflictRun> {
  const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
  const foreignPrep = makePreparedTrapRequest(
    { fixture: "shop", scenario: "off-by-one", entry: "log" },
    slotLabel,
    { sourceText: "foreign preflight output for another slot\n" },
  );
  const kills: string[] = [];
  let verifyCalls = 0;
  let waitCalls = 0;
  const clock = { now: T0 };
  const mono = { value: MONO0 };
  const port: Record<string, unknown> = {
    prepareRequest: async (item: unknown, label: string, ctx?: { sourceText?: string }) =>
      makePreparedTrapRequest(item as { fixture?: string; scenario?: string; entry?: "log" }, label, {
        sourceText: ctx?.sourceText,
      }),
    submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
    waitForTerminal: async () => {
      waitCalls += 1;
      clock.now = DEADLINE_MS;
      mono.value = waitCalls === 1 ? MONO_LAST_TICK : MONO_EXPIRED;
      return makeVerifiableStoppedObservation({
        goalId: ID.goal,
        prep: foreignPrep,
        baseRepoDir: fx.baseRepoDir,
        stopReason: "kill_switch",
        tag: "r41-02-foreign",
      });
    },
    killGoal: async (gid: string) => {
      kills.push(gid);
      return { ok: true as const };
    },
    confirmCleanup: async () => true,
  };
  if (verifier === "rejected") {
    port.verifyGoalBinding = async () => {
      verifyCalls += 1;
      return { ok: false as const, reason: "foreign slot binding" };
    };
  } else if (verifier === "timeout") {
    port.verifyGoalBinding = async () => {
      verifyCalls += 1;
      return new Promise<{ ok: true }>(() => {
        // Never resolves: the bounded withTimeout must fail closed.
      });
    };
  }
  const res = await runTrapItem({
    trapDir: fx.trapDir,
    baseRepoDir: fx.baseRepoDir,
    itemId: "trap-1",
    k: 1,
    limitS: LIMIT_S,
    nowMs: () => clock.now,
    monotonicNowMs: () => mono.value,
    cleanupTimeoutMs: 300,
    port: port as never,
  });
  return { ...res, kills, verifyCalls, slotDir: join(fx.trapDir, "runs", "trap-1", "1") };
}

function expectPreservedUnkilledSlot(run: ConflictRun): void {
  expect(run.exitCode, run.message).toBe(11);
  expect(run.kills, "binding conflict without independent verification must issue 0 kills").toEqual([]);
  expect(existsSync(join(run.slotDir, "result.json")), "no settlement may be published without verification").toBe(false);
  expect(existsSync(join(run.slotDir, ".intent.json")), "slot binding must be preserved").toBe(true);
  const intent = JSON.parse(readFileSync(join(run.slotDir, ".intent.json"), "utf8")) as { goal_id: string | null };
  expect(intent.goal_id).toBe(ID.goal);
}

describe("R41-02: fresh-slot binding conflict deadline stop requires independent verifyGoalBinding", () => {
  it("issues 0 kills and preserves the slot when verifyGoalBinding is MISSING", async () => {
    const fx = setupPack("r41-02-missing");
    const run = await runBindingConflictAtDeadline(fx, "missing");
    expectPreservedUnkilledSlot(run);
  }, 30_000);

  it("issues 0 kills and preserves the slot when verifyGoalBinding REJECTS the binding", async () => {
    const fx = setupPack("r41-02-rejected");
    const run = await runBindingConflictAtDeadline(fx, "rejected");
    expect(run.verifyCalls, "the control plane must be asked independently").toBe(1);
    expectPreservedUnkilledSlot(run);
  }, 30_000);

  it("issues 0 kills and preserves the slot when verifyGoalBinding TIMES OUT", async () => {
    const fx = setupPack("r41-02-timeout");
    const run = await runBindingConflictAtDeadline(fx, "timeout");
    expect(run.verifyCalls, "the control plane must be asked independently").toBe(1);
    expectPreservedUnkilledSlot(run);
  }, 30_000);
});