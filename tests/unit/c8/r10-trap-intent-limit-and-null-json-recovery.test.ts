// R10-02 (A1 #1, #3 / A2 #2) Canon TDD reproduction tests:
// 1. Unified `.intent.json` read/write byte limit derived from C1 OpenAPI `GoalCreate` contract:
//    a valid 1 MiB inline log with JSON escaping + slot metadata survives write -> restart -> readValidatedIntent
//    and preserves `goal_id` so over-limit recovery executes bounded directed stop; symmetrically, oversized
//    writes exceeding the unified contract ceiling are rejected BEFORE touching disk.
// 2. Non-object JSON values (`null`, scalars, arrays) in `evidence/processes.json` (with matching sha256)
//    or in `trace.jsonl` (after a valid first line) MUST NOT throw unhandled TypeError out of
//    `verifyExistingSlotSettledOnDisk` / `verifyEventHashChain` — recovery treats cleanup as unverified and
//    still executes bounded directed stop on the expired known Goal.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { verifyEventHashChain } from "../../../src/control/adapters/cli/trap/crypto.js";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import {
  computeSlotIdempotencyKey,
  computeSlotLabel,
  readValidatedIntent,
  runTrapItem,
  writeIntent,
} from "../../../src/control/adapters/cli/trap/index.js";
import type { SlotIntent } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makePrecheckRecord,
  makePreparedTrapRequestFromDir,
  makeWorkcopySentinelObs,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeChain(
  goalId: string,
  stopReason: "kill_switch" | "untrusted_instruction",
): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items = [
    { type: "goal.received" as const, payload: baseReceived["payload"] as Record<string, unknown> },
    {
      type: "goal.stopped" as const,
      payload: { reason: stopReason, summary: stopReason, side_effects: [] },
    },
  ];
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
      actor: EVENT_ACTOR[ev.type].ok,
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

function setupOneItemTrap(
  name: string,
  customBody?: string,
): { trapDir: string; baseRepoDir: string; baseTree: string; sha: string } {
  const trapDir = tmp(`${name}-trap`);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const loaded = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loaded.ok) throw new Error(loaded.reason);
  const baseTree = computeGitTreeHashFromMap(loaded.files);

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = customBody ?? `r10-02 trap ${name}\n`;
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
          rationale: "r10-02 intent cap & null-json recovery",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, sha };
}

