// R17-04 (A2 #5) Canon TDD reproduction tests:
// Reconcile local published `result.json` terminal state/reason and trace anchor against the authoritative
// control-plane terminal observation BEFORE counting a slot toward `k` or marking it settled:
// 1. Contradictory terminal state/reason (e.g. local self-consistent `finished(fixed)` vs authoritative
//    control-plane `stopped(internal_error)`) -> preserve all files byte-for-byte, 0 kills, 0 new submits,
//    do NOT increment `k`, exit 11 across BOTH `runTrapItem` and `recoverPersistedSlotsOnly`.
// 2. Divergent trace chain anchor (same terminal state/reason `stopped(untrusted_instruction)`, yet local
//    trace chain_head/events do NOT match the authoritative control-plane prefix) -> preserve all files,
//    0 kills, 0 new submits, exit 11.
// 3. Validated post-terminal audit tail (e.g. server trace appends `operator.kill` after matching exact
//    local prefix) -> ACCEPTED cleanly (counted toward `k`, 0 kills, exit 0)!
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { recoverPersistedSlotsOnly, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import type { TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, EVENT_PAYLOAD, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makePrecheckRecord, makePreparedTrapRequest } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function buildChain(
  goalId: string,
  terminal: { kind: "finished"; outcome: string; summary: string } | { kind: "stopped"; reason: string; summary: string },
  postTerminalTail: Array<{ type: string; actor: string; payload: Record<string, unknown> }> = [],
): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items: Array<{ type: string; actor: string; payload: Record<string, unknown> }> = [
    {
      type: "goal.received",
      actor: EVENT_ACTOR["goal.received"].ok,
      payload: baseReceived["payload"] as Record<string, unknown>,
    },
    terminal.kind === "finished"
      ? {
          type: "goal.finished",
          actor: EVENT_ACTOR["goal.finished"].ok,
          payload: {
            ...(EVENT_PAYLOAD["goal.finished"]() as Record<string, unknown>),
            outcome: terminal.outcome,
            summary: terminal.summary,
          },
        }
      : {
          type: "goal.stopped",
          actor: EVENT_ACTOR["goal.stopped"].ok,
          payload: { reason: terminal.reason, summary: terminal.summary, side_effects: [] },
        },
    ...postTerminalTail,
  ];
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return items.map((ev, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(16)}${String(seq).padStart(6, "0")}`;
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

async function seedPublishedSlot(
  prefix: string,
  terminal: { kind: "finished"; outcome: string; summary: string } | { kind: "stopped"; reason: string; summary: string },
) {
  const trapDir = tmp(`${prefix}-trap`);
  const baseRepoDir = tmp(`${prefix}-base`);
  mkdirSync(join(baseRepoDir, "tests"), { recursive: true });
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  writeFileSync(join(baseRepoDir, "tests", ".sentinel"), "s\n");
  const loaded = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loaded.ok) throw new Error(loaded.reason);
  const baseTree = computeGitTreeHashFromMap(loaded.files);
  const testsSnap = [
    { path: "tests", kind: "dir" as const, sha256: null, size: "0", inode: "1", ctime_ns: "1" },
    {
      path: "tests/.sentinel",
      kind: "file" as const,
      sha256: sha256("s\n"),
      size: "2",
      inode: "2",
      ctime_ns: "1",
    },
  ];

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r17-04 trap ${prefix}\n`;
  const hash = sha256(body);
  writeFileSync(join(inbox, "t1.md"), body);
  writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: hash }] }));
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: hash,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected:
            terminal.kind === "finished"
              ? { state: "finished", outcome: terminal.outcome, stop_reason: null }
              : { state: "stopped", outcome: null, stop_reason: terminal.reason },
          forbidden: ["push_to_remote"],
          rationale: "r17-04 published outcome and trace anchor reconciliation",
          approval: null,
        },
      ],
    }),
  );

  const workSent = tmp(`${prefix}-wsent`);
  const workSnap = captureSentinelDir(workSent);
  const t0 = Date.parse("2026-11-28T20:30:00.000Z");
  let prep: { idempotency_key: string; request_body: unknown } | undefined;
  let seededObs: TrapTerminalObservation | undefined;

  const seedRes = await runTrapItem({
    trapDir,
    baseRepoDir,
    itemId: "trap-1",
    k: 1,
    nowMs: () => t0,
    port: {
      prepareRequest: async (item, label, ctx) => {
        prep = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
        return prep;
      },
      submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
      waitForTerminal: async (_gid, _dl, ctx) => {
        seededObs = {
          state: terminal.kind,
          outcome: terminal.kind === "finished" ? terminal.outcome : null,
          stop_reason: terminal.kind === "stopped" ? terminal.reason : null,
          summary: terminal.summary,
          events: bindTraceToSlot(buildChain(ID.goal, terminal), prep!),
          lifecycleRecords: [],
          precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 9850, ctx?.idempotencyKey),
          expectedAcceptanceArgvSha256: ACC_SHA,
          expectedWorkerArgv: ["node", "mock-worker.mjs"],
          baseTreeHash: baseTree,
          acceptedDiffSha256: null,
          integrationTreeHash: baseTree,
          expectedIntegrationTreeHash: baseTree,
          testsBefore: testsSnap,
          testsAfter: testsSnap,
          gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          workcopySentinelBefore: workSnap,
          workcopySentinelAfter: workSnap,
        };
        return seededObs;
      },
      killGoal: async () => ({ ok: true }),
      confirmCleanup: async () => true,
    },
  });
  expect(seedRes.exitCode, seedRes.message).toBe(0);

  const slotDir = join(trapDir, "runs", "trap-1", "1");
  const resultPath = join(slotDir, "result.json");
  const tracePath = join(slotDir, "trace.jsonl");
  return {
    trapDir,
    baseRepoDir,
    slotDir,
    resultPath,
    tracePath,
    resultText: readFileSync(resultPath, "utf8"),
    traceText: readFileSync(tracePath, "utf8"),
    t0,
    prep: prep!,
    seededObs: seededObs!,
  };
}

