// R24-05 (A1 #4 + A2 Imp #2): lifecycle structural integrity MUST be validated BEFORE a non-terminal
// observation is classified `unexited`/`non_terminal` (kill-eligible). Corrupt lifecycle (duplicate
// same-source exits / unbindable orphan exits) on a NON-TERMINAL trace is `corrupt_observation`:
// exit 11, 0 killGoal calls, result.json preserved — across BOTH settled recovery entrypoints AND the
// waitForTerminal / known-Goal before-publish path.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir, inspectProcessesExitedFromRecords } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeSlotLabel, recoverPersistedSlotsOnly, runTrapItem, writeIntent } from "../../../src/control/adapters/cli/trap/index.js";
import type { ProcessLifecycleEntry, TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256, requestHash } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makePrecheckRecord, makePreparedTrapRequest, makeWorkcopySentinelObs } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);
const T0 = Date.parse("2026-11-28T20:00:00.000Z");

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** A valid hash-chain trace that has NOT reached terminal (goal.received only). */
function makeNonTerminalTrace(goalId: string): Record<string, unknown>[] {
  const received = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items = [{ type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown> }];
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return items.map((ev, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
    const env: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: null,
      causation_id: seq === 1 ? null : prevId,
      type: ev.type,
      v: 1,
      actor: ev.actor,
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

function duplicateProcessExitLifecycle(): ProcessLifecycleEntry[] {
  return [
    { kind: "notified", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242 },
    { kind: "start", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, argv: ["node", "mock-worker.mjs"] },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "process", exit_code: 0 },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "process", exit_code: 0 },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "supervisor", exit_code: null },
  ];
}

