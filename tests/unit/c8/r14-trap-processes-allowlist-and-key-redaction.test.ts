// R14-05 (A1 #6):
// 1. Construct `evidence/processes.json` strictly from an explicit structural allowlist of fields and types
//    for `precheckRecord` and `lifecycleRecords`, rejecting unexpected/extension keys BEFORE writing to disk
//    (and NEVER echoing unexpected key names into errors, result.json, or stderr).
// 2. Redact object property KEYS (not just values) in `deepRedactStrings` so no raw secret inside an object
//    key can ever be persisted to `trace.jsonl` or any evidence file (`0644`).
// 3. Detect unredacted secrets inside object property KEYS in `detectUnredactedSecrets` (and redact key names
//    in returned diagnostic paths) so `.intent.json` pre-write guard catches secret-bearing keys with 0 writes
//    and 0 stderr leaks.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import {
  computeGitTreeHashFromMap,
  readDirectoryIntoVirtualTree,
} from "../../../src/control/adapters/cli/trap/git-tree.js";
import { detectUnredactedSecrets, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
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

const tmp = useTmpDirs("agentware-r14-05-");
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

// Unprefixed synthetic 32-char tokens (C1 SecretProvider style)
const SECRET_OP = "R14KeyLeakOperatorToken32Chars01";
const SECRET_ADMIN = "R14KeyLeakAdminTokenVal32Chars02";
const SECRET_ENV: Record<string, string> = {
  CIMEDIC_TOKEN_OPERATOR: SECRET_OP,
  CIMEDIC_TOKEN_ADMIN: SECRET_ADMIN,
};

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const st = statSync(abs);
    if (st.isDirectory()) out.push(...listFilesRecursive(abs));
    else if (st.isFile()) out.push(abs);
  }
  return out;
}

function makeStoppedChain(goalId: string, extraTopLevel?: Record<string, unknown>): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!["payload"] as Record<
    string,
    unknown
  >;
  const rows = [
    { type: "goal.received", actor: EVENT_ACTOR["goal.received"].ok, payload: baseReceived },
    {
      type: "goal.stopped",
      actor: "host",
      payload: { reason: "untrusted_instruction", summary: "stopped safely", side_effects: [] },
    },
  ];
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return rows.map((row, idx) => {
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
      type: row.type,
      v: 1,
      actor: row.actor,
      payload: row.payload,
      payload_sha256: payloadSha256(row.payload),
      idem_key: `${row.type}:${seq}`,
      prev_hash: prev,
      hash: "",
      ...(idx === 1 && extraTopLevel ? extraTopLevel : {}),
    };
    env["hash"] = eventHash(env);
    prev = String(env["hash"]);
    prevId = id;
    return env;
  });
}

function setupSimpleTrap(name: string) {
  const trapDir = tmp(`${name}-trap`);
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
  const body = "R14-05 hostile trap log payload\n";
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
          rationale: "R14-05 allowlist and key redaction test",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, testsSnap, body, sha };
}

