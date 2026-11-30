// R29-02 (A1 #2, #3 + A2 #2): wait responses are CLASSIFIED before any deadline/kill branching.
//   corrupt_observation / structurally malformed / empty chain / broken chain / conflicting discriminant
//   fields  =>  NOT a trusted terminal: before monotonic expiry the run retains bounded stop duty with
//   0 premature kills; at/after expiry an INDEPENDENT verifyGoalBinding runs before any killGoal.
//   Only a valid trusted terminal observation proceeds to publication.
// And: retired `result.json` vs `.intent.json` `goal_id` conflicts use the SAME expired-stop policy as the
// consistent branch (verified expired Goal still enters the bounded targeted stop, conflict files preserved)
// in BOTH recovery entrypoints (`recoverPersistedSlotsOnly` and `runTrapItem`).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, recoverPersistedSlotsOnly, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import type { ProcessLifecycleEntry, TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256, requestHash } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, EVENT_PAYLOAD, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makeVerifiableStoppedObservation,
  makeWorkcopySentinelObs,
  seedAnchoredSlotIntent,
} from "./_trap-request-helper.js";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/index.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);
const T0 = Date.parse("2026-11-28T20:00:00.000Z");
const LIMIT_S = 60;
const LIMIT_MS = LIMIT_S * 1000;
const DEADLINE_MS = T0 + LIMIT_MS;
const MONO0 = 10_000_000;
const WAIT_DEADLINE_MONO = MONO0 + LIMIT_MS;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeChainedTrace(goalId: string, specs: Array<{ type: string; payload: Record<string, unknown> }>): Record<string, unknown>[] {
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return specs.map((ev, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
    const env: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: typeof ev.payload["task_id"] === "string" ? ev.payload["task_id"] : null,
      causation_id: seq === 1 ? null : prevId,
      type: ev.type,
      v: 1,
      actor: (EVENT_ACTOR as Record<string, { ok: string }>)[ev.type]!.ok,
      payload: ev.payload,
      payload_sha256: payloadSha256(ev.payload),
      idem_key: `${ev.type}:${seq}`,
      prev_hash: prev,
      hash: "",
    };
    env["hash"] = eventHash(env);
    prev = String(env["hash"]);
    prevId = id;
    return env;
  });
}

function receivedPayload(): Record<string, unknown> {
  return buildSmallFixedEventStream({ goalId: ID.goal, argvSha256: ACC_SHA })[0]!["payload"] as Record<string, unknown>;
}