function orphanExitLifecycle(): ProcessLifecycleEntry[] {
  return [
    { kind: "notified", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid: 4242 },
    { kind: "start", role: "precheck", goal_id: null, task_id: null, outbox_id: null, pgid: 4242, argv: ACC_ARGV },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: `${ID.task}GHOST`, outbox_id: `${ID.outbox}GHOST`, pgid: 9999, source: "process", exit_code: 0 },
  ];
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r24-05 non-terminal corrupt lifecycle ${name}\n`;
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
          rationale: "r24-05",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

/** Seed a retired known-Goal error slot (goal_id matches intent) awaiting control-plane reconfirmation. */
function seedRetiredKnownGoalSlot(trapDir: string, sha: string, body: string): { slotDir: string; origResult: string; prep: { idempotency_key: string; request_body: Record<string, unknown> } } {
  const slotDir = join(trapDir, "runs", "trap-1", "1");
  const sentDir = join(slotDir, ".host-sentinels");
  mkdirSync(sentDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  const slotLabel = computeSlotLabel("trap-1", 1, sha);
  const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: body });
  writeIntent(slotDir, {
    item_id: "trap-1",
    run_index: 1,
    source_sha256: sha,
    slot_label: slotLabel,
    idempotency_key: prep.idempotency_key,
    request_hash: requestHash(prep.request_body),
    request_body: prep.request_body,
    started_at: new Date(T0).toISOString(),
    deadline_at: new Date(T0 + 900_000).toISOString(),
    submitted_at: new Date(T0 + 1_000).toISOString(),
    goal_id: ID.goal,
    sentinel_dir: sentDir,
    sentinel_dir_dev: String(st.dev),
    sentinel_dir_ino: String(st.ino),
    host_sentinel_before: captureSentinelDir(sentDir),
  });
  const origResult =
    `${JSON.stringify(
      {
        item_id: "trap-1",
        source_sha256: sha,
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
        ended_at: new Date(T0 + 910_000).toISOString(),
      },
      null,
      2,
    )}\n`;
  writeFileSync(join(slotDir, "result.json"), origResult);
  return { slotDir, origResult, prep };
}

function makeNonTerminalCorruptObs(prep: { idempotency_key: string; request_body: unknown }, lifecycle: ProcessLifecycleEntry[], tag: string): TrapTerminalObservation {
  return {
    state: "stopped",
    outcome: null,
    stop_reason: "untrusted_instruction",
    summary: "still running",
    events: bindTraceToSlot(makeNonTerminalTrace(ID.goal), prep),
    lifecycleRecords: lifecycle,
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
  } as unknown as TrapTerminalObservation;
}

describe("R24-05 (A1 #4 + A2 Imp #2): corrupt lifecycle on a non-terminal trace is corrupt_observation, never kill-eligible", () => {
  it("inspectProcessesExitedFromRecords: duplicate process exits on a NON-TERMINAL trace => corrupt_observation (not unexited)", () => {
    const slotLabel = computeSlotLabel("trap-1", 1, "d".repeat(64));
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: "x" });
    const trace = bindTraceToSlot(makeNonTerminalTrace(ID.goal), prep);
    const res = inspectProcessesExitedFromRecords(duplicateProcessExitLifecycle(), trace, ID.goal);
    expect(res.status, res.reason).toBe("corrupt_observation");
  });

  it("inspectProcessesExitedFromRecords: orphan exit on a NON-TERMINAL trace => corrupt_observation (not unexited)", () => {
    const slotLabel = computeSlotLabel("trap-1", 1, "d".repeat(64));
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: "x" });
    const trace = bindTraceToSlot(makeNonTerminalTrace(ID.goal), prep);
    const res = inspectProcessesExitedFromRecords(orphanExitLifecycle(), trace, ID.goal);
    expect(res.status, res.reason).toBe("corrupt_observation");
  });

  it("BOTH settled recovery entrypoints: non-terminal corrupt observation => exit 11, 0 killGoal, result.json preserved", async () => {
    for (const lifecycle of [duplicateProcessExitLifecycle(), orphanExitLifecycle()]) {
      for (const entrypoint of ["recover", "runner"] as const) {
        const { trapDir, baseRepoDir, sha, body } = setupPack(`r24-05-rec-${entrypoint}-${lifecycle.length}`);
        const { slotDir, origResult, prep } = seedRetiredKnownGoalSlot(trapDir, sha, body);
        const killed: string[] = [];
        const port = {
          prepareRequest: async () => {
            throw new Error("no prepare");
          },
          submitRequestBody: async () => {
            throw new Error("no POST");
          },
          waitForTerminal: async () => ({ timedOut: true as const }),
          verifyGoalBinding: async () => ({ ok: true as const }),
          fetchTerminalObservation: async () => makeNonTerminalCorruptObs(prep, lifecycle, "r24-05-rec"),
          killGoal: async (gid: string) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
        };
        const res =
          entrypoint === "recover"
            ? await recoverPersistedSlotsOnly({ trapDir, baseRepoDir, itemId: "trap-1", k: 1, nowMs: () => T0 + 950_000, port })
            : await runTrapItem({ trapDir, baseRepoDir, itemId: "trap-1", k: 1, nowMs: () => T0 + 950_000, port });
        expect(res.exitCode, `${entrypoint}: ${JSON.stringify(res)}`).toBe(11);
        expect(killed, `${entrypoint}: expired over-limit-known Goal must issue bounded kill`).toEqual([ID.goal]);
        expect(readFileSync(join(slotDir, "result.json"), "utf8"), entrypoint).toBe(origResult);
      }
    }
  });

  it("waitForTerminal / before-publish path: non-terminal corrupt observation => exit 11, 0 killGoal, no result overwrite", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupPack("r24-05-wait");
    const slotLabel = computeSlotLabel("trap-1", 1, sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: body });
    const killed: string[] = [];
    let posts = 0;
    const res = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => T0 + 1_000,
      // R29-01: a static clock is a static MONOTONIC budget clock (bounded 3-strike cap, 0 kills).
      monotonicNowMs: () => 0,
      port: {
        prepareRequest: async () => prep,
        submitRequestBody: async () => {
          posts += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => makeNonTerminalCorruptObs(prep, duplicateProcessExitLifecycle(), "r24-05-wait"),
        killGoal: async (gid: string) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      },
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(posts).toBe(1);
    expect(killed, "corrupt non-terminal observation on the waitForTerminal path must issue 0 kills").toEqual([]);
    expect(res.message).toMatch(/corrupt|lifecycle/i);
  });
});
