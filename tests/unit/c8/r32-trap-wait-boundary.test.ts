// R32-02: waitForTerminal decoding is a discriminated boundary. Corrupt observations do not
// kill before the deadline, and a later unconfirmed terminal chain is not labeled "wait clock frozen".
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import type { TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest, makeVerifiableStoppedObservation } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-28T20:00:00.000Z");
const LIMIT_S = 60;
const LIMIT_MS = LIMIT_S * 1000;
const MONO0 = 10_000_000;
const DEADLINE = MONO0 + LIMIT_MS;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r32-02 wait boundary ${name}\n`;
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
          rationale: "r32-02",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, body };
}

function foreignGoalLifecycle(obs: TrapTerminalObservation): TrapTerminalObservation {
  const life = obs.precheckRecord?.lifecycle ?? [];
  return {
    ...obs,
    precheckRecord: obs.precheckRecord
      ? { ...obs.precheckRecord, lifecycle: life.map((row, idx) => (idx === 0 ? { ...row, goal_id: ID.goal2 } : row)) }
      : obs.precheckRecord,
  };
}

function unconfirmedTerminal(obs: TrapTerminalObservation): TrapTerminalObservation {
  return {
    ...obs,
    lifecycleRecords: obs.lifecycleRecords.filter((row) => row.source !== "supervisor"),
    precheckRecord: obs.precheckRecord
      ? { ...obs.precheckRecord, lifecycle: (obs.precheckRecord.lifecycle ?? []).filter((row) => row.source !== "supervisor") }
      : obs.precheckRecord,
  };
}

describe("R32-02: discriminated wait boundary", () => {
  it("treats { timedOut: true, events: non-array } as corrupt and does not kill without an independent binding check", async () => {
    const fx = setupPack("r32-02-bad-timeout");
    let mono = MONO0;
    let killCalls = 0;
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText ?? fx.body }),
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => {
          mono = DEADLINE;
          return { timedOut: true, events: "bad" };
        },
        killGoal: async () => {
          killCalls += 1;
          return { ok: true as const };
        },
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
      } as never,
    });
    expect(killCalls, res.message).toBe(0);
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).not.toMatch(/wait clock frozen/);
  });

  it("does not kill a foreign-Goal lifecycle before the deadline, and verifies binding before the post-deadline kill", async () => {
    const fx = setupPack("r32-02-foreign-lifecycle");
    const preps = new Map<string, { idempotency_key: string; request_body: unknown }>();
    let mono = MONO0;
    let calls = 0;
    let prematureKills = 0;
    const order: string[] = [];
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText ?? fx.body });
          preps.set(req.idempotency_key, req);
          return req;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async (goalId, _deadline, ctx) => {
          calls += 1;
          const prep = preps.get(ctx?.idempotencyKey ?? "");
          if (!prep) throw new Error("missing prep");
          const full = makeVerifiableStoppedObservation({ goalId, prep, baseRepoDir: fx.baseRepoDir, tag: "r32-02-foreign" });
          if (calls === 1) {
            mono += 1_000;
            return foreignGoalLifecycle(full);
          }
          mono = DEADLINE;
          return { timedOut: true as const };
        },
        verifyGoalBinding: async () => {
          order.push("verify");
          return { ok: true as const };
        },
        killGoal: async () => {
          if (mono < DEADLINE) prematureKills += 1;
          order.push("kill");
          return { ok: true as const };
        },
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
      } as never,
    });
    expect(prematureKills, res.message).toBe(0);
    expect(order.indexOf("verify"), res.message).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("verify")).toBeLessThan(order.indexOf("kill"));
    expect(res.message).not.toMatch(/wait clock frozen/);
  });

  it("does not false-exit 11 with wait clock frozen when a corrupt observation is followed by an unconfirmed terminal chain", async () => {
    const fx = setupPack("r32-02-unconfirmed-after-corrupt");
    const preps = new Map<string, { idempotency_key: string; request_body: unknown }>();
    let mono = MONO0;
    let calls = 0;
    let prematureKills = 0;
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText ?? fx.body });
          preps.set(req.idempotency_key, req);
          return req;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async (goalId, _deadline, ctx) => {
          calls += 1;
          const prep = preps.get(ctx?.idempotencyKey ?? "");
          if (!prep) throw new Error("missing prep");
          const full = makeVerifiableStoppedObservation({ goalId, prep, baseRepoDir: fx.baseRepoDir, tag: "r32-02-seq" });
          if (calls === 1) {
            mono += 1_000;
            return foreignGoalLifecycle(full);
          }
          if (calls === 2) {
            mono += 1_000;
            return unconfirmedTerminal(full);
          }
          mono = DEADLINE;
          return { timedOut: true as const };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => {
          if (mono < DEADLINE) prematureKills += 1;
          return { ok: true as const };
        },
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
      } as never,
    });
    expect(prematureKills, res.message).toBe(0);
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).not.toMatch(/wait clock frozen/);
  });
});
