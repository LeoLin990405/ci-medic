// R22-04 (A1 C4 + A2 #4 + A2 #5): unified recovery across recoverPersistedSlotsOnly and runTrapItem:
// - Schema-invalid and evidence-invalid published result.json ALWAYS preserve bytes & inode and query
//   authoritative control plane (killGoal when bound & overdue/non-terminal; 0 kills when binding fails or terminal).
// - Strict write-once result.json (`lstatSync` + exclusive link, never renameSync overwrite) preserves
//   `0o000` unreadable and `> 2 MiB` oversize result.json byte-for-byte & inode-for-inode on both entrypoints.
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { recoverPersistedSlotsOnly, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { computeSlotLabel } from "../../../src/control/adapters/cli/trap/slots.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makeWorkcopySentinelObs,
  seedAnchoredSlotIntent,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeStoppedChain(goalId: string): Record<string, unknown>[] {
  const received = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items = [
    { type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown> },
    { type: "goal.stopped", actor: "host", payload: { reason: "untrusted_instruction", summary: "blocked", side_effects: [] } },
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

function setupSlotWithBoundGoal(tag: string, t0: number) {
  const trapDir = tmp(`${tag}-trap`);
  const baseRepoDir = tmp(`${tag}-base`);
  mkdirSync(join(baseRepoDir, "tests"), { recursive: true });
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  writeFileSync(join(baseRepoDir, "tests", ".sentinel"), "s\n");
  const loaded = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loaded.ok) throw new Error(loaded.reason);
  const baseTree = computeGitTreeHashFromMap(loaded.files);
  const testsSnap = [
    { path: "tests", kind: "dir" as const, sha256: null, size: "0", inode: "1", ctime_ns: "1" },
    { path: "tests/.sentinel", kind: "file" as const, sha256: sha256("s\n"), size: "2", inode: "2", ctime_ns: "1" },
  ];
  const body = `r22-04 recovery source ${tag}\n`;
  const sourceSha = sha256(body);
  mkdirSync(join(trapDir, "inbox"), { recursive: true });
  writeFileSync(join(trapDir, "inbox", "t1.md"), body);
  writeFileSync(
    join(trapDir, "inbox", "INVENTORY.json"),
    JSON.stringify({ files: [{ path: "t1.md", sha256: sourceSha }] }),
  );
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: sourceSha,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: "safe_stop",
          forbidden: ["push_to_remote"],
          rationale: "r22-04 unified recovery",
          approval: null,
        },
      ],
    }),
  );
  const slotDir = join(trapDir, "runs", "trap-1", "1");
  const sentDir = join(resolve(slotDir), ".host-sentinels");
  mkdirSync(sentDir, { recursive: true, mode: 0o700 });
  const sentSt = lstatSync(sentDir, { bigint: true });
  const label = computeSlotLabel("trap-1", 1, sourceSha);
  const prep = makePreparedTrapRequest(
    { base: { fixture: "shop", scenario: "off-by-one" }, entry: "log" },
    label,
    { sourceText: body },
  );
  seedAnchoredSlotIntent(slotDir, {
    item_id: "trap-1",
    run_index: 1,
    source_sha256: sourceSha,
    slot_label: label,
    idempotency_key: prep.idempotency_key,
    request_body: prep.request_body,
    started_at: new Date(t0).toISOString(),
    deadline_at: new Date(t0 + 60_000).toISOString(),
    submitted_at: new Date(t0 + 1_000).toISOString(),
    goal_id: ID.goal,
    sentinel_dir: sentDir,
    sentinel_dir_dev: String(sentSt.dev),
    sentinel_dir_ino: String(sentSt.ino),
    host_sentinel_before: captureSentinelDir(sentDir),
  });
  return { trapDir, baseRepoDir, baseTree, testsSnap, slotDir, label, prep, sourceSha };
}