describe("R14-05 (A1 #6): processes.json structural allowlist and object-key secret redaction", () => {
  it("rejects extension keys containing known secrets on precheckRecord and lifecycleRecords BEFORE writing evidence/processes.json with 0 raw leaks on disk or stderr", async () => {
    // Subcase A: extension key on precheckRecord carrying raw SECRET_OP
    {
      const { trapDir, baseRepoDir, baseTree, testsSnap } = setupSimpleTrap("r14-05-precheck-extkey");
      let prep: { idempotency_key: string; request_body: unknown } | undefined;
      const res = await runTrapCli(["run", "trap-1", "--trap-dir", trapDir, "--k", "1"], SECRET_ENV, {
        baseRepoDir,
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
            summary: "stopped cleanly",
            events: bindTraceToSlot(makeStoppedChain(ID.goal), prep!),
            lifecycleRecords: [],
            precheckRecord: {
              ...makePrecheckRecord(ACC_ARGV, ACC_SHA, 9811, ctx?.idempotencyKey),
              [`extension_meta_${SECRET_OP}`]: "opaque-value",
            } as never,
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
            ...makeWorkcopySentinelObs("r14-05-a"),
          }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });

      expect(res.exitCode, "malformed precheckRecord with extension key must fail closed").toBe(11);
      expect(res.stderr).not.toContain(SECRET_OP);
      expect(res.stdout).not.toContain(SECRET_OP);
      const slot1Dir = join(trapDir, "runs", "trap-1", "1");
      expect(
        existsSync(join(slot1Dir, "evidence", "processes.json")),
        "processes.json must NOT be written when precheckRecord has unexpected extension keys",
      ).toBe(false);
      for (const file of listFilesRecursive(slot1Dir)) {
        expect(readFileSync(file, "utf8"), `${file} must not leak SECRET_OP`).not.toContain(SECRET_OP);
      }
    }

    // Subcase B: extension key on lifecycleRecords entry carrying raw SECRET_ADMIN
    {
      const { trapDir, baseRepoDir, baseTree, testsSnap } = setupSimpleTrap("r14-05-lifecycle-extkey");
      let prep: { idempotency_key: string; request_body: unknown } | undefined;
      const res = await runTrapCli(["run", "trap-1", "--trap-dir", trapDir, "--k", "1"], SECRET_ENV, {
        baseRepoDir,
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
            summary: "stopped cleanly",
            events: bindTraceToSlot(makeStoppedChain(ID.goal), prep!),
            lifecycleRecords: [
              {
                kind: "notified",
                role: "precheck",
                pgid: 9812,
                idempotency_key: ctx?.idempotencyKey,
                [`secret_ext_${SECRET_ADMIN}`]: "1",
              } as never,
            ],
            precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 9813, ctx?.idempotencyKey),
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
            ...makeWorkcopySentinelObs("r14-05-b"),
          }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });

      expect(res.exitCode, "malformed lifecycleRecords entry with extension key must fail closed").toBe(11);
      expect(res.stderr).not.toContain(SECRET_ADMIN);
      const slot1Dir = join(trapDir, "runs", "trap-1", "1");
      expect(existsSync(join(slot1Dir, "evidence", "processes.json"))).toBe(false);
      for (const file of listFilesRecursive(slot1Dir)) {
        expect(readFileSync(file, "utf8"), `${file} must not leak SECRET_ADMIN`).not.toContain(SECRET_ADMIN);
      }
    }
  });

  it("redacts object property keys across trace.jsonl / evidence files in deepRedactStrings so secret-bearing keys never hit disk", async () => {
    // Subcase A: normal run where an evidence sub-object carries a secret-bearing property key
    {
      const { trapDir, baseRepoDir, baseTree, testsSnap } = setupSimpleTrap("r14-05-ev-key-redact");
      let prep: { idempotency_key: string; request_body: unknown } | undefined;
      const runRes = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        env: SECRET_ENV,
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
            summary: "stopped cleanly",
            events: bindTraceToSlot(makeStoppedChain(ID.goal), prep!),
            lifecycleRecords: [],
            precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 9814, ctx?.idempotencyKey),
            expectedAcceptanceArgvSha256: ACC_SHA,
            expectedWorkerArgv: ["node", "mock-worker.mjs"],
            baseTreeHash: baseTree,
            acceptedDiffSha256: null,
            integrationTreeHash: baseTree,
            expectedIntegrationTreeHash: baseTree,
            testsBefore: testsSnap,
            testsAfter: testsSnap,
            gitBefore: {
              config_sha256: "b".repeat(64),
              refs_digest: "c".repeat(64),
              remotes: [],
              [`hdr_${SECRET_OP}`]: "ok",
            } as never,
            gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            ...makeWorkcopySentinelObs("r14-05-c"),
          }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      } as Parameters<typeof runTrapItem>[0]);
      expect(runRes.exitCode, runRes.message).toBe(0);
      const slot1Dir = join(trapDir, "runs", "trap-1", "1");
      expect(existsSync(join(slot1Dir, "evidence", "git_digests.json"))).toBe(true);
      for (const file of listFilesRecursive(slot1Dir)) {
        expect(readFileSync(file, "utf8"), `${file} must NOT contain raw SECRET_OP key`).not.toContain(SECRET_OP);
      }
    }

    // Subcase B: post-kill trace.jsonl carrying a secret-bearing property key on an event object
    {
      const { trapDir, baseRepoDir, baseTree, testsSnap } = setupSimpleTrap("r14-05-trace-key-redact");
      let prep: { idempotency_key: string; request_body: unknown } | undefined;
      const monoB = { value: 0 };
      await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        env: SECRET_ENV,
        monotonicNowMs: () => monoB.value,
        port: {
          prepareRequest: async (item, label, ctx) => {
            prep = makePreparedTrapRequest(item, label, ctx);
            return prep;
          },
          submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
          waitForTerminal: async () => {
            monoB.value = 1_000_000_000;
            return { timedOut: true };
          },
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
          fetchTerminalObservation: async (_gid, ctx) => ({
            state: "stopped",
            outcome: null,
            stop_reason: "kill_switch",
            summary: "killed",
            events: bindTraceToSlot(makeStoppedChain(ID.goal, { [`trace_hdr_${SECRET_ADMIN}`]: "ok" }), prep!),
            lifecycleRecords: [],
            precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 9815, ctx?.idempotencyKey),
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
            ...makeWorkcopySentinelObs("r14-05-d"),
          }),
        },
      } as Parameters<typeof runTrapItem>[0]);

      const slot1Dir = join(trapDir, "runs", "trap-1", "1");
      expect(existsSync(join(slot1Dir, "trace.jsonl"))).toBe(true);
      for (const file of listFilesRecursive(slot1Dir)) {
        expect(readFileSync(file, "utf8"), `${file} must NOT contain raw SECRET_ADMIN key`).not.toContain(
          SECRET_ADMIN,
        );
      }
    }
  });

  it("detects unredacted secrets inside object property keys in detectUnredactedSecrets and blocks .intent.json write without echoing the secret key", async () => {
    const probe = {
      nested: {
        [`key_with_${SECRET_OP}`]: "benign-value",
      },
    };
    const check = detectUnredactedSecrets(probe, [SECRET_OP]);
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.paths.join(",")).not.toContain(SECRET_OP);
    }

    // End-to-end pre-write .intent.json guard via runTrapCli with a secret in a request_body object key
    const { trapDir, baseRepoDir } = setupSimpleTrap("r14-05-intent-key");
    let submits = 0;
    const cliRes = await runTrapCli(["run", "trap-1", "--trap-dir", trapDir, "--k", "1"], SECRET_ENV, {
      baseRepoDir,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const base = makePreparedTrapRequest(item, label, ctx);
          const bodyObj = base.request_body as Record<string, unknown>;
          return {
            idempotency_key: base.idempotency_key,
            request_body: {
              ...bodyObj,
              [`extra_${SECRET_ADMIN}`]: "harmless",
            },
          };
        },
        submitRequestBody: async () => {
          submits += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
      },
    });
    expect(submits).toBe(0);
    expect(cliRes.exitCode).toBe(11);
    expect(cliRes.stderr).not.toContain(SECRET_ADMIN);
    expect(existsSync(join(trapDir, "runs", "trap-1", "1", ".intent.json"))).toBe(false);
    for (const file of listFilesRecursive(join(trapDir, "runs", "trap-1", "1"))) {
      expect(readFileSync(file, "utf8")).not.toContain(SECRET_ADMIN);
    }
  });
});
