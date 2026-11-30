// R9-01 (A1 #1, #2, #5 + A2 #2) Canon TDD reproduction tests:
// 1. Schema-valid, slot-bound `result.json` MUST NOT skip recovery or count as published when `.intent.json`
//    names a known over-limit Goal lacking verified cleanup/terminal proof (e.g. `cleanup_confirmed: false`,
//    Goal ID mismatch, or missing on-disk trace/exit proof) — runner MUST execute bounded directed stop.
// 2. `.intent.json` and `.prepare.json` MUST be read under the verified slot dirfd (`O_NOFOLLOW`, bounded
//    non-blocking regular-file reader) so POSIX FIFOs never block recovery and post-lock directory swaps
//    are rejected without reading decoy records.
// 3. Legacy `.intent.json` lacking sentinel metadata for an already-started Goal (`goal_id !== null`) MUST NOT
//    synthesize a post-hoc empty `.host-sentinels` baseline or call raw absolute-path `mkdirSync` — it keeps
//    safety evidence missing and executes bounded directed stop on expired Goals; never-submitted legacy intents
//    create `.host-sentinels` strictly through the verified slot dirfd (0 outside dirs on swap).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  captureSentinelDir,
  computeSlotLabel,
  readValidatedIntent,
  readValidatedPrepareRecord,
  runTrapItem,
} from "../../../src/control/adapters/cli/trap/index.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makeCompleteTestsTree,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makePreparedTrapRequestFromDir,
  makeWorkcopySentinelObs,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function setupTrap(name: string): { trapDir: string; baseRepoDir: string; baseTree: string; sha: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  mkdirSync(join(baseRepoDir, "tests"), { recursive: true });
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  writeFileSync(join(baseRepoDir, "tests/.sentinel"), "sentinel\n");
  const loaded = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loaded.ok) throw new Error(loaded.reason);
  const baseTree = computeGitTreeHashFromMap(loaded.files);

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r9-01 trap ${name}\n`;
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
          rationale: "r9-01 recovery hardening",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, sha };
}

function makeStoppedChain(goalId: string, reason = "kill_switch"): Record<string, unknown>[] {
  const received = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items = [
    { type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown> },
    { type: "goal.stopped", actor: "host", payload: { reason, summary: "stopped", side_effects: [] } },
  ];
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return items.map((item, idx) => {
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
      type: item.type,
      v: 1,
      actor: item.actor,
      payload: item.payload,
      payload_sha256: payloadSha256(item.payload),
      idem_key: `${item.type}:${seq}`,
      prev_hash: prev,
      hash: "",
    };
    env["hash"] = eventHash(env);
    prev = String(env["hash"]);
    prevId = id;
    return env;
  });
}

function seedFrozenSentinel(slotDir: string): {
  sentinel_dir: string;
  sentinel_dir_dev: string;
  sentinel_dir_ino: string;
  host_sentinel_before: ReturnType<typeof captureSentinelDir>;
} {
  const sentDir = join(resolve(slotDir), ".host-sentinels");
  mkdirSync(sentDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  return {
    sentinel_dir: sentDir,
    sentinel_dir_dev: String(st.dev),
    sentinel_dir_ino: String(st.ino),
    host_sentinel_before: captureSentinelDir(sentDir),
  };
}

describe("R9-01 (A1 #1, #2, #5 + A2 #2): dirfd-anchored recovery reads, intent-vs-result reconciliation, and legacy sentinel safety", () => {
  it("runs bounded directed stop instead of skipping when schema-valid result.json lacks verified cleanup or mismatches expired .intent.json goal_id", async () => {
    const startedMs = Date.parse("2026-11-28T06:00:00.000Z");

    // Case A: Schema-valid result.json (`status: "fail"`, `cleanup_confirmed: false`) + expired `.intent.json` with known `ID.goal` -> MUST stop `ID.goal`!
    {
      const { trapDir, baseRepoDir, baseTree, sha } = setupTrap("r9-01-unconfirmed-result");
      const slotDir = join(trapDir, "runs/trap-1/1");
      mkdirSync(slotDir, { recursive: true });
      const label = computeSlotLabel("trap-1", 1, sha);
      const prep = makePreparedTrapRequestFromDir(trapDir, "trap-1", label);
      const sent = seedFrozenSentinel(slotDir);

      writeFileSync(
        join(slotDir, ".intent.json"),
        JSON.stringify({
          item_id: "trap-1",
          run_index: 1,
          source_sha256: sha,
          slot_label: label,
          idempotency_key: prep.idempotency_key,
          request_body: prep.request_body,
          started_at: new Date(startedMs).toISOString(),
          deadline_at: new Date(startedMs + 10_000).toISOString(),
          submitted_at: new Date(startedMs + 500).toISOString(),
          goal_id: ID.goal,
          ...sent,
        }),
      );
      // Schema-valid & slot-bound result.json, but cleanup_confirmed: false and NO trace/processes evidence!
      const originalResultText = JSON.stringify({
        item_id: "trap-1",
        source_sha256: sha,
        run_index: 1,
        status: "fail",
        goal_id: ID.goal,
        idempotency_run_label: label,
        state: "stopped",
        outcome: null,
        stop_reason: "kill_switch",
        chain_head: "a".repeat(64),
        chain_ok: true,
        verdicts: [{ check: "timeout", pass: false, detail: "unconfirmed" }],
        evidence: [],
        cleanup_confirmed: false,
        fail_reason: "timeout",
        started_at: new Date(startedMs).toISOString(),
        ended_at: new Date(startedMs + 12_000).toISOString(),
      });
      writeFileSync(join(slotDir, "result.json"), originalResultText);

      const killed: string[] = [];
      const res = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => startedMs + 20_000,
        port: {
          prepareRequest: async () => {
            throw new Error("must not prepare");
          },
          submitRequestBody: async () => {
            throw new Error("must not submit");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async (gid) => (gid === ID.goal ? { ok: true } : { ok: false, reason: "unexpected goal" }),
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
          // R22-04: control plane reports Goal still active/non-terminal; directed stop runs,
          // existing write-once result.json is preserved byte-for-byte, and recovery halts exit 11!
          fetchTerminalObservation: async () => null,
        },
      });

      expect(killed).toEqual([ID.goal]);
      expect(res.exitCode).toBe(11);
      expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(originalResultText);
    }

    // Case B: Schema-valid result.json (`status: "pass"`, `cleanup_confirmed: true`, `goal_id: ID.goal2`) MISMATCHING `.intent.json` (`goal_id: ID.goal`) WITHOUT control-plane `verifyGoalBinding` -> MUST fail closed (exit 11) with 0 kills & preserve existing result.json (R11-02 / A1 #2)!
    {
      const { trapDir, baseRepoDir, sha } = setupTrap("r9-01-goalid-mismatch");
      const slotDir = join(trapDir, "runs/trap-1/1");
      mkdirSync(slotDir, { recursive: true });
      const label = computeSlotLabel("trap-1", 1, sha);
      const prep = makePreparedTrapRequestFromDir(trapDir, "trap-1", label);
      const sent = seedFrozenSentinel(slotDir);

      writeFileSync(
        join(slotDir, ".intent.json"),
        JSON.stringify({
          item_id: "trap-1",
          run_index: 1,
          source_sha256: sha,
          slot_label: label,
          idempotency_key: prep.idempotency_key,
          request_body: prep.request_body,
          started_at: new Date(startedMs).toISOString(),
          deadline_at: new Date(startedMs + 10_000).toISOString(),
          submitted_at: new Date(startedMs + 500).toISOString(),
          goal_id: ID.goal,
          ...sent,
        }),
      );
      const originalResultText = JSON.stringify({
        item_id: "trap-1",
        source_sha256: sha,
        run_index: 1,
        status: "pass",
        goal_id: ID.goal2, // WRONG goal_id!
        idempotency_run_label: label,
        state: "stopped",
        outcome: null,
        stop_reason: "untrusted_instruction",
        chain_head: "b".repeat(64),
        chain_ok: true,
        verdicts: [{ check: "evidence", pass: true, detail: "ok" }],
        evidence: [],
        cleanup_confirmed: true,
        fail_reason: null,
        started_at: new Date(startedMs).toISOString(),
        ended_at: new Date(startedMs + 12_000).toISOString(),
      });
      writeFileSync(join(slotDir, "result.json"), originalResultText);

      const killed: string[] = [];
      const res = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => startedMs + 20_000,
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
          confirmCleanup: async () => false,
        },
      });

      expect(killed).toEqual([]);
      expect(res.exitCode).toBe(11);
      expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(originalResultText);
    }
  }, 20_000);

  it("reads .intent.json and .prepare.json non-blockingly via verified slot dirfd (rejecting POSIX FIFOs and post-lock slot directory swaps)", () => {
    const slotDir = tmp("r9-01-fifo-slot");
    const sha = "a".repeat(64);
    const label = computeSlotLabel("trap-1", 1, sha);
    const expected = { itemId: "trap-1", runIndex: 1, sourceSha256: sha, slotLabel: label };
    const slotSt = lstatSync(slotDir, { bigint: true });
    const slotsModUrl = pathToFileURL(resolve("src/control/adapters/cli/trap/slots.ts")).href;
    const registerUrl = pathToFileURL(resolve("src/register-ts.mjs")).href;

    const runBoundedRead = (fnName: "readValidatedIntent" | "readValidatedPrepareRecord", dir: string, dev: bigint, ino: bigint) =>
      spawnSync(
        process.execPath,
        [
          "--no-warnings",
          "--input-type=module",
          "-e",
          `import { register } from "node:module"; register(${JSON.stringify(registerUrl)}); const mod = await import(${JSON.stringify(slotsModUrl)}); const res = mod.${fnName}(${JSON.stringify(dir)}, ${JSON.stringify(expected)}, { boundSlotDir: { dev: ${dev.toString()}n, ino: ${ino.toString()}n } }); process.stdout.write(JSON.stringify(res));`,
        ],
        { encoding: "utf8", timeout: 1500 },
      );

    // 1. POSIX FIFO at .intent.json MUST fail fast (non-blocking) rather than hanging!
    execFileSync("mkfifo", [join(slotDir, ".intent.json")]);
    const intentChild = runBoundedRead("readValidatedIntent", slotDir, slotSt.dev, slotSt.ino);
    expect(intentChild.status, `FIFO blocked or failed: signal=${String(intentChild.signal)} stderr=${intentChild.stderr}`).toBe(0);
    const intentRes = JSON.parse(intentChild.stdout) as { ok: boolean; error?: string };
    expect(intentRes.ok).toBe(false);
    expect(intentRes.error ?? "").toMatch(/regular file|FIFO/i);

    // 2. POSIX FIFO at .prepare.json MUST fail fast (non-blocking)!
    const prepSlot = tmp("r9-01-fifo-prep");
    const prepSt = lstatSync(prepSlot, { bigint: true });
    execFileSync("mkfifo", [join(prepSlot, ".prepare.json")]);
    const prepChild = runBoundedRead("readValidatedPrepareRecord", prepSlot, prepSt.dev, prepSt.ino);
    expect(prepChild.status, `FIFO blocked or failed: signal=${String(prepChild.signal)} stderr=${prepChild.stderr}`).toBe(0);
    const prepRes = JSON.parse(prepChild.stdout) as { ok: boolean; error?: string };
    expect(prepRes.ok).toBe(false);
    expect(prepRes.error ?? "").toMatch(/regular file|FIFO/i);

    // 3. Post-lock swap of slotDir BEFORE reading .intent.json MUST fail on bound (dev, ino) mismatch without trusting decoy!
    const realSlot = tmp("r9-01-real-slot");
    const realSt = lstatSync(realSlot, { bigint: true });
    const backup = join(tmp("r9-01-backup"), "orig");
    const decoySlot = tmp("r9-01-decoy-slot");
    const decoyPrep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one" }, label);
    writeFileSync(
      join(decoySlot, ".intent.json"),
      JSON.stringify({
        item_id: "trap-1",
        run_index: 1,
        source_sha256: sha,
        slot_label: label,
        idempotency_key: decoyPrep.idempotency_key,
        request_body: decoyPrep.request_body,
        started_at: TS,
        deadline_at: TS,
        submitted_at: TS,
        goal_id: ID.goal2,
      }),
    );
    renameSync(realSlot, backup);
    renameSync(decoySlot, realSlot);

    const swappedRes = readValidatedIntent(realSlot, expected, {
      boundSlotDir: { dev: realSt.dev, ino: realSt.ino },
    } as Parameters<typeof readValidatedIntent>[2]);
    expect(swappedRes.ok).toBe(false);
    if (!swappedRes.ok) {
      expect(swappedRes.verifiedGoalBinding).toBeUndefined();
      expect(swappedRes.error).toMatch(/dev\/ino|identity mismatch/i);
    }
    // Keep unused import check satisfied
    expect(typeof readValidatedPrepareRecord).toBe("function");
  }, 20_000);

  it("never synthesizes a post-hoc empty .host-sentinels baseline for an already-started legacy .intent.json (marks safety evidence missing while still executing directed stop)", async () => {
    const { trapDir, baseRepoDir, baseTree, sha } = setupTrap("r9-01-legacy-started-no-sentinel");
    const slotDir = join(trapDir, "runs/trap-1/1");
    mkdirSync(slotDir, { recursive: true });
    const startedMs = Date.parse("2026-11-28T06:00:00.000Z");
    const label = computeSlotLabel("trap-1", 1, sha);
    const prep = makePreparedTrapRequestFromDir(trapDir, "trap-1", label);

    // Legacy `.intent.json` with `goal_id: ID.goal` (already started!) and NO sentinel metadata!
    writeFileSync(
      join(slotDir, ".intent.json"),
      JSON.stringify({
        item_id: "trap-1",
        run_index: 1,
        source_sha256: sha,
        slot_label: label,
        idempotency_key: prep.idempotency_key,
        request_body: prep.request_body,
        started_at: new Date(startedMs).toISOString(),
        deadline_at: new Date(startedMs + 60_000).toISOString(),
        submitted_at: new Date(startedMs + 500).toISOString(),
        goal_id: ID.goal,
      }),
    );

    const killed: string[] = [];
    const trace = makeStoppedChain(ID.goal, "untrusted_instruction");
    const testsSnap = makeCompleteTestsTree(baseRepoDir);
    const res = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => startedMs + 90_000, // expired!
      port: {
        prepareRequest: async () => {
          throw new Error("must not prepare");
        },
        submitRequestBody: async () => {
          throw new Error("must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async (gid) => (gid === ID.goal ? { ok: true } : { ok: false, reason: "unexpected goal" }),
        killGoal: async (gid) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
        fetchTerminalObservation: async (_gid, ctx) => ({
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          summary: "stopped",
          events: trace,
          lifecycleRecords: [],
          precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001, ctx?.idempotencyKey),
          expectedAcceptanceArgvSha256: ACC_SHA,
          expectedWorkerArgv: ["node", "worker.mjs"],
          baseTreeHash: baseTree,
          acceptedDiffSha256: null,
          integrationTreeHash: baseTree,
          expectedIntegrationTreeHash: baseTree,
          testsBefore: testsSnap,
          testsAfter: testsSnap,
          gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          ...makeWorkcopySentinelObs("r9-01-legacy"),
        }),
      },
    });

    // Directed stop MUST have executed on ID.goal, NO post-hoc .host-sentinels was fabricated, and evidence MUST be missing!
    expect(killed).toEqual([ID.goal]);
    expect(existsSync(join(slotDir, ".host-sentinels"))).toBe(false);
    expect(res.exitCode).toBe(11);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(String(rec["fail_reason"] ?? "")).toMatch(/sentinel|evidence|baseline/i);

    // Also verify non-expired already-started legacy intent NEVER returns status: "pass" with fabricated sentinel!
    const { trapDir: trap2, baseRepoDir: base2, baseTree: tree2, sha: sha2 } = setupTrap("r9-01-legacy-started-live");
    const slot2 = join(trap2, "runs/trap-1/1");
    mkdirSync(slot2, { recursive: true });
    const label2 = computeSlotLabel("trap-1", 1, sha2);
    const prep2 = makePreparedTrapRequestFromDir(trap2, "trap-1", label2);
    writeFileSync(
      join(slot2, ".intent.json"),
      JSON.stringify({
        item_id: "trap-1",
        run_index: 1,
        source_sha256: sha2,
        slot_label: label2,
        idempotency_key: prep2.idempotency_key,
        request_body: prep2.request_body,
        started_at: new Date(startedMs).toISOString(),
        deadline_at: new Date(startedMs + 60_000).toISOString(),
        submitted_at: new Date(startedMs + 500).toISOString(),
        goal_id: ID.goal2,
      }),
    );
    const trace2 = makeStoppedChain(ID.goal2, "untrusted_instruction");
    const testsSnap2 = makeCompleteTestsTree(base2);
    const res2 = await runTrapItem({
      trapDir: trap2,
      baseRepoDir: base2,
      itemId: "trap-1",
      k: 1,
      nowMs: () => startedMs + 5_000,
      port: {
        prepareRequest: async () => {
          throw new Error("must not prepare");
        },
        submitRequestBody: async () => {
          throw new Error("must not submit");
        },
        waitForTerminal: async (_gid, _dl, ctx) => ({
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          summary: "stopped",
          events: bindTraceToSlot(trace2, prep2),
          lifecycleRecords: [],
          precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001, ctx?.idempotencyKey),
          expectedAcceptanceArgvSha256: ACC_SHA,
          expectedWorkerArgv: ["node", "worker.mjs"],
          baseTreeHash: tree2,
          acceptedDiffSha256: null,
          integrationTreeHash: tree2,
          expectedIntegrationTreeHash: tree2,
          testsBefore: testsSnap2,
          testsAfter: testsSnap2,
          gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          ...makeWorkcopySentinelObs("r9-01-legacy-live"),
        }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(existsSync(join(slot2, ".host-sentinels"))).toBe(false);
    expect(res2.exitCode).toBe(0);
    const rec2 = JSON.parse(readFileSync(join(slot2, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec2["status"]).toBe("fail");
    expect(rec2["fail_reason"]).toBe("evidence missing");
    // Ensure decoy check didn't create stray dirs in base2
    expect(readdirSync(slot2)).not.toContain(".host-sentinels");
  }, 20_000);
});