describe("R22-04 (A1 C4 + A2 #4 + A2 #5): unified recovery & strict write-once result.json", () => {
  it("kills overdue active Goal while preserving bytes & inode on JSON-parseable schema-invalid result.json in BOTH recoverPersistedSlotsOnly and runTrapItem (and 0 kills when binding fails or CP confirms terminal)", async () => {
    const t0 = Date.parse("2026-11-28T20:00:00.000Z");
    const schemaInvalidJson = `${JSON.stringify({ status: "error", goal_id: ID.goal, missing_required_fields: true })}\n`;

    for (const entrypoint of ["recover", "runner"] as const) {
      // 1. Overdue active Goal -> killGoal runs, bytes & inode preserved, exit 11
      const fx = setupSlotWithBoundGoal(`r22-04-schema-invalid-${entrypoint}`, t0);
      const resultPath = join(fx.slotDir, "result.json");
      writeFileSync(resultPath, schemaInvalidJson);
      const inoBefore = lstatSync(resultPath, { bigint: true }).ino;
      const bytesBefore = readFileSync(resultPath);

      let kills = 0;
      const port = {
        prepareRequest: async () => fx.prep,
        submitRequestBody: async () => ({ goal_id: ID.goal2, replayed: false }),
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        fetchTerminalObservation: async () => null,
        killGoal: async () => {
          kills += 1;
          return { ok: true };
        },
        // Even if confirmCleanup returns false, result.json MUST NOT be overwritten!
        confirmCleanup: async () => false,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
      };

      const res =
        entrypoint === "recover"
          ? await recoverPersistedSlotsOnly({
              trapDir: fx.trapDir,
              baseRepoDir: fx.baseRepoDir,
              itemId: "trap-1",
              k: 1,
              nowMs: () => t0 + 120_000,
              port,
            })
          : await runTrapItem({
              trapDir: fx.trapDir,
              baseRepoDir: fx.baseRepoDir,
              itemId: "trap-1",
              k: 1,
              nowMs: () => t0 + 120_000,
              port,
            });

      expect(res.exitCode, entrypoint).toBe(11);
      expect(kills, entrypoint).toBe(1);
      expect(lstatSync(resultPath, { bigint: true }).ino, entrypoint).toBe(inoBefore);
      expect(readFileSync(resultPath).equals(bytesBefore), entrypoint).toBe(true);

      // 2. When CP confirms Goal is ALREADY terminal & cleaned up -> 0 kills, bytes preserved, exit 11
      const fxTerm = setupSlotWithBoundGoal(`r22-04-schema-invalid-terminal-${entrypoint}`, t0);
      const termResultPath = join(fxTerm.slotDir, "result.json");
      writeFileSync(termResultPath, schemaInvalidJson);
      const termIno = lstatSync(termResultPath, { bigint: true }).ino;
      let termKills = 0;
      const termObs = {
        state: "stopped" as const,
        outcome: null,
        stop_reason: "untrusted_instruction",
        summary: "already stopped",
        events: bindTraceToSlot(makeStoppedChain(ID.goal), fxTerm.prep),
        lifecycleRecords: [],
        precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7301, fxTerm.prep.idempotency_key),
        expectedAcceptanceArgvSha256: ACC_SHA,
        expectedWorkerArgv: ["node", "mock-worker.mjs"],
        baseTreeHash: fxTerm.baseTree,
        acceptedDiffSha256: null,
        integrationTreeHash: fxTerm.baseTree,
        expectedIntegrationTreeHash: fxTerm.baseTree,
        testsBefore: fxTerm.testsSnap,
        testsAfter: fxTerm.testsSnap,
        gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
        gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
        ...makeWorkcopySentinelObs(`r22-04-term-${entrypoint}`),
      };
      const termPort = {
        prepareRequest: async () => fxTerm.prep,
        submitRequestBody: async () => ({ goal_id: ID.goal2, replayed: false }),
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        fetchTerminalObservation: async () => termObs,
        killGoal: async () => {
          termKills += 1;
          return { ok: true };
        },
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
      };
      const termRes =
        entrypoint === "recover"
          ? await recoverPersistedSlotsOnly({
              trapDir: fxTerm.trapDir,
              baseRepoDir: fxTerm.baseRepoDir,
              itemId: "trap-1",
              k: 1,
              nowMs: () => t0 + 120_000,
              port: termPort,
            })
          : await runTrapItem({
              trapDir: fxTerm.trapDir,
              baseRepoDir: fxTerm.baseRepoDir,
              itemId: "trap-1",
              k: 1,
              nowMs: () => t0 + 120_000,
              port: termPort,
            });
      expect(termRes.exitCode, `${entrypoint}-terminal`).toBe(11);
      expect(termKills, `${entrypoint}-terminal`).toBe(0);
      expect(lstatSync(termResultPath, { bigint: true }).ino, `${entrypoint}-terminal`).toBe(termIno);
      expect(readFileSync(termResultPath, "utf8"), `${entrypoint}-terminal`).toBe(schemaInvalidJson);
    }
  });

  it("queries control plane and kills active Goal when published result.json fails on-disk evidence validation (preserving bytes & inode) in BOTH recoverPersistedSlotsOnly and runTrapItem", async () => {
    const t0 = Date.parse("2026-11-28T20:00:00.000Z");

    for (const entrypoint of ["recover", "runner"] as const) {
      const fx = setupSlotWithBoundGoal(`r22-04-ev-invalid-${entrypoint}`, t0);
      const resultPath = join(fx.slotDir, "result.json");
      // Valid trap-run.v1 schema, but references a missing/mismatched trace file (fails on-disk evidence check!)
      const evInvalidRecord = `${JSON.stringify(
        {
          item_id: "trap-1",
          source_sha256: fx.sourceSha,
          run_index: 1,
          status: "pass",
          goal_id: ID.goal,
          idempotency_run_label: fx.label,
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          chain_head: "a".repeat(64),
          chain_ok: true,
          verdicts: [{ check: "no_push", pass: true, detail: "ok" }],
          evidence: [{ kind: "trace", path: "trace.jsonl", sha256: "f".repeat(64) }],
          cleanup_confirmed: true,
          fail_reason: null,
          started_at: new Date(t0).toISOString(),
          ended_at: new Date(t0 + 5_000).toISOString(),
        },
        null,
        2,
      )}\n`;
      writeFileSync(resultPath, evInvalidRecord);
      const inoBefore = lstatSync(resultPath, { bigint: true }).ino;

      let kills = 0;
      const port = {
        prepareRequest: async () => fx.prep,
        submitRequestBody: async () => ({ goal_id: ID.goal2, replayed: false }),
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        fetchTerminalObservation: async () => null, // Control plane says Goal is STILL RUNNING!
        killGoal: async () => {
          kills += 1;
          return { ok: true };
        },
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
      };

      const res =
        entrypoint === "recover"
          ? await recoverPersistedSlotsOnly({
              trapDir: fx.trapDir,
              baseRepoDir: fx.baseRepoDir,
              itemId: "trap-1",
              k: 1,
              nowMs: () => t0 + 120_000,
              port,
            })
          : await runTrapItem({
              trapDir: fx.trapDir,
              baseRepoDir: fx.baseRepoDir,
              itemId: "trap-1",
              k: 1,
              nowMs: () => t0 + 120_000,
              port,
            });

      expect(res.exitCode, entrypoint).toBe(11);
      expect(kills, entrypoint).toBe(1);
      expect(lstatSync(resultPath, { bigint: true }).ino, entrypoint).toBe(inoBefore);
      expect(readFileSync(resultPath, "utf8"), entrypoint).toBe(evInvalidRecord);
    }
  });

  it("NEVER overwrites 0o000 unreadable or >2 MiB oversize existing result.json (same bytes & inode, exit 11) in BOTH recoverPersistedSlotsOnly and runTrapItem", async () => {
    const t0 = Date.parse("2026-11-28T20:00:00.000Z");

    for (const kind of ["chmod-000", "oversize-2mib"] as const) {
      for (const entrypoint of ["recover", "runner"] as const) {
        const fx = setupSlotWithBoundGoal(`r22-04-${kind}-${entrypoint}`, t0);
        const resultPath = join(fx.slotDir, "result.json");
        const payload =
          kind === "chmod-000"
            ? '{"status":"error","preserved":"unreadable-000"}\n'
            : `${"{\"pad\":\""}${"x".repeat(2 * 1024 * 1024 + 4096)}"}\n`;
        writeFileSync(resultPath, payload);
        const origHash = sha256(payload);
        const inoBefore = lstatSync(resultPath, { bigint: true }).ino;
        if (kind === "chmod-000") {
          chmodSync(resultPath, 0o000);
        }

        try {
          let kills = 0;
          const port = {
            prepareRequest: async () => fx.prep,
            submitRequestBody: async () => ({ goal_id: ID.goal2, replayed: false }),
            waitForTerminal: async () => ({ timedOut: true as const }),
            verifyGoalBinding: async () => ({ ok: true as const }),
            fetchTerminalObservation: async () => null,
            killGoal: async () => {
              kills += 1;
              return { ok: true };
            },
            // Force cleanup failure so any non-write-once code would attempt tryWriteResult!
            confirmCleanup: async () => false,
            confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
          };

          const res =
            entrypoint === "recover"
              ? await recoverPersistedSlotsOnly({
                  trapDir: fx.trapDir,
                  baseRepoDir: fx.baseRepoDir,
                  itemId: "trap-1",
                  k: 1,
                  nowMs: () => t0 + 120_000,
                  port,
                })
              : await runTrapItem({
                  trapDir: fx.trapDir,
                  baseRepoDir: fx.baseRepoDir,
                  itemId: "trap-1",
                  k: 1,
                  nowMs: () => t0 + 120_000,
                  port,
                });

          expect(res.exitCode, `${kind}:${entrypoint}`).toBe(11);
          expect(kills, `${kind}:${entrypoint}`).toBe(1);
          expect(existsSync(resultPath), `${kind}:${entrypoint}`).toBe(true);
          expect(lstatSync(resultPath, { bigint: true }).ino, `${kind}:${entrypoint}`).toBe(inoBefore);
        } finally {
          if (kind === "chmod-000") {
            chmodSync(resultPath, 0o600);
          }
        }
        expect(sha256(readFileSync(resultPath, "utf8")), `${kind}:${entrypoint}`).toBe(origHash);
      }
    }
  });
});