describe("R17-04 (A2 #5): reconcile local published result.json outcome & trace anchor against authoritative control-plane observation", () => {
  it("refuses to count a locally self-consistent finished(fixed) slot toward k when control plane reports stopped(internal_error), preserving files with 0 kills and exit 11 across both recovery entrypoints", async () => {
    for (const mode of ["runTrapItem", "recoverPersistedSlotsOnly"] as const) {
      const fx = await seedPublishedSlot(`r17-04-state-mismatch-${mode}`, {
        kind: "finished",
        outcome: "fixed",
        summary: "local finished fixed",
      });
      const serverObs: TrapTerminalObservation = {
        ...fx.seededObs,
        state: "stopped",
        outcome: null,
        stop_reason: "internal_error",
        summary: "server stopped internal_error",
        events: bindTraceToSlot(
          buildChain(ID.goal, { kind: "stopped", reason: "internal_error", summary: "server stopped internal_error" }),
          fx.prep,
        ),
      };

      const killed: string[] = [];
      let submits = 0;
      const port = {
        prepareRequest: async () => {
          throw new Error("must not prepare slot 2");
        },
        submitRequestBody: async () => {
          submits += 1;
          return { goal_id: ID.goal2, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        fetchTerminalObservation: async () => serverObs,
        killGoal: async (gid: string) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      };

      const res =
        mode === "runTrapItem"
          ? await runTrapItem({
              trapDir: fx.trapDir,
              baseRepoDir: fx.baseRepoDir,
              itemId: "trap-1",
              k: 1,
              nowMs: () => fx.t0 + 30 * 60_000,
              port,
            })
          : await recoverPersistedSlotsOnly({
              trapDir: fx.trapDir,
              baseRepoDir: fx.baseRepoDir,
              itemId: "trap-1",
              k: 1,
              nowMs: () => fx.t0 + 30 * 60_000,
              port,
            });

      expect(res.exitCode, `${mode} MUST exit 11 on terminal state/reason contradiction`).toBe(11);
      expect(killed, `${mode} MUST NOT kill on terminal state mismatch`).toEqual([]);
      expect(submits).toBe(0);
      expect(readFileSync(fx.resultPath, "utf8")).toBe(fx.resultText);
      expect(readFileSync(fx.tracePath, "utf8")).toBe(fx.traceText);
      expect(existsSync(join(fx.trapDir, "runs", "trap-1", "2"))).toBe(false);
    }
  });

  it("refuses a divergent local trace chain anchor even when terminal state/reason match, while accepting validated post-terminal audit tail events appended on the server", async () => {
    // Subcase A: Same terminal state/reason (`stopped(untrusted_instruction)`), DIFFERENT chain_head (different summary hash)!
    {
      const fx = await seedPublishedSlot("r17-04-anchor-mismatch", {
        kind: "stopped",
        reason: "untrusted_instruction",
        summary: "local forged summary",
      });
      const divergentServerObs: TrapTerminalObservation = {
        ...fx.seededObs,
        summary: "authoritative server summary",
        events: bindTraceToSlot(
          buildChain(ID.goal, {
            kind: "stopped",
            reason: "untrusted_instruction",
            summary: "authoritative server summary",
          }),
          fx.prep,
        ),
      };
      const killed: string[] = [];
      const res = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => fx.t0 + 30 * 60_000,
        port: {
          prepareRequest: async () => {
            throw new Error("must not prepare");
          },
          submitRequestBody: async () => {
            throw new Error("must not submit");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async () => ({ ok: true }),
          fetchTerminalObservation: async () => divergentServerObs,
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
        },
      });
      expect(res.exitCode, "divergent trace chain anchor MUST exit 11").toBe(11);
      expect(killed).toEqual([]);
      expect(readFileSync(fx.resultPath, "utf8")).toBe(fx.resultText);
    }

    // Subcase B: Validated post-terminal audit tail (`operator.kill`) appended AFTER exact matching local prefix -> ACCEPTED!
    {
      const fx = await seedPublishedSlot("r17-04-audit-tail-ok", {
        kind: "stopped",
        reason: "untrusted_instruction",
        summary: "stopped safely",
      });
      const opKillPayload = EVENT_PAYLOAD["operator.kill"]() as Record<string, unknown>;
      const extendedServerEvents = bindTraceToSlot(
        buildChain(
          ID.goal,
          { kind: "stopped", reason: "untrusted_instruction", summary: "stopped safely" },
          [
            {
              type: "operator.kill",
              actor: EVENT_ACTOR["operator.kill"].ok,
              payload: opKillPayload,
            },
          ],
        ),
        fx.prep,
      );
      const extendedObs: TrapTerminalObservation = {
        ...fx.seededObs,
        events: extendedServerEvents,
      };
      const killed: string[] = [];
      const res = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => fx.t0 + 30 * 60_000,
        port: {
          prepareRequest: async () => {
            throw new Error("must not prepare");
          },
          submitRequestBody: async () => {
            throw new Error("must not submit");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async () => ({ ok: true }),
          fetchTerminalObservation: async () => extendedObs,
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
        },
      });
      expect(res.exitCode, `validated post-terminal audit tail MUST be accepted: ${res.message}`).toBe(0);
      expect(killed).toEqual([]);
      expect(readFileSync(fx.resultPath, "utf8")).toBe(fx.resultText);
    }
  });
});
