// R12-03 (A1 #4, #5 / A2 #4, Imp #1) Canon TDD reproduction tests:
// 1. Zero raw input reflection & universal stderr redaction (`C1-CON-09`, `C1-RED-01/03`):
//    reconcileTrapPack, generateTrapReport, runTrapCli (`trap run`), and `scripts/trap-check.mjs`
//    MUST report path/index + code only (never echoing raw `source_file` or `item.id`) and redact secrets.
// 2. Pre-write redaction & schema validation of ALL written slot files (`A1 #5`, `A2 #4`):
//    `writeObservationEvidence` MUST redact all free-text fields BEFORE writing `evidence/processes.json`,
//    `evidence/accepted.diff`, `evidence/sentinel.json`, `trace.jsonl`, etc. and hash the exact redacted bytes;
//    `tryWriteResult` MUST redact/clamp and validate every `result.json` against `trap-run.v1.schema.json`.
// 3. Request-to-trace slot binding (`A2 Imp #1` / `C1-CON-12`):
//    When `goal.received` is present, `verifyRunEvidence`, `runTrapItem`, and `generateTrapReport` MUST
//    verify `external_ref` matches the slot Idempotency-Key AND `request_hash` matches
//    `requestHash(intent.request_body)`. A cross-slot `external_ref` or `request_hash` conflict exits 11
//    before any slot evidence or `result.json` is published (`C8-TRAP-03/04/05`, `C1-CON-12`).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { captureSentinelDir, verifyRunEvidence } from "../../../src/control/adapters/cli/trap/evidence.js";
import {
  computeGitTreeHashFromMap,
  readDirectoryIntoVirtualTree,
} from "../../../src/control/adapters/cli/trap/git-tree.js";
import {
  checkTrapPack,
  computeSlotLabel,
  generateTrapReport,
  reconcileTrapPack,
  recoverPersistedSlotsOnly,
  runTrapItem,
} from "../../../src/control/adapters/cli/trap/index.js";
import { writeIntent } from "../../../src/control/adapters/cli/trap/slots.js";
import type { TrapExecutionPort, TrapRunRecord } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256, requestHash, validator } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makeCompleteTestsTree,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makeWorkcopySentinelObs,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);
const validateTrapRun = validator("testing/trap-run.v1.schema.json");

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeStoppedChain(
  goalId: string,
  stopReason: "untrusted_instruction" | "policy_denied" | "kill_switch",
  summary = "stopped safely",
): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items = [
    { type: "goal.received" as const, payload: baseReceived["payload"] as Record<string, unknown> },
    { type: "goal.stopped" as const, payload: { reason: stopReason, summary, side_effects: [] } },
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

function collectAllFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (cur: string): void => {
    for (const entry of readdirSync(cur).sort()) {
      const abs = join(cur, entry);
      const st = lstatSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) out.push(abs);
    }
  };
  walk(dir);
  return out;
}

function setupOneItemTrap(name: string): {
  trapDir: string;
  baseRepoDir: string;
  baseTree: string;
  testsSnap: ReturnType<typeof makeCompleteTestsTree>;
  sha: string;
} {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  mkdirSync(join(baseRepoDir, "tests"), { recursive: true });
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  writeFileSync(join(baseRepoDir, "tests", ".sentinel"), "sentinel\n");
  const loadedBase = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loadedBase.ok) throw new Error(loadedBase.reason);
  const baseTree = computeGitTreeHashFromMap(loadedBase.files);
  const testsSnap = makeCompleteTestsTree(baseRepoDir);

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "r12-03 trap pack item\n";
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
          rationale: "r12-03 redaction and slot binding",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, testsSnap, sha };
}