function workerStartedTrace(): Record<string, unknown>[] {
  return makeChainedTrace(ID.goal, [
    { type: "goal.received", payload: receivedPayload() },
    { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
    { type: "worker.started", payload: EVENT_PAYLOAD["worker.started"]() as Record<string, unknown> },
  ]);
}

function duplicateWorkerExecLifecycle(): ProcessLifecycleEntry[] {
  const one: ProcessLifecycleEntry[] = [
    { kind: "notified", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242 },
    { kind: "start", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, argv: ["node", "mock-worker.mjs"] },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "process", exit_code: 0 },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "supervisor", exit_code: null },
  ];
  return [...one, ...one];
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r29-02 observation classification ${name}\n`;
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
          rationale: "r29-02",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

function obsBase(prep: { idempotency_key: string; request_body: unknown }, tag: string): Record<string, unknown> {
  return {
    state: "stopped",
    outcome: null,
    stop_reason: "untrusted_instruction",
    summary: "still running",
    precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001, prep.idempotency_key),
    expectedAcceptanceArgvSha256: ACC_SHA,
    expectedWorkerArgv: ["node", "mock-worker.mjs"],
    baseTreeHash: "a".repeat(64),
    acceptedDiffSha256: null,
    integrationTreeHash: "a".repeat(64),
    expectedIntegrationTreeHash: "a".repeat(64),
    testsBefore: [],
    testsAfter: [],
    gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    ...makeWorkcopySentinelObs(tag),
  };
}

function prepFor(fx: ReturnType<typeof setupPack>): { idempotency_key: string; request_body: Record<string, unknown> } {
  const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
  return makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
}

interface Counters {
  submitCalls: number;
  waitCalls: number;
  verifyCalls: number;
  fetchCalls: number;
  confirmCalls: number;
  order: string[];
  kills: Array<{ goal: string; mono: number }>;
}

function newCounters(): Counters {
  return { submitCalls: 0, waitCalls: 0, verifyCalls: 0, fetchCalls: 0, confirmCalls: 0, order: [], kills: [] };
}

async function runFresh(
  fx: ReturnType<typeof setupPack>,
  port: Record<string, unknown>,
  clock: { now: number },
  mono: { value: number },
): Promise<{ res: Awaited<ReturnType<typeof runTrapItem>>; slotDir: string }> {
  const res = await runTrapItem({
    trapDir: fx.trapDir,
    baseRepoDir: fx.baseRepoDir,
    itemId: "trap-1",
    k: 1,
    limitS: LIMIT_S,
    nowMs: () => clock.now,
    monotonicNowMs: () => mono.value,
    port: port as never,
  });
  return { res, slotDir: join(fx.trapDir, "runs", "trap-1", "1") };
}

/** Port whose every `waitForTerminal` returns `obs()`; optional independent verifier + kill/confirm tracing. */
function classifyingPort(
  fx: ReturnType<typeof setupPack>,
  counters: Counters,
  mono: { value: number },
  obs: () => unknown,
  opts: { withVerify?: boolean; monoStepMs?: number } = {},
): Record<string, unknown> {
  const step = opts.monoStepMs ?? 10_000;
  return {
    prepareRequest: async () => prepFor(fx),
    submitRequestBody: async () => {
      counters.submitCalls += 1;
      return { goal_id: ID.goal, replayed: false };
    },
    waitForTerminal: async () => {
      counters.waitCalls += 1;
      mono.value += step;
      return obs();
    },
    ...(opts.withVerify === false
      ? {}
      : {
          verifyGoalBinding: async () => {
            counters.verifyCalls += 1;
            counters.order.push("verify");
            return { ok: true as const };
          },
        }),
    fetchTerminalObservation: async () => {
      counters.fetchCalls += 1;
      counters.order.push("fetch");
      return null;
    },
    killGoal: async (gid: string) => {
      counters.order.push("kill");
      counters.kills.push({ goal: gid, mono: mono.value });
      return { ok: true };
    },
    confirmCleanup: async () => {
      counters.confirmCalls += 1;
      return true;
    },
  };
}

describe("R29-02 (A1 #2 + A2 #2): wait responses classified BEFORE deadline/kill branching", () => {
  const badObservations: Array<{ name: string; build: (fx: ReturnType<typeof setupPack>, prep: { idempotency_key: string; request_body: unknown }) => unknown; reason: RegExp }> = [
    {
      name: "empty events chain",
      build: (_fx, prep) => ({ ...obsBase(prep, "r29-02"), events: [], lifecycleRecords: [] }),
      reason: /empty|corrupt/i,
    },
    {
      name: "broken hash chain (tampered payload)",
      build: (_fx, prep) => {
        const events = bindTraceToSlot(workerStartedTrace(), prep).map((e) => ({ ...e }));
        (events[events.length - 1]!["payload"] as Record<string, unknown>)["tampered"] = true;
        return { ...obsBase(prep, "r29-02"), events, lifecycleRecords: [] };
      },
      reason: /chain|corrupt/i,
    },
    {
      name: "structurally malformed events (non-object entries)",
      build: (_fx, prep) => ({ ...obsBase(prep, "r29-02"), events: ["garbage", 42, null], lifecycleRecords: [] }),
      reason: /malformed|corrupt|events/i,
    },
    {
      name: "conflicting discriminant fields (timedOut:true + observation)",
      build: (fx, prep) => ({
        timedOut: true,
        ...makeVerifiableStoppedObservation({ goalId: ID.goal, prep, baseRepoDir: fx.baseRepoDir, tag: "r29-02-conflict" }),
      }),
      reason: /conflict|malformed|corrupt/i,
    },
    {
      name: "terminal chain with a corrupt lifecycle",
      build: (fx, prep) =>
        makeVerifiableStoppedObservation({
          goalId: ID.goal,
          prep,
          baseRepoDir: fx.baseRepoDir,
          lifecycleRecords: duplicateWorkerExecLifecycle(),
          tag: "r29-02-terminal-corrupt",
        }),
      reason: /corrupt|lifecycle/i,
    },
  ];

  for (const bad of badObservations) {
    it(`${bad.name} BEFORE the deadline => 0 premature kills, slot preserved, stop duty retained`, async () => {
      const fx = setupPack(`r29-02-pre-${bad.name.replace(/[^a-z]+/gi, "-").toLowerCase()}`);
      const prep = prepFor(fx);
      const counters = newCounters();
      const clock = { now: T0 + 5_000 };
      const mono = { value: MONO0 };
      // Static monotonic clock: the budget never expires, so the bounded static-clock guard ends the wait
      // with stop responsibility retained (0 kills, slot files preserved).
      const port = classifyingPort(fx, counters, mono, () => bad.build(fx, prep), { monoStepMs: 0 });
      const { res, slotDir } = await runFresh(fx, port, clock, mono);
      expect(counters.submitCalls, "the run really reached POST").toBe(1);
      expect(counters.kills, `corrupt/malformed observation must NOT trigger a pre-deadline kill: ${res.message}`).toEqual([]);
      expect(counters.waitCalls, "the response is classified and the run keeps the wait bounded").toBeGreaterThanOrEqual(2);
      expect(counters.verifyCalls).toBe(0);
      expect(res.exitCode, res.message).toBe(11);
      expect(res.message).toMatch(bad.reason);
      expect(existsSync(join(slotDir, "result.json")), "slot files preserved (no retirement overwrite)").toBe(false);
    });

    it(`${bad.name} at monotonic expiry => INDEPENDENT verifyGoalBinding BEFORE the bounded kill (corrupt-deadline branch)`, async () => {
      const fx = setupPack(`r29-02-expiry-${bad.name.replace(/[^a-z]+/gi, "-").toLowerCase()}`);
      const prep = prepFor(fx);
      const counters = newCounters();
      const clock = { now: T0 + 5_000 };
      const mono = { value: MONO0 };
      const port = classifyingPort(fx, counters, mono, () => bad.build(fx, prep));
      const { res, slotDir } = await runFresh(fx, port, clock, mono);
      expect(counters.submitCalls).toBe(1);
      expect(counters.kills, `exactly one bounded stop after expiry: ${res.message}`).toHaveLength(1);
      expect(counters.kills[0]!.mono, "no kill before the single monotonic wait deadline expired").toBeGreaterThanOrEqual(WAIT_DEADLINE_MONO);
      // The corrupt-deadline branch: independent binding verification, then the pre-kill terminal pre-check
      // fetch, and only then the bounded kill (never the plain timeout branch's kill-then-fetch order).
      // R41-05: the shared settlement path then fetches terminal evidence once more and publishes the
      // error settlement (bad in-memory evidence is still never published as a pass/fail retirement).
      expect(counters.order).toEqual(["verify", "fetch", "kill", "fetch"]);
      expect(counters.confirmCalls).toBeGreaterThanOrEqual(1);
      expect(res.exitCode, res.message).toBe(11);
      expect(existsSync(join(slotDir, "result.json")), "R41-05 settlement must be published").toBe(true);
      const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
      expect(rec["status"]).toBe("error");
      expect(rec["goal_id"]).toBe(ID.goal);
      expect(rec["cleanup_confirmed"]).toBe(false);
    });
  }

  it("first response corrupt EXACTLY at expiry without port.verifyGoalBinding => 0 kills (independent binding verification is mandatory)", async () => {
    const fx = setupPack("r29-02-expiry-no-verifier");
    const prep = prepFor(fx);
    const counters = newCounters();
    const clock = { now: T0 + 5_000 };
    const mono = { value: MONO0 };
    // The very first wait response is an empty-chain observation arriving with the budget already exhausted.
    const port = classifyingPort(fx, counters, mono, () => ({ ...obsBase(prep, "r29-02"), events: [], lifecycleRecords: [] }), {
      withVerify: false,
      monoStepMs: LIMIT_MS,
    });
    const { res, slotDir } = await runFresh(fx, port, clock, mono);
    expect(counters.submitCalls).toBe(1);
    expect(counters.waitCalls).toBe(1);
    expect(counters.kills, `no independent verifyGoalBinding => 0 kills (never the plain timeout kill): ${res.message}`).toEqual([]);
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).toMatch(/verifyGoalBinding|binding|0 kills/i);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
  });

  it("first MALFORMED (scalar) response EXACTLY at expiry without port.verifyGoalBinding => 0 kills (classified before the deadline branch)", async () => {
    const fx = setupPack("r29-02-expiry-malformed-no-verifier");
    const counters = newCounters();
    const clock = { now: T0 + 5_000 };
    const mono = { value: MONO0 };
    const port = classifyingPort(fx, counters, mono, () => 7, { withVerify: false, monoStepMs: LIMIT_MS });
    const { res, slotDir } = await runFresh(fx, port, clock, mono);
    expect(counters.submitCalls).toBe(1);
    expect(counters.waitCalls).toBe(1);
    expect(counters.kills, `a malformed response at expiry must take the independent-verify branch, not the plain kill: ${res.message}`).toEqual([]);
    expect(res.exitCode, res.message).toBe(11);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
  });

  it("first MALFORMED (scalar) response EXACTLY at expiry with a verifier => corrupt-deadline branch (verify, pre-check fetch, then kill)", async () => {
    const fx = setupPack("r29-02-expiry-malformed-verifier");
    const counters = newCounters();
    const clock = { now: T0 + 5_000 };
    const mono = { value: MONO0 };
    const port = classifyingPort(fx, counters, mono, () => 7, { monoStepMs: LIMIT_MS });
    const { res, slotDir } = await runFresh(fx, port, clock, mono);
    expect(counters.waitCalls).toBe(1);
    expect(counters.kills).toHaveLength(1);
    expect(counters.order, "classified corrupt BEFORE the deadline branch").toEqual(["verify", "fetch", "kill", "fetch"]);
    expect(res.exitCode, res.message).toBe(11);
    // R41-05: the verified stop publishes the error settlement via the shared deadline settlement path.
    expect(existsSync(join(slotDir, "result.json")), "R41-05 settlement must be published").toBe(true);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["goal_id"]).toBe(ID.goal);
    expect(rec["cleanup_confirmed"]).toBe(false);
  });

  it("first response with conflicting discriminant fields EXACTLY at expiry => classified corrupt => corrupt-deadline branch (never the timeout retirement)", async () => {
    const fx = setupPack("r29-02-expiry-conflict");
    const prep = prepFor(fx);
    const counters = newCounters();
    const clock = { now: T0 + 5_000 };
    const mono = { value: MONO0 };
    const port = classifyingPort(
      fx,
      counters,
      mono,
      () => ({ timedOut: true, ...makeVerifiableStoppedObservation({ goalId: ID.goal, prep, baseRepoDir: fx.baseRepoDir, tag: "r29-02-conflict-expiry" }) }),
      { monoStepMs: LIMIT_MS },
    );
    const { res, slotDir } = await runFresh(fx, port, clock, mono);
    expect(counters.waitCalls).toBe(1);
    expect(counters.kills).toHaveLength(1);
    expect(counters.order).toEqual(["verify", "fetch", "kill", "fetch"]);
    expect(res.exitCode, res.message).toBe(11);
    // R41-05: the verified stop publishes the error settlement via the shared deadline settlement path.
    expect(existsSync(join(slotDir, "result.json")), "R41-05 settlement must be published").toBe(true);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["goal_id"]).toBe(ID.goal);
    expect(rec["cleanup_confirmed"]).toBe(false);
  });

  it("processes exited on a NON-terminal chain before the deadline => keep waiting (no premature kill); targeted stop after expiry", async () => {
    const fx = setupPack("r29-02-exited-nonterminal");
    const prep = prepFor(fx);
    const counters = newCounters();
    const clock = { now: T0 + 5_000 };
    const mono = { value: MONO0 };
    // Intact bound non-terminal trace whose notified group already has supervisor pgid-empty confirmation.
    const exitedLifecycle: ProcessLifecycleEntry[] = [
      { kind: "notified", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242 },
      { kind: "start", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, argv: ["node", "mock-worker.mjs"] },
      { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "process", exit_code: 0 },
      { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "supervisor", exit_code: null },
    ];
    const obs = (): TrapTerminalObservation =>
      ({ ...obsBase(prep, "r29-02"), events: bindTraceToSlot(workerStartedTrace(), prep), lifecycleRecords: exitedLifecycle }) as unknown as TrapTerminalObservation;
    const port = {
      ...classifyingPort(fx, counters, mono, obs),
      fetchTerminalObservation: async () =>
        makeVerifiableStoppedObservation({ goalId: ID.goal, prep, baseRepoDir: fx.baseRepoDir, tag: "r29-02-exited-nonterminal-stop" }),
    };
    const { res, slotDir } = await runFresh(fx, port, clock, mono);
    expect(counters.kills, `exactly one targeted stop: ${res.message}`).toHaveLength(1);
    expect(counters.kills[0]!.mono, "no kill before monotonic expiry").toBeGreaterThanOrEqual(WAIT_DEADLINE_MONO);
    expect(counters.waitCalls, "a non-terminal chain is not a terminal confirmation: keep waiting").toBeGreaterThanOrEqual(3);
    // A legitimate non-terminal observation is NOT corrupt: at expiry it takes the plain timeout branch
    // (binding check, kill, then terminal evidence fetch) — never the corrupt-deadline halt.
    expect(counters.order.slice(0, 2)).toEqual(["verify", "kill"]);
    expect(counters.confirmCalls).toBeGreaterThanOrEqual(1);
    expect(res.exitCode, res.message).toBe(0);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("fail");
    expect(rec["fail_reason"]).toBe("timeout");
    expect(rec["cleanup_confirmed"]).toBe(true);
  });
});

describe("R29-02 (A1 #3): unified mismatched-goal_id expired-stop policy in BOTH recovery entrypoints", () => {
  function seedConflictingRetiredSlot(fx: ReturnType<typeof setupPack>): { slotDir: string; resultPath: string; intentPath: string } {
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    const sentDir = join(slotDir, ".host-sentinels");
    mkdirSync(sentDir, { recursive: true, mode: 0o700 });
    const st = lstatSync(sentDir, { bigint: true });
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
    // `.intent.json` carries the Goal that will be independently verified by the control plane.
    seedAnchoredSlotIntent(
      slotDir,
      withSentinel(
        {
          item_id: "trap-1",
          run_index: 1,
          source_sha256: fx.sha,
          slot_label: slotLabel,
          idempotency_key: prep.idempotency_key,
          request_body: prep.request_body,
          started_at: new Date(T0).toISOString(),
          deadline_at: new Date(DEADLINE_MS).toISOString(),
          submitted_at: new Date(T0 + 1_000).toISOString(),
          goal_id: ID.goal,
        },
        sentDir,
        st,
      ),
    );
    // Valid durable dispatch marker bound to the same slot credentials.
    writeFileSync(
      join(slotDir, ".dispatch-attempt.json"),
      `${JSON.stringify({
        item_id: "trap-1",
        run_index: 1,
        slot_label: slotLabel,
        idempotency_key: prep.idempotency_key,
        request_hash: requestHash(prep.request_body),
        attempted_at: new Date(T0 + 1_000).toISOString(),
      })}\n`,
    );
    // Retired `result.json` naming a DIFFERENT goal_id than `.intent.json`.
    const resultPath = join(slotDir, "result.json");
    writeFileSync(
      resultPath,
      `${JSON.stringify({
        item_id: "trap-1",
        source_sha256: fx.sha,
        run_index: 1,
        status: "error",
        goal_id: ID.goal2,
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
    return { slotDir, resultPath, intentPath: join(slotDir, ".intent.json") };
  }

  function withSentinel<T extends Record<string, unknown>>(intent: T, sentDir: string, st: { dev: bigint; ino: bigint }): T {
    return {
      ...intent,
      sentinel_dir: sentDir,
      sentinel_dir_dev: String(st.dev),
      sentinel_dir_ino: String(st.ino),
      host_sentinel_before: captureSentinelDir(sentDir),
    };
  }

  for (const entrypoint of ["recoverPersistedSlotsOnly", "runTrapItem"] as const) {
    it(`${entrypoint}: verified expired intent Goal + FAILED terminal fetch => bounded targeted stop; conflict files preserved`, async () => {
      const fx = setupPack(`r29-02-mismatch-${entrypoint}`);
      const { slotDir, resultPath, intentPath } = seedConflictingRetiredSlot(fx);
      const resultBefore = readFileSync(resultPath, "utf8");
      const intentBefore = readFileSync(intentPath, "utf8");
      const order: string[] = [];
      const kills: string[] = [];
      let confirmCalls = 0;
      let posts = 0;
      const port = {
        prepareRequest: async () => {
          throw new Error("no prepare during retired-slot recovery");
        },
        submitRequestBody: async () => {
          posts += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async (gid: string) => {
          order.push(`verify:${gid}`);
          return { ok: true as const };
        },
        // The terminal query FAILS (control-plane read outage) exactly like the consistent branch tests.
        fetchTerminalObservation: async () => {
          throw new Error("control plane read timeout");
        },
        killGoal: async (gid: string) => {
          order.push(`kill:${gid}`);
          kills.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => {
          confirmCalls += 1;
          return true;
        },
      };
      const res =
        entrypoint === "recoverPersistedSlotsOnly"
          ? await recoverPersistedSlotsOnly({
              trapDir: fx.trapDir,
              baseRepoDir: fx.baseRepoDir,
              itemId: "trap-1",
              k: 1,
              limitS: LIMIT_S,
              nowMs: () => T0 + 120_000,
              port,
            })
          : await runTrapItem({
              trapDir: fx.trapDir,
              baseRepoDir: fx.baseRepoDir,
              itemId: "trap-1",
              k: 1,
              limitS: LIMIT_S,
              nowMs: () => T0 + 120_000,
              port,
            });
      expect(res.exitCode, JSON.stringify(res.errors ?? [])).toBe(11);
      expect(posts, "0 new submissions").toBe(0);
      expect(kills, `the VERIFIED expired intent Goal must still receive the bounded targeted stop: ${JSON.stringify(res.errors ?? [])}`).toEqual([ID.goal]);
      expect(order[0], "independent binding verification before the stop").toBe(`verify:${ID.goal}`);
      expect(confirmCalls).toBeGreaterThanOrEqual(1);
      expect(readFileSync(resultPath, "utf8"), "conflicting retired result.json preserved byte-for-byte").toBe(resultBefore);
      expect(readFileSync(intentPath, "utf8"), ".intent.json preserved byte-for-byte").toBe(intentBefore);
      expect(existsSync(join(slotDir, "trace.jsonl"))).toBe(false);
    });
  }
});
