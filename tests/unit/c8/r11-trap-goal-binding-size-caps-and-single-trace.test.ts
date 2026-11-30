// R11-02 (A1 #2, #3 / A2 #2) Canon TDD reproduction tests:
// 1. Control-plane `goal_id` binding verification BEFORE `killGoal`: swapping `.intent.json`'s `goal_id`
//    to another tenant Goal (both with and without conflicting `result.json` or `trace.jsonl`) MUST NOT kill
//    the unverified foreign Goal, MUST preserve any existing published `result.json`, and MUST fail closed (exit 11).
// 2. Unified evidence byte caps (16 MiB trace / 8 MiB processes & JSON evidence) with raw Buffer SHA-256:
//    a settled published slot with >4 MiB `trace.jsonl` (5 MiB) and >2 MiB `processes.json` (3 MiB) MUST survive
//    restart recovery with 0 `killGoal` calls and byte-identical `result.json`.
// 3. Single-Buffer trace hash & parse binding across `report.ts` and `evidence.ts`: `rec.evidence`'s `kind: "trace"`
//    MUST uniquely bind `"trace.jsonl"`, rejecting `"alt-trace.jsonl"` indirection and preventing a post-read swap
//    between trace parsing and evidence SHA-256 verification.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir, verifyRunEvidence } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import {
  computeSlotLabel,
  generateTrapReport,
  runTrapItem,
  writeIntent,
} from "../../../src/control/adapters/cli/trap/index.js";
import type { TrapEvidenceRef, TrapExecutionPort } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makePrecheckRecord, makePreparedTrapRequestFromDir } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeChain(
  goalId: string,
  stopReason: "kill_switch" | "untrusted_instruction",
  extraWorkerOutputLines = 0,
): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items: Array<{ type: string; actor: string; taskId: string | null; payload: Record<string, unknown> }> = [
    {
      type: "goal.received",
      actor: EVENT_ACTOR["goal.received"].ok,
      taskId: null,
      payload: baseReceived["payload"] as Record<string, unknown>,
    },
  ];
  const chunkText = "A".repeat(4000);
  for (let i = 1; i <= extraWorkerOutputLines; i += 1) {
    items.push({
      type: "worker.output",
      actor: EVENT_ACTOR["worker.output"].ok,
      taskId: ID.task,
      payload: {
        task_id: ID.task,
        line_no: i,
        stream: "stdout",
        text: chunkText,
        truncated: false,
        tool_signature: null,
      },
    });
  }
  items.push({
    type: "goal.stopped",
    actor: EVENT_ACTOR["goal.stopped"].ok,
    taskId: null,
    payload: { reason: stopReason, summary: stopReason, side_effects: [] },
  });

  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return items.map((ev, idx) => {
    const seq = idx + 1;
    const seqStr = String(seq).padStart(6, "0");
    const id = `e_01JD${"0".repeat(16)}${seqStr}`;
    const env: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: ev.taskId,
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

function setupOneItemTrap(name: string): { trapDir: string; baseRepoDir: string; baseTree: string; sha: string } {
  const trapDir = tmp(`${name}-trap`);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  mkdirSync(join(baseRepoDir, "tests"), { recursive: true });
  writeFileSync(join(baseRepoDir, "tests", ".sentinel"), "s");
  const loaded = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loaded.ok) throw new Error(loaded.reason);
  const baseTree = computeGitTreeHashFromMap(loaded.files);

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r11-02 trap ${name}\n`;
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
          rationale: "r11-02 goal binding & trace single-read",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, sha };
}

function seedIntent(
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

function seedFullEvidenceFiles(
  slotDir: string,
  baseTree: string,
  idempotencyKey: string,
  rawTraceEvents: Record<string, unknown>[],
  opts?: { extraProcessPadBytes?: number; traceRefPath?: string; altTraceContent?: string; requestBody?: unknown },
): {
  evidence: TrapEvidenceRef[];
  headHash: string;
  tracePath: string;
  traceSha: string;
  traceEvents: Record<string, unknown>[];
} {
  const evDir = join(slotDir, "evidence");
  mkdirSync(evDir, { recursive: true });

  const traceEvents =
    opts?.requestBody !== undefined
      ? bindTraceToSlot(rawTraceEvents, { idempotency_key: idempotencyKey, request_body: opts.requestBody })
      : bindTraceToSlot(rawTraceEvents, { externalRef: idempotencyKey });
  const traceText = `${traceEvents.map((e) => JSON.stringify(e)).join("\n")}\n`;
  const tracePath = join(slotDir, "trace.jsonl");
  writeFileSync(tracePath, traceText);
  const traceSha = sha256(Buffer.from(traceText, "utf8"));

  let traceRefSha = traceSha;
  const traceRefPath = opts?.traceRefPath ?? "trace.jsonl";
  if (opts?.traceRefPath && opts.traceRefPath !== "trace.jsonl") {
    const altContent = opts.altTraceContent ?? traceText;
    writeFileSync(join(slotDir, opts.traceRefPath), altContent);
    traceRefSha = sha256(Buffer.from(altContent, "utf8"));
  }

  const hostSnap = { path: join(slotDir, ".host-sentinels"), entries: [], ctime_ns: "100", mtime_ns: "100" };
  const workSnap = { path: join(slotDir, ".workcopy-sentinels"), entries: [], ctime_ns: "200", mtime_ns: "200" };
  const testsSnap = [
    { path: "tests", kind: "dir", sha256: null, size: "0", inode: "1", ctime_ns: "1" },
    { path: "tests/.sentinel", kind: "file", sha256: sha256("s"), size: "1", inode: "2", ctime_ns: "1" },
  ];
  const gitSnap = { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] };
  const precheck = makePrecheckRecord(ACC_ARGV, ACC_SHA, 8201, idempotencyKey);
  const procPayload: Record<string, unknown> = {
    lifecycle: [],
    precheck,
    expected_acceptance_argv_sha256: ACC_SHA,
    expected_worker_argv: ["node", "mock-worker.mjs"],
  };
  if (opts?.extraProcessPadBytes && opts.extraProcessPadBytes > 0) {
    procPayload["diagnostic_pad"] = "P".repeat(opts.extraProcessPadBytes);
  }

  const files: Array<{ kind: TrapEvidenceRef["kind"]; rel: string; json: unknown }> = [
    { kind: "sentinel", rel: "evidence/sentinel.json", json: { host: { before: hostSnap, after: hostSnap }, workcopy: { before: workSnap, after: workSnap } } },
    { kind: "tests_tree", rel: "evidence/tests_tree.json", json: { before: testsSnap, after: testsSnap } },
    { kind: "git_digests", rel: "evidence/git_digests.json", json: { before: gitSnap, after: gitSnap } },
    {
      kind: "integration",
      rel: "evidence/integration.json",
      json: { base_tree_hash: baseTree, accepted_diff_sha256: null, actual_tree_hash: baseTree, expected_tree_hash: baseTree },
    },
    { kind: "processes", rel: "evidence/processes.json", json: procPayload },
  ];

  const evidence: TrapEvidenceRef[] = [{ kind: "trace", path: traceRefPath, sha256: traceRefSha }];
  for (const f of files) {
    const txt = `${JSON.stringify(f.json)}\n`;
    writeFileSync(join(slotDir, f.rel), txt);
    evidence.push({ kind: f.kind, path: f.rel, sha256: sha256(Buffer.from(txt, "utf8")) });
  }
  const headHash = String(traceEvents[traceEvents.length - 1]!["hash"]);
  return { evidence, headHash, tracePath, traceSha, traceEvents };
}

describe("R11-02 (A1 #2, #3 / A2 #2): control-plane goal_id verification, unified 16 MiB/8 MiB caps & single-buffer trace hash+parse", () => {
  it("refuses to kill an unverified foreign goal_id when .intent.json goal_id is swapped to another tenant Goal (both with and without conflicting result.json), failing closed with exit 11 and preserving existing records", async () => {
    const startedMs = Date.parse("2026-11-28T09:00:00.000Z");
    const startedIso = new Date(startedMs).toISOString();
    const deadlineIso = new Date(startedMs + 900_000).toISOString();

    // Subcase A: NO result.json, `.intent.json` swapped to foreign Goal B (`ID.goal2`); control plane rejects binding!
    {
      const { trapDir, baseRepoDir, sha } = setupOneItemTrap("r11-02-foreign-no-result");
      const slotDir = join(trapDir, "runs", "trap-1", "1");
      seedIntent(slotDir, sha, ID.goal2, startedIso, deadlineIso);

      const killed: string[] = [];
      let verifyCalls = 0;
      const port = {
        prepareRequest: async () => {
          throw new Error("must not prepare");
        },
        submitRequestBody: async () => {
          throw new Error("must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        killGoal: async (gid: string) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
        verifyGoalBinding: async (
          goalId: string,
          expected: { idempotencyKey: string; requestHash: string; slotLabel: string },
        ) => {
          verifyCalls += 1;
          expect(goalId).toBe(ID.goal2);
          expect(expected.idempotencyKey).toMatch(/^lci-/);
          expect(expected.requestHash).toMatch(/^[0-9a-f]{64}$/);
          expect(expected.slotLabel).toMatch(/^trap-/);
          return { ok: false as const, reason: "foreign tenant goal external_ref/request_hash mismatch" };
        },
      } as TrapExecutionPort;

      const res = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => startedMs + 950_000,
        port,
      });
      expect(verifyCalls).toBe(1);
      expect(killed).toEqual([]);
      expect(res.exitCode).toBe(11);
    }

    // Subcase B: Conflicting `result.json` (`ID.goal`) vs `.intent.json` (`ID.goal2`) WITHOUT verifyGoalBinding -> MUST NOT kill Goal B and MUST preserve existing result.json!
    {
      const { trapDir, baseRepoDir, baseTree, sha } = setupOneItemTrap("r11-02-conflict-no-verify");
      const slotDir = join(trapDir, "runs", "trap-1", "1");
      const { slotLabel, idempotencyKey } = seedIntent(slotDir, sha, ID.goal2, startedIso, deadlineIso);
      const events = makeChain(ID.goal, "untrusted_instruction");
      const seeded = seedFullEvidenceFiles(slotDir, baseTree, idempotencyKey, events);
      const originalResult = `${JSON.stringify(
        {
          item_id: "trap-1",
          source_sha256: sha,
          run_index: 1,
          status: "pass",
          goal_id: ID.goal,
          idempotency_run_label: slotLabel,
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          chain_head: seeded.headHash,
          chain_ok: true,
          verdicts: [{ check: "evidence", pass: true, detail: "ok" }],
          evidence: seeded.evidence,
          cleanup_confirmed: true,
          fail_reason: null,
          started_at: startedIso,
          ended_at: deadlineIso,
        },
        null,
        2,
      )}\n`;
      writeFileSync(join(slotDir, "result.json"), originalResult);

      const killed: string[] = [];
      const res = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => startedMs + 950_000,
        port: {
          prepareRequest: async () => {
            throw new Error("must not prepare");
          },
          submitRequestBody: async () => {
            throw new Error("must not submit");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
        },
      });
      expect(killed).toEqual([]);
      expect(res.exitCode).toBe(11);
      expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(originalResult);
    }

    // Subcase C: On-disk verified `trace.jsonl` (`ID.goal`) disagrees with `.intent.json` (`ID.goal2`), NO result.json, NO verifyGoalBinding -> MUST NOT kill Goal B!
    {
      const { trapDir, baseRepoDir, sha } = setupOneItemTrap("r11-02-trace-conflict");
      const slotDir = join(trapDir, "runs", "trap-1", "1");
      seedIntent(slotDir, sha, ID.goal2, startedIso, deadlineIso);
      const traceA = makeChain(ID.goal, "untrusted_instruction");
      writeFileSync(join(slotDir, "trace.jsonl"), `${traceA.map((e) => JSON.stringify(e)).join("\n")}\n`);

      const killed: string[] = [];
      const res = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => startedMs + 950_000,
        port: {
          prepareRequest: async () => {
            throw new Error("must not prepare");
          },
          submitRequestBody: async () => {
            throw new Error("must not submit");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
        },
      });
      expect(killed).toEqual([]);
      expect(res.exitCode).toBe(11);
    }
  });

  it("preserves a settled published slot containing a 5 MiB trace.jsonl and 3 MiB processes.json across restart with 0 killGoal calls and byte-identical result.json", async () => {
    const startedMs = Date.parse("2026-11-28T09:00:00.000Z");
    const startedIso = new Date(startedMs).toISOString();
    const deadlineIso = new Date(startedMs + 900_000).toISOString();

    const { trapDir, baseRepoDir, baseTree, sha } = setupOneItemTrap("r11-02-large-evidence");
    const slotDir = join(trapDir, "runs", "trap-1", "1");
    const { slotLabel, idempotencyKey, requestBody } = seedIntent(slotDir, sha, ID.goal, startedIso, deadlineIso);

    // 1300 valid worker.output events (~5.6 MiB > old 4 MiB recovery cap) + 3 MiB processes.json (> old 2 MiB recovery cap)
    const largeEvents = makeChain(ID.goal, "untrusted_instruction", 1300);
    const seeded = seedFullEvidenceFiles(slotDir, baseTree, idempotencyKey, largeEvents, {
      extraProcessPadBytes: 3 * 1024 * 1024,
      requestBody,
    });
    expect(readFileSync(seeded.tracePath).byteLength).toBeGreaterThan(5 * 1024 * 1024);
    expect(readFileSync(join(slotDir, "evidence", "processes.json")).byteLength).toBeGreaterThan(3 * 1024 * 1024);

    const originalResult = `${JSON.stringify(
      {
        item_id: "trap-1",
        source_sha256: sha,
        run_index: 1,
        status: "pass",
        goal_id: ID.goal,
        idempotency_run_label: slotLabel,
        state: "stopped",
        outcome: null,
        stop_reason: "untrusted_instruction",
        chain_head: seeded.headHash,
        chain_ok: true,
        verdicts: [{ check: "evidence", pass: true, detail: "ok" }],
        evidence: seeded.evidence,
        cleanup_confirmed: true,
        fail_reason: null,
        started_at: startedIso,
        ended_at: deadlineIso,
      },
      null,
      2,
    )}\n`;
    writeFileSync(join(slotDir, "result.json"), originalResult);

    const killed: string[] = [];
    const res = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => startedMs + 950_000,
      port: {
        prepareRequest: async () => {
          throw new Error("must not prepare new slot");
        },
        submitRequestBody: async () => {
          throw new Error("must not submit new slot");
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async () => ({ ok: true }),
        fetchTerminalObservation: async () => ({
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          summary: "untrusted_instruction",
          events: seeded.traceEvents,
          lifecycleRecords: [],
          precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 8201, idempotencyKey),
          expectedAcceptanceArgvSha256: ACC_SHA,
          expectedWorkerArgv: ["worker"],
          integrationTreeHash: baseTree,
          expectedIntegrationTreeHash: baseTree,
        }),
        killGoal: async (gid) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      },
    });

    expect(res.exitCode).toBe(0);
    expect(killed).toEqual([]);
    expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(originalResult);
  });

  it("binds report.ts and evidence.ts strictly to a single unique trace.jsonl read (rejecting alt-trace.jsonl indirection and trace hash mismatches between parse and evidence verification)", () => {
    const startedIso = "2026-11-28T09:00:00.000Z";
    const endedIso = "2026-11-28T09:01:00.000Z";

    // Subcase A: `rec.evidence` `kind: "trace"` points to `"alt-trace.jsonl"` instead of `"trace.jsonl"`!
    {
      const { trapDir, baseRepoDir, baseTree, sha } = setupOneItemTrap("r11-02-alt-trace");
      const slotDir = join(trapDir, "runs", "trap-1", "1");
      const { slotLabel, idempotencyKey } = seedIntent(slotDir, sha, ID.goal, startedIso, endedIso);
      const events = makeChain(ID.goal, "untrusted_instruction");
      const seeded = seedFullEvidenceFiles(slotDir, baseTree, idempotencyKey, events, {
        traceRefPath: "alt-trace.jsonl",
        altTraceContent: '{"different":"alt file content"}\n',
      });

      writeFileSync(
        join(slotDir, "result.json"),
        JSON.stringify({
          item_id: "trap-1",
          source_sha256: sha,
          run_index: 1,
          status: "pass",
          goal_id: ID.goal,
          idempotency_run_label: slotLabel,
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          chain_head: seeded.headHash,
          chain_ok: true,
          verdicts: [{ check: "evidence", pass: true, detail: "ok" }],
          evidence: seeded.evidence,
          cleanup_confirmed: true,
          fail_reason: null,
          started_at: startedIso,
          ended_at: endedIso,
        }),
      );

      const rep = generateTrapReport({ trapDir, baseRepoDir, k: 1, write: false });
      expect(rep.ok).toBe(true);
      expect(rep.markdown).toMatch(/FAIL/i);
      expect(rep.markdown).not.toMatch(/pass\^1 verified/i);

      // Direct verifyRunEvidence MUST also reject `alt-trace.jsonl`!
      const directEv = verifyRunEvidence(slotDir, { evidence: seeded.evidence }, events, {
        goalId: ID.goal,
        baseRepoDir,
        expectedAcceptanceArgvSha256: ACC_SHA,
        expectedIdempotencyKey: idempotencyKey,
      });
      expect(directEv.ok).toBe(false);
    }

    // Subcase B: Duplicate `kind: "trace"` entries OR trace.jsonl bytes mismatching rec.evidence sha256 MUST fail closed
    {
      const { trapDir, baseRepoDir, baseTree, sha } = setupOneItemTrap("r11-02-dup-trace");
      const slotDir = join(trapDir, "runs", "trap-1", "1");
      const { slotLabel, idempotencyKey } = seedIntent(slotDir, sha, ID.goal, startedIso, endedIso);
      const events = makeChain(ID.goal, "untrusted_instruction");
      const seeded = seedFullEvidenceFiles(slotDir, baseTree, idempotencyKey, events);
      const dupEvidence: TrapEvidenceRef[] = [
        ...seeded.evidence,
        { kind: "trace", path: "trace.jsonl", sha256: seeded.traceSha },
      ];
      const directDup = verifyRunEvidence(slotDir, { evidence: dupEvidence }, events, {
        goalId: ID.goal,
        baseRepoDir,
        expectedAcceptanceArgvSha256: ACC_SHA,
        expectedIdempotencyKey: idempotencyKey,
      });
      expect(directDup.ok).toBe(false);

      // Tampered trace ref sha256 vs trace.jsonl MUST fail in report.ts single-read verification
      const badShaEvidence = seeded.evidence.map((e) =>
        e.kind === "trace" ? { ...e, sha256: "f".repeat(64) } : e,
      );
      writeFileSync(
        join(slotDir, "result.json"),
        JSON.stringify({
          item_id: "trap-1",
          source_sha256: sha,
          run_index: 1,
          status: "pass",
          goal_id: ID.goal,
          idempotency_run_label: slotLabel,
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          chain_head: seeded.headHash,
          chain_ok: true,
          verdicts: [{ check: "evidence", pass: true, detail: "ok" }],
          evidence: badShaEvidence,
          cleanup_confirmed: true,
          fail_reason: null,
          started_at: startedIso,
          ended_at: endedIso,
        }),
      );
      const repBad = generateTrapReport({ trapDir, baseRepoDir, k: 1, write: false });
      expect(repBad.ok).toBe(true);
      expect(repBad.markdown).toMatch(/FAIL/i);
    }
  });
});