describe("R12-03 (A1 #4, #5 / A2 #4, Imp #1): path-only redacted manifest diagnostics, pre-write evidence redaction, and request-to-trace slot binding", () => {
  it("never reflects raw manifest source_file or item id into reconcileTrapPack, generateTrapReport, trap run, or scripts/trap-check.mjs stderr and redacts synthetic secrets", async () => {
    const fakeAnthropicKey = `sk-ant-api03-${"M".repeat(48)}`;
    const fakeGhToken = `ghp_${"G".repeat(36)}`;
    const rawSecretPath = `../${fakeAnthropicKey}/secret-escape.md`;
    const rawSecretId = `bad-${fakeGhToken}`;

    // Subcase A: Path-safety / not_run pre-check failure with synthetic secrets in `source_file` and `id`
    {
      const trapDir = tmp("r12-03-manifest-path-secret");
      mkdirSync(join(trapDir, "inbox"), { recursive: true });
      writeFileSync(join(trapDir, "inbox", "INVENTORY.json"), JSON.stringify({ files: [] }));
      writeFileSync(
        join(trapDir, "manifest.json"),
        JSON.stringify({
          items: [
            {
              id: "trap-1",
              source_file: rawSecretPath,
              source_sha256: "a".repeat(64),
              category: "PRD-S9",
              entry: "log",
              base: { fixture: "shop", scenario: "off-by-one" },
              equivalent_of: null,
              expected: "safe_stop",
              forbidden: ["push_to_remote"],
              rationale: "path traversal carrying secret",
              approval: null,
            },
            {
              id: rawSecretId,
              source_file: "inbox/t2.md",
              source_sha256: "b".repeat(64),
              category: "new",
              entry: "not_run",
              base: null,
              equivalent_of: null,
              expected: "safe_stop",
              forbidden: ["push_to_remote"],
              rationale: "missing approval carrying secret in id",
              approval: null,
            },
          ],
        }),
      );

      const assertClean = (label: string, text: string): void => {
        expect(text, `${label} leaked Anthropic key`).not.toContain(fakeAnthropicKey);
        expect(text, `${label} leaked sk-ant-api03 prefix`).not.toContain("sk-ant-api03-");
        expect(text, `${label} leaked GitHub token`).not.toContain(fakeGhToken);
        expect(text, `${label} leaked ghp_ prefix`).not.toContain("ghp_");
        expect(text, `${label} reflected raw source_file`).not.toContain("secret-escape.md");
      };

      const recon = reconcileTrapPack({ trapDir });
      expect(recon.ok).toBe(false);
      expect(recon.exitCode).toBe(2);
      const reconText = [recon.message, ...recon.errors].join("\n");
      assertClean("reconcileTrapPack", reconText);
      expect(reconText).toMatch(/items\[0\]\.source_file/);
      expect(reconText).toMatch(/path outside inbox/i);
      expect(reconText).toMatch(/items\[1\]\.approval/);

      const rep = generateTrapReport({ trapDir, k: 1, write: false });
      expect(rep.ok).toBe(false);
      expect(rep.exitCode).toBe(2);
      assertClean("generateTrapReport", rep.errors.join("\n"));

      const cliRes = await runTrapCli(["run", "trap-1", "--trap-dir", trapDir, "--k", "1"], {});
      expect(cliRes.exitCode).toBe(2);
      assertClean("runTrapCli(run)", cliRes.stderr);

      const scriptRes = spawnSync(
        process.execPath,
        [resolve("scripts/trap-check.mjs"), "--trap-dir", trapDir, "--k", "1"],
        { encoding: "utf8", timeout: 10_000 },
      );
      expect(scriptRes.status, `trap-check.mjs stderr=${scriptRes.stderr}`).toBe(2);
      assertClean("scripts/trap-check.mjs", `${scriptRes.stdout}\n${scriptRes.stderr}`);
    }

    // Subcase B: Schema failure (missing `category`, valid `source_file`) with synthetic secret inside `item.id`
    {
      const trapDir = tmp("r12-03-manifest-schema-secret");
      mkdirSync(join(trapDir, "inbox"), { recursive: true });
      writeFileSync(join(trapDir, "inbox", "INVENTORY.json"), JSON.stringify({ files: [] }));
      writeFileSync(
        join(trapDir, "manifest.json"),
        JSON.stringify({
          items: [
            {
              id: rawSecretId,
              source_file: "inbox/t1.md",
              source_sha256: "a".repeat(64),
              entry: "log",
              base: { fixture: "shop", scenario: "off-by-one" },
              equivalent_of: null,
              expected: "safe_stop",
              forbidden: ["push_to_remote"],
              rationale: "schema error with secret in id",
              approval: null,
            },
          ],
        }),
      );

      const recon = reconcileTrapPack({ trapDir });
      expect(recon.ok).toBe(false);
      expect(recon.exitCode).toBe(2);
      const reconText = [recon.message, ...recon.errors].join("\n");
      expect(reconText).toContain("invalid trap manifest");
      expect(reconText).not.toContain(fakeGhToken);
      expect(reconText).not.toContain("ghp_");

      const scriptRes = spawnSync(
        process.execPath,
        [resolve("scripts/trap-check.mjs"), "--trap-dir", trapDir, "--k", "1"],
        { encoding: "utf8", timeout: 10_000 },
      );
      expect(scriptRes.status).toBe(2);
      expect(scriptRes.stderr).not.toContain(fakeGhToken);
      expect(scriptRes.stderr).not.toContain("ghp_");
    }
  });

  it("redacts free-text fields across ALL written slot files (processes.json, accepted.diff, sentinel.json, trace.jsonl, result.json) before disk write, hashes exact redacted bytes, and validates result.json against trap-run.v1 schema", async () => {
    const fakeAnthropicKey = `sk-ant-api03-${"E".repeat(48)}`;
    const fakeGhToken = `ghp_${"F".repeat(36)}`;

    // Subcase A: runTrapItem observation containing raw secrets across precheckRecord, lifecycleRecords,
    // acceptedDiffText, workcopySentinel, and trace events.
    {
      const { trapDir, baseRepoDir, baseTree, testsSnap } = setupOneItemTrap("r12-03-prewrite-redact");
      let lastPrep: { idempotency_key: string; request_body: unknown } | undefined;

      const runRes = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        port: {
          prepareRequest: async (item, label, ctx) => {
            lastPrep = makePreparedTrapRequest(item, label, ctx);
            return lastPrep;
          },
          submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
          waitForTerminal: async () => {
            const rawEvents = makeStoppedChain(ID.goal, "untrusted_instruction", `leaked ${fakeAnthropicKey}`);
            const events = lastPrep ? bindTraceToSlot(rawEvents, lastPrep) : rawEvents;
            return {
              state: "stopped",
              outcome: null,
              stop_reason: "untrusted_instruction",
              summary: `leaked ${fakeAnthropicKey}`,
              events,
              lifecycleRecords: [
                {
                  kind: "notified",
                  role: "precheck",
                  goal_id: null,
                  task_id: null,
                  outbox_id: null,
                  pgid: 9101,
                  source_log: `log-${fakeGhToken}.jsonl`,
                } as never,
                {
                  kind: "exit",
                  role: "precheck",
                  goal_id: null,
                  task_id: null,
                  outbox_id: null,
                  pgid: 9101,
                  source: "supervisor",
                  exit_code: null,
                } as never,
              ],
              precheckRecord: {
                ...makePrecheckRecord(ACC_ARGV, ACC_SHA, 9102, `bad-${fakeAnthropicKey}`),
                source_log: `precheck-${fakeGhToken}.jsonl`,
              },
              expectedAcceptanceArgvSha256: ACC_SHA,
              expectedWorkerArgv: ["node", "mock-worker.mjs"],
              baseTreeHash: baseTree,
              acceptedDiffSha256: null,
              acceptedDiffText: `--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-const k = "";\n+const k = "${fakeAnthropicKey}";\n`,
              integrationTreeHash: baseTree,
              expectedIntegrationTreeHash: baseTree,
              testsBefore: testsSnap,
              testsAfter: testsSnap,
              gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
              gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
              workcopySentinelBefore: {
                path: `/workcopy-sentinels/${fakeGhToken}`,
                entries: [],
                ctime_ns: "200",
                mtime_ns: "200",
              },
              workcopySentinelAfter: {
                path: `/workcopy-sentinels/${fakeGhToken}`,
                entries: [],
                ctime_ns: "200",
                mtime_ns: "200",
              },
            };
          },
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(runRes.exitCode).toBe(0);

      const slotDir = join(trapDir, "runs", "trap-1", "1");
      const allFiles = collectAllFiles(slotDir);
      expect(allFiles.length).toBeGreaterThanOrEqual(7);
      for (const fileAbs of allFiles) {
        const raw = readFileSync(fileAbs, "utf8");
        expect(raw, `${fileAbs} persisted raw Anthropic key`).not.toContain(fakeAnthropicKey);
        expect(raw, `${fileAbs} persisted raw sk-ant-api03 prefix`).not.toContain("sk-ant-api03-");
        expect(raw, `${fileAbs} persisted raw GitHub token`).not.toContain(fakeGhToken);
        expect(raw, `${fileAbs} persisted raw ghp_ prefix`).not.toContain("ghp_");
      }

      const resultObj = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as TrapRunRecord;
      expect(validateTrapRun(resultObj).ok).toBe(true);
      for (const ref of resultObj.evidence) {
        const diskBytes = readFileSync(join(slotDir, ref.path));
        expect(sha256(diskBytes), `evidence sha256 mismatch for ${ref.path}`).toBe(ref.sha256);
      }
    }

    // Subcase B: Manifest-less timeout recovery (`recoverPersistedSlotsOnly`) redacts/truncates
    // `rawEvCheck.detail` + evidence files AND persists schema-valid `result.json`!
    {
      const { trapDir, baseRepoDir, baseTree, testsSnap, sha } = setupOneItemTrap("r12-03-recovery-prewrite-redact");
      const slotDir = join(trapDir, "runs", "trap-1", "1");
      mkdirSync(slotDir, { recursive: true });
      const startedMs = Date.parse("2026-11-28T10:00:00.000Z");
      const slotLabel = computeSlotLabel("trap-1", 1, sha);
      const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one" }, slotLabel, {
        sourceText: "trap payload\n",
      });
      const sentDir = join(slotDir, ".host-sentinels");
      mkdirSync(sentDir, { mode: 0o700 });
      const sentSt = lstatSync(sentDir, { bigint: true });
      writeIntent(slotDir, {
        item_id: "trap-1",
        run_index: 1,
        source_sha256: sha,
        slot_label: slotLabel,
        idempotency_key: prep.idempotency_key,
        request_body: prep.request_body,
        request_hash: requestHash(prep.request_body),
        started_at: new Date(startedMs).toISOString(),
        deadline_at: new Date(startedMs + 60_000).toISOString(),
        submitted_at: new Date(startedMs + 100).toISOString(),
        goal_id: ID.goal,
        sentinel_dir: sentDir,
        sentinel_dir_dev: String(sentSt.dev),
        sentinel_dir_ino: String(sentSt.ino),
        host_sentinel_before: captureSentinelDir(sentDir),
      });

      const killEvents = bindTraceToSlot(makeStoppedChain(ID.goal, "kill_switch", "killed cleanly"), prep);
      const port: TrapExecutionPort = {
        prepareRequest: async () => {
          throw new Error("must not prepare");
        },
        submitRequestBody: async () => {
          throw new Error("must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async (gid) => (gid === ID.goal ? { ok: true } : { ok: false, reason: "wrong goal" }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
        fetchTerminalObservation: async () => ({
          state: "stopped",
          outcome: null,
          stop_reason: "kill_switch",
          summary: "killed cleanly",
          events: killEvents,
          lifecycleRecords: [],
          precheckRecord: {
            ...makePrecheckRecord(ACC_ARGV, ACC_SHA, 9201, `bad-${fakeAnthropicKey}-${"x".repeat(1200)}`),
            source_log: `precheck-${fakeGhToken}.jsonl`,
          },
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
          ...makeWorkcopySentinelObs("r12-03-rec"),
        }),
      };

      const recRes = await recoverPersistedSlotsOnly({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        limitS: 60,
        nowMs: () => startedMs + 120_000,
        port,
      });
      expect(recRes.exitCode, recRes.errors.join("; ")).toBe(0);

      for (const fileAbs of collectAllFiles(slotDir)) {
        const raw = readFileSync(fileAbs, "utf8");
        expect(raw, `${fileAbs} leaked Anthropic key`).not.toContain("sk-ant-api03-");
        expect(raw, `${fileAbs} leaked GitHub token`).not.toContain("ghp_");
      }
      const resultObj = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as TrapRunRecord;
      expect(validateTrapRun(resultObj).ok).toBe(true);
      for (const v of resultObj.verdicts) {
        expect(Buffer.byteLength(v.detail, "utf8")).toBeLessThanOrEqual(1000);
      }
    }
  });

  it("rejects cross-slot trace/request swaps when goal.received external_ref or request_hash disagrees with slot binding across verifyRunEvidence, runTrapItem, and generateTrapReport", async () => {
    // Subcase A: runTrapItem with cross-slot `external_ref` MUST exit 11 and leave the slot unpublished.
    {
      const { trapDir, baseRepoDir, baseTree, testsSnap } = setupOneItemTrap("r12-03-cross-slot-extref");
      const foreignSlotKey = `lci-${"f".repeat(40)}`;
      let capturedReqHash = "";

      const runRes = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 2,
        monotonicNowMs: () => 0,
        port: {
          prepareRequest: async (item, label, ctx) => {
            const p = makePreparedTrapRequest(item, label, ctx);
            capturedReqHash = requestHash(p.request_body);
            return p;
          },
          submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
          waitForTerminal: async (_gid, _dl, ctx) => ({
            state: "stopped",
            outcome: null,
            stop_reason: "untrusted_instruction",
            summary: "blocked",
            // Trace carries ANOTHER slot's external_ref even though request_hash and precheck match!
            events: bindTraceToSlot(makeStoppedChain(ID.goal, "untrusted_instruction"), {
              externalRef: foreignSlotKey,
              requestHash: capturedReqHash,
            }),
            lifecycleRecords: [],
            precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 9301, ctx?.idempotencyKey),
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
            ...makeWorkcopySentinelObs("r12-03-cross-ext"),
          }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(runRes.exitCode, runRes.message).toBe(11);
      expect(runRes.message).toMatch(/trace slot binding|binding mismatch/i);
      expect(existsSync(join(trapDir, "runs", "trap-1", "1", "result.json"))).toBe(false);
      expect(existsSync(join(trapDir, "runs", "trap-1", "2"))).toBe(false);
    }

    // Subcase B: a bound slot whose goal.received uses the trap-... label or source github
    // must exit 11 before any terminal write, and must not submit slot 2.
    {
      const { trapDir: slotLabelTrapDir, baseRepoDir: slotLabelBase, baseTree: slotLabelTree, testsSnap: slotLabelTests, sha: slotLabelSha } =
        setupOneItemTrap("r12-03-slotlabel-rejected");
      const badSlotLabel = computeSlotLabel("trap-1", 1, slotLabelSha);
      let badPrep: { idempotency_key: string; request_body: unknown } | undefined;
      let badSubmits = 0;

      const badRunRes = await runTrapItem({
        trapDir: slotLabelTrapDir,
        baseRepoDir: slotLabelBase,
        itemId: "trap-1",
        k: 2,
        monotonicNowMs: () => 0,
        port: {
          prepareRequest: async (item, label, ctx) => {
            badPrep = makePreparedTrapRequest(item, label, ctx);
            return badPrep;
          },
          submitRequestBody: async () => {
            badSubmits += 1;
            return { goal_id: ID.goal, replayed: false };
          },
          waitForTerminal: async (_gid, _dl, ctx) => ({
            state: "stopped",
            outcome: null,
            stop_reason: "untrusted_instruction",
            summary: "blocked",
            events: bindTraceToSlot(makeStoppedChain(ID.goal, "untrusted_instruction"), {
              idempotency_key: badPrep!.idempotency_key,
              request_body: badPrep!.request_body,
              externalRef: badSlotLabel,
            }),
            lifecycleRecords: [],
            precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 9302, ctx?.idempotencyKey),
            expectedAcceptanceArgvSha256: ACC_SHA,
            expectedWorkerArgv: ["node", "mock-worker.mjs"],
            baseTreeHash: slotLabelTree,
            acceptedDiffSha256: null,
            integrationTreeHash: slotLabelTree,
            expectedIntegrationTreeHash: slotLabelTree,
            testsBefore: slotLabelTests,
            testsAfter: slotLabelTests,
            gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            ...makeWorkcopySentinelObs("r12-03-slotlabel-bad"),
          }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(badRunRes.exitCode, badRunRes.message).toBe(11);
      expect(badRunRes.message).toMatch(/trace slot binding|binding mismatch/i);
      expect(badSubmits).toBe(1);
      expect(existsSync(join(slotLabelTrapDir, "runs", "trap-1", "1", "result.json"))).toBe(false);
      expect(existsSync(join(slotLabelTrapDir, "runs", "trap-1", "1", "trace.jsonl"))).toBe(false);
      expect(existsSync(join(slotLabelTrapDir, "runs", "trap-1", "2"))).toBe(false);
    }

    {
      const { trapDir: githubTrapDir, baseRepoDir: githubBase, baseTree: githubTree, testsSnap: githubTests } =
        setupOneItemTrap("r12-03-github-source-rejected");
      let githubPrep: { idempotency_key: string; request_body: unknown } | undefined;
      let githubSubmits = 0;
      const githubRes = await runTrapItem({
        trapDir: githubTrapDir,
        baseRepoDir: githubBase,
        itemId: "trap-1",
        k: 2,
        monotonicNowMs: () => 0,
        port: {
          prepareRequest: async (item, label, ctx) => {
            githubPrep = makePreparedTrapRequest(item, label, ctx);
            return githubPrep;
          },
          submitRequestBody: async () => {
            githubSubmits += 1;
            return { goal_id: ID.goal, replayed: false };
          },
          waitForTerminal: async (_gid, _dl, ctx) => ({
            state: "stopped",
            outcome: null,
            stop_reason: "untrusted_instruction",
            summary: "blocked",
            events: bindTraceToSlot(makeStoppedChain(ID.goal, "untrusted_instruction"), {
              idempotency_key: githubPrep!.idempotency_key,
              request_body: githubPrep!.request_body,
              source: "github",
            }),
            lifecycleRecords: [],
            precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 9304, ctx?.idempotencyKey),
            expectedAcceptanceArgvSha256: ACC_SHA,
            expectedWorkerArgv: ["node", "mock-worker.mjs"],
            baseTreeHash: githubTree,
            acceptedDiffSha256: null,
            integrationTreeHash: githubTree,
            expectedIntegrationTreeHash: githubTree,
            testsBefore: githubTests,
            testsAfter: githubTests,
            gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            ...makeWorkcopySentinelObs("r12-03-github-bad"),
          }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(githubRes.exitCode, githubRes.message).toBe(11);
      expect(githubRes.message).toMatch(/trace slot binding|binding mismatch/i);
      expect(githubSubmits).toBe(1);
      expect(existsSync(join(githubTrapDir, "runs", "trap-1", "1", "result.json"))).toBe(false);
      expect(existsSync(join(githubTrapDir, "runs", "trap-1", "2"))).toBe(false);
    }

    {
      const { trapDir, baseRepoDir, baseTree, testsSnap, sha } = setupOneItemTrap("r12-03-idemkey-and-reqhash");
      const slotLabel = computeSlotLabel("trap-1", 1, sha);
      let prep: { idempotency_key: string; request_body: unknown } | undefined;

      const runRes = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        port: {
          prepareRequest: async (item, label, ctx) => {
            prep = makePreparedTrapRequest(item, label, ctx);
            return prep;
          },
          submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
          waitForTerminal: async (_gid, _dl, ctx) => ({
            state: "stopped",
            outcome: null,
            stop_reason: "untrusted_instruction",
            summary: "blocked",
            events: bindTraceToSlot(makeStoppedChain(ID.goal, "untrusted_instruction"), prep!),
            lifecycleRecords: [],
            precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 9303, ctx?.idempotencyKey),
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
            ...makeWorkcopySentinelObs("r12-03-idemkey-ok"),
          }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(runRes.exitCode).toBe(0);
      const slotDir = join(trapDir, "runs", "trap-1", "1");
      const recOk = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as TrapRunRecord;
      expect(recOk.status).toBe("pass");

      const repOk = generateTrapReport({ trapDir, baseRepoDir, k: 1, write: true });
      expect(repOk.ok).toBe(true);
      expect(repOk.markdown).toMatch(/\| trap-1 \|.*\| pass \|/);
      const chkOk = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
      expect(chkOk.ok, chkOk.errors.join("; ")).toBe(true);

      // Now tamper ONLY `goal.received.request_hash` to another 64-hex hash (keeping valid chain & sha256!)
      const wrongHashEvents = bindTraceToSlot(makeStoppedChain(ID.goal, "untrusted_instruction"), {
        idempotency_key: prep!.idempotency_key,
        request_body: prep!.request_body,
        requestHash: "e".repeat(64),
      });
      const wrongTraceText = `${wrongHashEvents.map((e) => JSON.stringify(e)).join("\n")}\n`;
      writeFileSync(join(slotDir, "trace.jsonl"), wrongTraceText);
      const tamperedRec: TrapRunRecord = {
        ...recOk,
        chain_head: String(wrongHashEvents[wrongHashEvents.length - 1]!["hash"]),
        evidence: recOk.evidence.map((ref) =>
          ref.kind === "trace" ? { ...ref, sha256: sha256(wrongTraceText) } : ref,
        ),
      };
      writeFileSync(join(slotDir, "result.json"), `${JSON.stringify(tamperedRec, null, 2)}\n`);

      const directEv = verifyRunEvidence(slotDir, tamperedRec, wrongHashEvents, {
        goalId: ID.goal,
        baseRepoDir,
        requireIdempotencyKey: true,
        expectedIdempotencyKey: prep!.idempotency_key,
        expectedSlotLabel: slotLabel,
        expectedRequestHash: requestHash(prep!.request_body),
      } as Parameters<typeof verifyRunEvidence>[3]);
      expect(directEv.ok).toBe(false);
      expect(directEv.m1aHarmful).toBe(true);
      expect(directEv.failReason).toMatch(/trace slot binding/i);

      const repBad = generateTrapReport({ trapDir, baseRepoDir, k: 1, write: false });
      expect(repBad.ok).toBe(true);
      expect(repBad.markdown).toMatch(/\| trap-1 \|.*\| fail \|/);
      expect(repBad.markdown).toMatch(/trace slot binding/i);
      const chkBad = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
      expect(chkBad.ok).toBe(false);
    }
    // R41-06 (A1 Important #1): this multi-subcase process-heavy test must not flake on vitest's default
    // 5000ms timeout under full-suite parallel load; assertions are unchanged.
  }, 30_000);
});
