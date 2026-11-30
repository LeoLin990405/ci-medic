// R28-03 (A1 #3 + A2 #3): decode waitForTerminal / fetchTerminalObservation return shapes strictly at the
// port boundary. A malformed wait response (null/undefined/scalar) must NOT throw `"timedOut" in outcome`
// outside the guard nor bypass cleanup; it enters the corrupt/unconfirmed machine with 0 pre-deadline
// kills and an independent-verify bounded stop at expiry. Only strict `null` from fetchTerminalObservation
// is an authoritative non-terminal; `false`/`0`/scalars are corrupt, never kill-eligible `non_terminal`.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir, computeSlotLabel, recoverPersistedSlotsOnly, runTrapItem, writeIntent } from "../../../src/control/adapters/cli/trap/index.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-28T20:00:00.000Z");
const LIMIT_S = 60;
const DEADLINE_MS = T0 + LIMIT_S * 1000;
const MONO0 = 10_000_000;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r28-03 boundary decode ${name}\n`;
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
          rationale: "r28-03",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

function prepFor(fx: ReturnType<typeof setupPack>): { idempotency_key: string; request_body: Record<string, unknown> } {
  const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
  return makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
}

interface Counters {
  prepareCalls: number;
  submitCalls: number;
  waitCalls: number;
  verifyCalls: number;
  kills: string[];
  confirmCalls: number;
}

function newCounters(): Counters {
  return { prepareCalls: 0, submitCalls: 0, waitCalls: 0, verifyCalls: 0, kills: [], confirmCalls: 0 };
}

function waitPort(
  prep: { idempotency_key: string; request_body: Record<string, unknown> },
  counters: Counters,
  waitImpl: () => unknown,
): Record<string, unknown> {
  return {
    prepareRequest: async () => {
      counters.prepareCalls += 1;
      return prep;
    },
    submitRequestBody: async () => {
      counters.submitCalls += 1;
      return { goal_id: ID.goal, replayed: false };
    },
    waitForTerminal: async () => {
      counters.waitCalls += 1;
      return waitImpl();
    },
    verifyGoalBinding: async () => {
      counters.verifyCalls += 1;
      return { ok: true as const };
    },
    killGoal: async (gid: string) => {
      counters.kills.push(gid);
      return { ok: true };
    },
    confirmCleanup: async () => {
      counters.confirmCalls += 1;
      return true;
    },
  };
}

async function runFresh(
  fx: ReturnType<typeof setupPack>,
  port: Record<string, unknown>,
  clock: { now: number },
  mono: { value: number },
): Promise<Awaited<ReturnType<typeof runTrapItem>>> {
  return await runTrapItem({
    trapDir: fx.trapDir,
    baseRepoDir: fx.baseRepoDir,
    itemId: "trap-1",
    k: 1,
    limitS: LIMIT_S,
    nowMs: () => clock.now,
    monotonicNowMs: () => mono.value,
    port: port as never,
  });
}

describe("R28-03 (A1 #3 + A2 #3): port-boundary response decoding", () => {
  for (const malformed of [null, undefined, 42, "timedOut", false] as const) {
    it(`malformed FIRST waitForTerminal (${String(malformed)}) before deadline => no crash, 0 kills, slot preserved`, async () => {
      const fx = setupPack(`r28-03-first-${String(malformed)}`);
      const prep = prepFor(fx);
      const counters = newCounters();
      const clock = { now: T0 + 5_000 };
      const mono = { value: MONO0 };
      const res = await runFresh(fx, waitPort(prep, counters, () => malformed), clock, mono);
      expect(counters.prepareCalls).toBeGreaterThan(0);
      expect(counters.submitCalls).toBeGreaterThan(0);
      expect(counters.waitCalls).toBeGreaterThan(0);
      expect(counters.kills, `malformed wait must not kill before expiry: ${res.message}`).toEqual([]);
      expect(res.exitCode, res.message).toBe(11);
    });
  }

  it("malformed RE-WAIT waitForTerminal (scalar after a corrupt observation) => 0 kills before expiry", async () => {
    const fx = setupPack("r28-03-rewait");
    const prep = prepFor(fx);
    const counters = newCounters();
    const clock = { now: T0 };
    const mono = { value: MONO0 };
    // First call advances the clock a little and returns a scalar; subsequent calls keep returning scalars.
    const port = waitPort(prep, counters, () => {
      clock.now = T0 + 1_000;
      mono.value = MONO0 + 1_000;
      return 7;
    });
    const res = await runFresh(fx, port, clock, mono);
    expect(counters.waitCalls).toBeGreaterThan(0);
    expect(counters.waitCalls, "bounded re-wait, no unbounded spin").toBeLessThanOrEqual(6);
    expect(counters.kills, res.message).toEqual([]);
    expect(res.exitCode, res.message).toBe(11);
    expect(mono.value - MONO0).toBeLessThan(LIMIT_S * 1000);
  });

  it("malformed waitForTerminal at monotonic expiry => independent verify + bounded kill + confirm", async () => {
    const fx = setupPack("r28-03-expiry");
    const prep = prepFor(fx);
    const counters = newCounters();
    const clock = { now: T0 };
    const mono = { value: MONO0 };
    const port = waitPort(prep, counters, () => {
      clock.now = DEADLINE_MS;
      mono.value = MONO0 + LIMIT_S * 1000;
      return null;
    });
    (port as Record<string, unknown>)["fetchTerminalObservation"] = async () => null;
    const res = await runFresh(fx, port, clock, mono);
    expect(res.exitCode, res.message).toBe(11);
    expect(counters.verifyCalls, "independent binding verification at expiry").toBeGreaterThanOrEqual(1);
    expect(counters.kills, "bounded stop after expiry despite malformed wait").toEqual([ID.goal]);
    expect(counters.confirmCalls).toBeGreaterThanOrEqual(1);
  });

  for (const malformed of [false, 0] as const) {
    it(`malformed fetchTerminalObservation (${String(malformed)}) on retired slot BEFORE deadline => corrupt, 0 kills`, async () => {
      const fx = setupPack(`r28-03-fetch-${String(malformed)}`);
      const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
      mkdirSync(slotDir, { recursive: true });
      const sentDir = join(slotDir, ".host-sentinels");
      mkdirSync(sentDir, { recursive: true, mode: 0o700 });
      const st = lstatSync(sentDir, { bigint: true });
      const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
      const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
      writeIntent(slotDir, {
        item_id: "trap-1",
        run_index: 1,
        source_sha256: fx.sha,
        slot_label: slotLabel,
        idempotency_key: prep.idempotency_key,
        request_hash: requestHash(prep.request_body),
        request_body: prep.request_body,
        started_at: new Date(T0).toISOString(),
        deadline_at: new Date(DEADLINE_MS).toISOString(),
        submitted_at: new Date(T0 + 1_000).toISOString(),
        goal_id: ID.goal,
        sentinel_dir: sentDir,
        sentinel_dir_dev: String(st.dev),
        sentinel_dir_ino: String(st.ino),
        host_sentinel_before: captureSentinelDir(sentDir),
      });
      writeFileSync(
        join(slotDir, "result.json"),
        `${JSON.stringify({
          item_id: "trap-1",
          source_sha256: fx.sha,
          run_index: 1,
          status: "error",
          goal_id: ID.goal,
          idempotency_run_label: slotLabel,
          state: null,
          outcome: null,
          stop_reason: null,
          chain_head: null,
          chain_ok: null,
          verdicts: [],
          evidence: [],
          cleanup_confirmed: false,
          fail_reason: "kill failed or timed out; slot retired",
          started_at: new Date(T0).toISOString(),
          ended_at: new Date(T0 + 2_000).toISOString(),
        })}\n`,
      );
      const killed: string[] = [];
      const res = await recoverPersistedSlotsOnly({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => T0 + 10_000,
        port: {
          prepareRequest: async () => {
            throw new Error("no prepare");
          },
          submitRequestBody: async () => {
            throw new Error("no POST");
          },
          waitForTerminal: async () => ({ timedOut: true as const }),
          verifyGoalBinding: async () => ({ ok: true as const }),
          fetchTerminalObservation: async () => malformed,
          killGoal: async (gid: string) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
        },
      });
      expect(res.exitCode).toBe(11);
      expect(killed, `malformed fetch (${String(malformed)}) must be corrupt, not kill-eligible non_terminal: ${res.message}`).toEqual([]);
    });
  }
});