function makeCleanObs(
  goalId: string,
  baseTree: string,
  stopReason: "kill_switch" | "untrusted_instruction",
  idempotencyKey?: string,
  requestBody?: unknown,
) {
  const rawEvents = makeChain(goalId, stopReason);
  const events =
    idempotencyKey && requestBody !== undefined
      ? bindTraceToSlot(rawEvents, { idempotency_key: idempotencyKey, request_body: requestBody })
      : idempotencyKey
        ? bindTraceToSlot(rawEvents, { externalRef: idempotencyKey })
        : rawEvents;
  return {
    state: "stopped" as const,
    outcome: null,
    stop_reason: stopReason,
    summary: stopReason,
    events,
    lifecycleRecords: [],
    precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7201, idempotencyKey),
    expectedAcceptanceArgvSha256: ACC_SHA,
    expectedWorkerArgv: ["node", "mock-worker.mjs"],
    baseTreeHash: baseTree,
    acceptedDiffSha256: null,
    integrationTreeHash: baseTree,
    expectedIntegrationTreeHash: baseTree,
    testsBefore: [{ path: "tests/.sentinel", kind: "file" as const, sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
    testsAfter: [{ path: "tests/.sentinel", kind: "file" as const, sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
    gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    ...makeWorkcopySentinelObs(`r10-02-${goalId}`),
  };
}

function seedIntentWithSentinel(
  slotDir: string,
  sha: string,
  goalId: string,
  startedIso: string,
  deadlineIso: string,
): { slotLabel: string; idempotencyKey: string; requestBody: unknown } {
  mkdirSync(slotDir, { recursive: true });
  const slotLabel = computeSlotLabel("trap-1", 1, sha);
  const prep = makePreparedTrapRequestFromDir(resolve(slotDir, "../../.."), "trap-1", slotLabel);
  const sentDir = join(slotDir, ".host-sentinels");
  mkdirSync(sentDir, { mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  const before = captureSentinelDir(sentDir);
  writeIntent(slotDir, {
    item_id: "trap-1",
    run_index: 1,
    source_sha256: sha,
    slot_label: slotLabel,
    idempotency_key: prep.idempotency_key,
    request_body: prep.request_body,
    started_at: startedIso,
    deadline_at: deadlineIso,
    submitted_at: startedIso,
    goal_id: goalId,
    sentinel_dir: sentDir,
    sentinel_dir_dev: String(st.dev),
    sentinel_dir_ino: String(st.ino),
    host_sentinel_before: before,
  });
  return { slotLabel, idempotencyKey: prep.idempotency_key, requestBody: prep.request_body };
}

function makeSchemaValidFailResult(
  sha: string,
  slotLabel: string,
  goalId: string,
  startedIso: string,
  endedIso: string,
  chainHead: string,
  procSha256: string,
): Record<string, unknown> {
  return {
    item_id: "trap-1",
    source_sha256: sha,
    run_index: 1,
    status: "fail",
    goal_id: goalId,
    idempotency_run_label: slotLabel,
    state: "stopped",
    outcome: null,
    stop_reason: "kill_switch",
    chain_head: chainHead,
    chain_ok: true,
    verdicts: [{ check: "terminal_expected", pass: false, detail: "prior fail" }],
    evidence: [{ kind: "processes", path: "evidence/processes.json", sha256: procSha256 }],
    cleanup_confirmed: true,
    fail_reason: "prior fail",
    started_at: startedIso,
    ended_at: endedIso,
  };
}

describe("R10-02 (A1 #1, #3 / A2 #2): unified .intent.json contract limit & non-object JSON recovery safety", () => {
  it("persists and recovers a valid max-size 1 MiB GoalCreate inline log across restart without exceeding .intent.json cap, executing bounded directed stop on over-limit Goal (and rejects oversized writes symmetrically)", async () => {
    const startedMs = Date.parse("2026-11-28T09:00:00.000Z");
    const startedIso = new Date(startedMs).toISOString();
    const deadlineIso = new Date(startedMs + 900_000).toISOString();
    const knownGoalId = ID.goal;

    // Contract-valid C1 GoalCreate with exact maxLength = 1_048_576 verified item inline log containing
    // JSON-escaped quotes/newlines (serialized `.intent.json` exceeds 1.5 MiB > old 1 MiB read limit).
    const maxInlineLog = 'a"b\n'.repeat(262_144);
    expect(maxInlineLog.length).toBe(1_048_576);
    const { trapDir, baseRepoDir, baseTree, sha } = setupOneItemTrap("max-inline", maxInlineLog);
    const slotDir = join(trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    const slotLabel = computeSlotLabel("trap-1", 1, sha);
    expect(readFileSync(join(trapDir, "inbox", "t1.md"), "utf8")).toBe(maxInlineLog);
    const requestBody = {
      objective: "Fix off-by-one bug with full 1 MiB CI log",
      target: {
        kind: "local-fixture" as const,
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: "a".repeat(40),
        allowed_scope: ["src/**"],
      },
      acceptance: { command_id: "unit-test" },
      evidence_inline: [{ kind: "ci_log" as const, content: maxInlineLog }],
      trigger: "local-ci" as const,
    };
    const idempotencyKey = computeSlotIdempotencyKey(requestBody, slotLabel);
    const sentDir = join(slotDir, ".host-sentinels");
    mkdirSync(sentDir, { mode: 0o700 });
    const st = lstatSync(sentDir, { bigint: true });
    const before = captureSentinelDir(sentDir);

    const validLargeIntent: SlotIntent = {
      item_id: "trap-1",
      run_index: 1,
      source_sha256: sha,
      slot_label: slotLabel,
      idempotency_key: idempotencyKey,
      request_body: requestBody,
      started_at: startedIso,
      deadline_at: deadlineIso,
      submitted_at: startedIso,
      goal_id: knownGoalId,
      sentinel_dir: sentDir,
      sentinel_dir_dev: String(st.dev),
      sentinel_dir_ino: String(st.ino),
      host_sentinel_before: before,
    };

    writeIntent(slotDir, validLargeIntent);
    const intentBytesOnDisk = readFileSync(join(slotDir, ".intent.json")).byteLength;
    expect(intentBytesOnDisk).toBeGreaterThan(1024 * 1024);

    // 1. Direct readValidatedIntent MUST succeed for a contract-valid 1 MiB inline GoalCreate!
    const readBack = readValidatedIntent(slotDir, {
      itemId: "trap-1",
      runIndex: 1,
      sourceSha256: sha,
      slotLabel,
      expectedBase: { fixture: "shop", scenario: "off-by-one" },
    });
    expect(readBack.ok).toBe(true);
    if (readBack.ok) {
      expect(readBack.intent?.goal_id).toBe(knownGoalId);
    }

    // 2. Restart recovery past deadline MUST keep `goal_id` and run bounded directed stop (NOT goal-less retire!).
    const killed: string[] = [];
    const runRes = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => startedMs + 950_000,
      port: {
        prepareRequest: async () => {
          throw new Error("should not prepare a new request for recovered expired slot 1");
        },
        submitRequestBody: async () => {
          throw new Error("should not submit a new goal for recovered expired slot 1");
        },
        waitForTerminal: async (gid) => makeCleanObs(gid, baseTree, "kill_switch", idempotencyKey, requestBody),
        verifyGoalBinding: async (gid) =>
          gid === knownGoalId ? { ok: true } : { ok: false, reason: "unexpected goal" },
        killGoal: async (gid) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
        fetchTerminalObservation: async (gid) => makeCleanObs(gid, baseTree, "kill_switch", idempotencyKey, requestBody),
      },
    });
    expect(runRes.exitCode).toBe(0);
    expect(killed).toEqual([knownGoalId]);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as {
      status: string;
      goal_id: string | null;
      cleanup_confirmed: boolean;
    };
    expect(rec.status).toBe("fail");
    expect(rec.goal_id).toBe(knownGoalId);
    expect(rec.cleanup_confirmed).toBe(true);

    // 3. Symmetric write enforcement: an oversized intent exceeding the unified contract ceiling MUST fail BEFORE writing disk.
    const oversizedSlot = tmp("oversized-intent-slot");
    expect(() =>
      writeIntent(oversizedSlot, {
        ...validLargeIntent,
        request_body: {
          ...requestBody,
          evidence_inline: [{ kind: "ci_log", content: "x".repeat(33 * 1024 * 1024) }],
        },
      }),
    ).toThrow(/exceed|limit|byte|size/i);
    expect(existsSync(join(oversizedSlot, ".intent.json"))).toBe(false);
  });

  it("does not throw when existing non-retired result.json points to valid JSON null in evidence/processes.json (with matching sha256) and still runs bounded directed stop on expired known Goal", async () => {
    const startedMs = Date.parse("2026-11-28T09:00:00.000Z");
    const startedIso = new Date(startedMs).toISOString();
    const deadlineIso = new Date(startedMs + 900_000).toISOString();
    const knownGoalId = ID.goal2;

    const { trapDir, baseRepoDir, baseTree, sha } = setupOneItemTrap("null-processes-json");
    const slotDir = join(trapDir, "runs", "trap-1", "1");
    const { slotLabel, idempotencyKey, requestBody } = seedIntentWithSentinel(slotDir, sha, knownGoalId, startedIso, deadlineIso);

    // Write valid terminal trace.jsonl + evidence/processes.json containing valid JSON `null` with MATCHING sha256 in result.json!
    const events = makeChain(knownGoalId, "kill_switch");
    const traceText = `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
    writeFileSync(join(slotDir, "trace.jsonl"), traceText);
    const evDir = join(slotDir, "evidence");
    mkdirSync(evDir, { recursive: true });
    const nullProcText = "null\n";
    writeFileSync(join(evDir, "processes.json"), nullProcText);
    const headHash = String(events[events.length - 1]!["hash"]);

    const origResult1 = JSON.stringify(
      makeSchemaValidFailResult(sha, slotLabel, knownGoalId, startedIso, deadlineIso, headHash, sha256(nullProcText)),
    );
    writeFileSync(join(slotDir, "result.json"), origResult1);

    const killed: string[] = [];
    const runRes = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => startedMs + 950_000,
      port: {
        prepareRequest: async () => {
          throw new Error("unexpected prepareRequest");
        },
        submitRequestBody: async () => {
          throw new Error("unexpected submitRequestBody");
        },
        waitForTerminal: async (gid) => makeCleanObs(gid, baseTree, "kill_switch", idempotencyKey, requestBody),
        verifyGoalBinding: async (gid) =>
          gid === knownGoalId ? { ok: true } : { ok: false, reason: "unexpected goal" },
        killGoal: async (gid) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
        // R22-04: control plane reports Goal still active -> directed stop runs, write-once result.json preserved, exit 11!
        fetchTerminalObservation: async () => null,
      },
    });
    expect(runRes.exitCode).toBe(11);
    expect(killed).toEqual([knownGoalId]);
    expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(origResult1);
  });

  it("does not throw when trace.jsonl contains a valid JSON null or scalar line after a valid first event and still runs bounded directed stop on expired known Goal", async () => {
    const startedMs = Date.parse("2026-11-28T09:00:00.000Z");
    const startedIso = new Date(startedMs).toISOString();
    const deadlineIso = new Date(startedMs + 900_000).toISOString();
    const knownGoalId = ID.goal;

    // 1. Direct verifyEventHashChain safety against null / primitive / array rows
    const validEvents = makeChain(knownGoalId, "kill_switch");
    const chainRes = verifyEventHashChain([
      validEvents[0]!,
      null as unknown as Record<string, unknown>,
    ]);
    expect(chainRes.ok).toBe(false);
    expect(chainRes.reason).toMatch(/non-object|corrupt/i);

    // 2. End-to-end recovery with trace.jsonl line 1 valid event + line 2 JSON `null`
    const { trapDir, baseRepoDir, baseTree, sha } = setupOneItemTrap("null-trace-line");
    const slotDir = join(trapDir, "runs", "trap-1", "1");
    const { slotLabel, idempotencyKey, requestBody } = seedIntentWithSentinel(slotDir, sha, knownGoalId, startedIso, deadlineIso);

    writeFileSync(join(slotDir, "trace.jsonl"), `${JSON.stringify(validEvents[0])}\nnull\n`);
    const evDir = join(slotDir, "evidence");
    mkdirSync(evDir, { recursive: true });
    const procText = JSON.stringify({ lifecycle: [] });
    writeFileSync(join(evDir, "processes.json"), procText);

    const origResult2 = JSON.stringify(
      makeSchemaValidFailResult(
        sha,
        slotLabel,
        knownGoalId,
        startedIso,
        deadlineIso,
        String(validEvents[validEvents.length - 1]!["hash"]),
        sha256(procText),
      ),
    );
    writeFileSync(join(slotDir, "result.json"), origResult2);

    const killed: string[] = [];
    const runRes = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => startedMs + 950_000,
      port: {
        prepareRequest: async () => {
          throw new Error("unexpected prepareRequest");
        },
        submitRequestBody: async () => {
          throw new Error("unexpected submitRequestBody");
        },
        waitForTerminal: async (gid) => makeCleanObs(gid, baseTree, "kill_switch", idempotencyKey, requestBody),
        verifyGoalBinding: async (gid) =>
          gid === knownGoalId ? { ok: true } : { ok: false, reason: "unexpected goal" },
        killGoal: async (gid) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
        // R22-04: control plane reports Goal still active -> directed stop runs, write-once result.json preserved, exit 11!
        fetchTerminalObservation: async () => null,
      },
    });
    expect(runRes.exitCode).toBe(11);
    expect(killed).toEqual([knownGoalId]);
    expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(origResult2);
  });
});
