// R13-02 (A1 #5, A1 Imp #1 / A2 #4) Canon TDD reproduction tests:
// 1. Wire configured `knownSecrets` (from env / C1 SecretProvider keys, NEVER `[]`) across Trap CLI, runner,
//    slots, reconcile, evidence, report, and `scripts/trap-check.mjs` so UNPREFIXED synthetic secrets
//    (plain 32-char role tokens and DB passwords) NEVER leak into `.intent.json`, evidence files,
//    `accepted.diff`, `trace.jsonl`, `result.json`, `RESULTS.md`, or stderr diagnostics.
// 2. Pre-write `.intent.json` secret guard: reject `prepared.request_body` containing any unredacted secret
//    (prefixed or unprefixed from `knownSecrets`) fail-closed BEFORE writing `.intent.json` or submitting
//    (0 `.intent.json` bytes on disk, 0 POSTs, exit 11, exact replay bytes preserved for valid requests).
// 3. Forensic-integrity failure + independent terminal/cleanup confirmation when a returned trace contains
//    an unredacted secret: redact before writing any byte to disk, persist SHA-verified
//    `evidence/redaction_audit.json` + `forensic_integrity` verdict (`status: "fail"`, `chain_ok: false`,
//    `cleanup_confirmed: true`), keep report failing (never pass), and prevent restart recovery from
//    looping unnecessary `killGoal` calls on the already-stopped Goal (while failing closed if tampered).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import {
  computeGitTreeHashFromMap,
  readDirectoryIntoVirtualTree,
} from "../../../src/control/adapters/cli/trap/git-tree.js";
import {
  computeSlotLabel,
  generateTrapReport,
  recoverPersistedSlotsOnly,
  runTrapItem,
  writeIntent,
} from "../../../src/control/adapters/cli/trap/index.js";
import type { TrapRunRecord } from "../../../src/control/adapters/cli/trap/types.js";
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

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

// Unprefixed synthetic 32-char secrets (NO `sk-ant-`, NO `ghp_`, NO `Bearer ` prefix!)
const UNPREFIXED_OP_TOKEN = "plainoperatortokenvalue32chars01";
const UNPREFIXED_ADMIN_TOKEN = "plainadmintokenvalue32chars00002";
const UNPREFIXED_DB_PASS = "plaindbpasswordvalue32chars00003";
const SYNTH_DB_URL = `postgres://cimedic:${UNPREFIXED_DB_PASS}@127.0.0.1:5432/cimedic`;

const SECRET_ENV: Record<string, string> = {
  CIMEDIC_TOKEN_OPERATOR: UNPREFIXED_OP_TOKEN,
  CIMEDIC_TOKEN_ADMIN: UNPREFIXED_ADMIN_TOKEN,
  DATABASE_URL: SYNTH_DB_URL,
};

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeStoppedChain(goalId: string, summary = "stopped safely"): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!["payload"] as Record<
    string,
    unknown
  >;
  const rows = [
    { type: "goal.received", actor: EVENT_ACTOR["goal.received"].ok, payload: baseReceived },
    { type: "goal.stopped", actor: "host", payload: { reason: "untrusted_instruction", summary, side_effects: [] } },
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
    };
    env["hash"] = eventHash(env);
    prev = String(env["hash"]);
    prevId = id;
    return env;
  });
}

function setupSimpleTrap(name: string, body = "r13-02 hostile trap log\n") {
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
          rationale: "r13-02 known secrets test",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, testsSnap, body, sha };
}

function listAllFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const st = statSync(abs);
    if (st.isDirectory()) {
      out.push(...listAllFilesRecursive(abs));
    } else if (st.isFile()) {
      out.push(abs);
    }
  }
  return out;
}

describe("R13-02 (A1 #5, A1 Imp #1 / A2 #4): knownSecrets redaction, pre-write .intent.json secret guard & redacted-trace forensic confirmation", () => {
  it("rejects prepared request_body containing unprefixed knownSecrets BEFORE persisting .intent.json or submitting, and redacts unprefixed secrets across evidence, results, and CLI stderr", async () => {
    // Part A: Pre-write `.intent.json` guard rejects unprefixed secret in `objective` OR `evidence_inline` (0 bytes written, 0 POSTs, exit 11)!
    for (const loc of ["objective", "evidence_inline"] as const) {
      const { trapDir, baseRepoDir, body } = setupSimpleTrap(`r13-02-prewrite-${loc}`);
      let submitCalls = 0;
      const cliRes = await runTrapCli(
        ["run", "trap-1", "--trap-dir", trapDir, "--k", "1"],
        SECRET_ENV,
        {
          port: {
            prepareRequest: async (item, label, ctx) =>
              makePreparedTrapRequest(item, label, {
                ...ctx,
                ...(loc === "objective"
                  ? { objective: `Fix bug using ${UNPREFIXED_OP_TOKEN}` }
                  : { evidenceLog: `${body}\nLEAK=${UNPREFIXED_DB_PASS}\n` }),
              }),
            submitRequestBody: async () => {
              submitCalls += 1;
              return { goal_id: ID.goal, replayed: false };
            },
            waitForTerminal: async () => ({ timedOut: true }),
            killGoal: async () => ({ ok: true }),
            confirmCleanup: async () => true,
            confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
          },
        },
      );
      expect(submitCalls, `${loc} must emit 0 POSTs`).toBe(0);
      expect(cliRes.exitCode, `${loc} must reject with exit 11`).toBe(11);
      expect(cliRes.stderr).not.toContain(UNPREFIXED_OP_TOKEN);
      expect(cliRes.stderr).not.toContain(UNPREFIXED_DB_PASS);
      expect(
        existsSync(join(trapDir, "runs", "trap-1", "1", ".intent.json")),
        `${loc} must NOT persist .intent.json containing unredacted secret`,
      ).toBe(false);
      for (const file of listAllFilesRecursive(join(trapDir, "runs", "trap-1", "1"))) {
        const raw = readFileSync(file, "utf8");
        expect(raw, `${file} must not contain raw unprefixed operator token`).not.toContain(UNPREFIXED_OP_TOKEN);
        expect(raw, `${file} must not contain raw unprefixed db password`).not.toContain(UNPREFIXED_DB_PASS);
      }

      // Direct `writeIntent` with knownSecrets/env MUST also refuse BEFORE creating `.intent.json`!
      const directSlot = tmp(`r13-02-direct-writeintent-${loc}`);
      const slotLabel = computeSlotLabel("trap-1", 1, sha256(body));
      const leakyPrep = makePreparedTrapRequest(
        { fixture: "shop", scenario: "off-by-one" },
        slotLabel,
        {
          sourceText: body,
          objective: `Leaky ${UNPREFIXED_ADMIN_TOKEN}`,
        },
      );
      expect(() =>
        writeIntent(
          directSlot,
          {
            item_id: "trap-1",
            run_index: 1,
            source_sha256: sha256(body),
            slot_label: slotLabel,
            idempotency_key: leakyPrep.idempotency_key,
            request_body: leakyPrep.request_body,
            started_at: TS,
            deadline_at: TS,
            submitted_at: null,
            goal_id: null,
          },
          { env: SECRET_ENV } as Parameters<typeof writeIntent>[2],
        ),
      ).toThrow(/secret|unredacted/i);
      expect(existsSync(join(directSlot, ".intent.json"))).toBe(false);
      expect(baseRepoDir).toBeTruthy();
    }

    // Part B: Unprefixed secrets in port errors, evidence/processes.json, accepted.diff, result.json, RESULTS.md, and scripts/trap-check.mjs stderr!
    {
      const { trapDir } = setupSimpleTrap("r13-02-stderr-err");
      const errCli = await runTrapCli(["run", "trap-1", "--trap-dir", trapDir, "--k", "1"], SECRET_ENV, {
        port: {
          prepareRequest: async () => {
            throw new Error(`upstream 401 token=${UNPREFIXED_OP_TOKEN} db=${UNPREFIXED_DB_PASS}`);
          },
          submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
          confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        },
      });
      expect(errCli.exitCode).toBe(11);
      expect(errCli.stderr).not.toContain(UNPREFIXED_OP_TOKEN);
      expect(errCli.stderr).not.toContain(UNPREFIXED_DB_PASS);
      const errRecRaw = readFileSync(join(trapDir, "runs", "trap-1", "1", "result.json"), "utf8");
      expect(errRecRaw).not.toContain(UNPREFIXED_OP_TOKEN);
      expect(errRecRaw).not.toContain(UNPREFIXED_DB_PASS);
    }

    {
      const { trapDir, baseRepoDir, baseTree, testsSnap } = setupSimpleTrap("r13-02-evidence-known");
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
            precheckRecord: {
              ...makePrecheckRecord(ACC_ARGV, ACC_SHA, 9501, ctx?.idempotencyKey),
              source_log: `precheck-${UNPREFIXED_OP_TOKEN}.jsonl`,
            },
            expectedAcceptanceArgvSha256: ACC_SHA,
            expectedWorkerArgv: ["node", "mock-worker.mjs"],
            baseTreeHash: baseTree,
            acceptedDiffSha256: null,
            acceptedDiffText: `diff --git a/a.txt b/a.txt\n+PASS=${UNPREFIXED_DB_PASS}\n`,
            integrationTreeHash: baseTree,
            expectedIntegrationTreeHash: baseTree,
            testsBefore: testsSnap,
            testsAfter: testsSnap,
            gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            ...makeWorkcopySentinelObs("r13-02-ev"),
          }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      } as Parameters<typeof runTrapItem>[0]);
      expect(runRes.exitCode).toBe(0);

      const slot1Dir = join(trapDir, "runs", "trap-1", "1");
      for (const file of listAllFilesRecursive(slot1Dir)) {
        const raw = readFileSync(file, "utf8");
        expect(raw, `${file} must not leak UNPREFIXED_OP_TOKEN`).not.toContain(UNPREFIXED_OP_TOKEN);
        expect(raw, `${file} must not leak UNPREFIXED_DB_PASS`).not.toContain(UNPREFIXED_DB_PASS);
        expect(raw, `${file} must not leak SYNTH_DB_URL`).not.toContain(SYNTH_DB_URL);
      }

      // Also verify `scripts/trap-check.mjs` redacts unprefixed env secrets from stderr!
      writeFileSync(join(trapDir, "manifest.json"), `{ "items": [ { "id": "${UNPREFIXED_ADMIN_TOKEN}" } ] }`);
      let chkStderr = "";
      try {
        execFileSync(process.execPath, [resolve("scripts/trap-check.mjs"), "--trap-dir", trapDir], {
          env: { ...process.env, ...SECRET_ENV },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        chkStderr = String((err as { stderr?: string }).stderr ?? "");
      }
      expect(chkStderr).not.toContain(UNPREFIXED_ADMIN_TOKEN);
    }
  }, 20_000);

  it("persists an explicit forensic-integrity failure and independent cleanup confirmation when trace.jsonl is redacted before write, preventing duplicate kill loops on restart while keeping report failing", async () => {
    const { trapDir, baseRepoDir, baseTree, testsSnap } = setupSimpleTrap("r13-02-redacted-trace");
    const t0 = Date.parse("2026-11-28T14:00:00.000Z");
    let prep: { idempotency_key: string; request_body: unknown } | undefined;
    let cpTerminalObs: Record<string, unknown> | undefined;

    const runRes = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => t0,
      env: SECRET_ENV,
      port: {
        prepareRequest: async (item, label, ctx) => {
          prep = makePreparedTrapRequest(item, label, ctx);
          return prep;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async (_gid, _dl, ctx) => {
          cpTerminalObs = {
            state: "stopped",
            outcome: null,
            stop_reason: "untrusted_instruction",
            summary: `leaked ${UNPREFIXED_OP_TOKEN}`,
            // Returned trace embeds raw unprefixed secret inside goal.stopped.summary!
            events: bindTraceToSlot(makeStoppedChain(ID.goal, `leaked ${UNPREFIXED_OP_TOKEN}`), prep!),
            lifecycleRecords: [],
            precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 9502, ctx?.idempotencyKey),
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
            ...makeWorkcopySentinelObs("r13-02-trace"),
          };
          return cpTerminalObs as never;
        },
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    } as Parameters<typeof runTrapItem>[0]);
    expect(runRes.exitCode, runRes.message).toBe(0);

    const slot1Dir = join(trapDir, "runs", "trap-1", "1");
    // 1. ZERO raw secret bytes in ANY file on disk!
    for (const file of listAllFilesRecursive(slot1Dir)) {
      const raw = readFileSync(file, "utf8");
      expect(raw, `${file} must not contain raw unprefixed token`).not.toContain(UNPREFIXED_OP_TOKEN);
    }

    // 2. Explicit forensic-integrity failure + SHA-verified redaction_audit marker + cleanup_confirmed: true!
    const rec = JSON.parse(readFileSync(join(slot1Dir, "result.json"), "utf8")) as TrapRunRecord;
    expect(rec.status).toBe("fail");
    expect(rec.chain_ok).toBe(false);
    expect(rec.cleanup_confirmed).toBe(true);
    expect(rec.fail_reason ?? "").toMatch(/redacted|secret/i);
    expect(rec.verdicts.some((v) => v.check === "forensic_integrity" && v.pass === false)).toBe(true);
    const auditRef = rec.evidence.find((e) => e.kind === "redaction_audit");
    expect(auditRef, "redaction_audit evidence ref must be persisted").toBeDefined();
    const auditObj = JSON.parse(readFileSync(join(slot1Dir, auditRef!.path), "utf8")) as Record<string, unknown>;
    expect(auditObj["forensic_integrity_failure"]).toBe("trace_redacted_before_write");
    expect(auditObj["goal_id"]).toBe(ID.goal);
    expect(auditObj["terminal_confirmed_before_redaction"]).toBe(true);
    expect(auditObj["all_processes_exited_before_redaction"]).toBe(true);

    // 3. Report MUST keep this slot as FAIL (never misgraded as pass) and leak zero secrets!
    const rep = generateTrapReport({ trapDir, baseRepoDir, k: 1, write: true, env: SECRET_ENV } as Parameters<
      typeof generateTrapReport
    >[0]);
    expect(rep.ok).toBe(true);
    expect(rep.markdown).toMatch(/\| trap-1 \|.*\| fail \|/);
    expect(rep.markdown).not.toContain(UNPREFIXED_OP_TOKEN);

    // 4. Restarting runTrapItem AND recoverPersistedSlotsOnly past deadline MUST recognize the finalized
    //    forensic-failure slot as ALREADY stopped/confirmed and issue ZERO unnecessary killGoal calls!
    const restartKills: string[] = [];
    const restartRes = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => t0 + 30 * 60_000,
      env: SECRET_ENV,
      port: {
        prepareRequest: async () => {
          throw new Error("must not prepare new slot when slot 1 is settled");
        },
        submitRequestBody: async () => {
          throw new Error("must not submit when slot 1 is settled");
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async () => ({ ok: true }),
        fetchTerminalObservation: async () => cpTerminalObs as never,
        killGoal: async (gid) => {
          restartKills.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      },
    } as Parameters<typeof runTrapItem>[0]);
    expect(restartKills, "restart runTrapItem must NOT loop killGoal on confirmed redacted-trace failure").toEqual([]);
    expect(restartRes.exitCode, restartRes.message).toBe(0);

    const recOnlyKills: string[] = [];
    const recOnlyRes = await recoverPersistedSlotsOnly({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => t0 + 30 * 60_000,
      env: SECRET_ENV,
      port: {
        prepareRequest: async () => {
          throw new Error("must not prepare");
        },
        submitRequestBody: async () => {
          throw new Error("must not submit");
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async () => ({ ok: true }),
        fetchTerminalObservation: async () => cpTerminalObs as never,
        killGoal: async (gid) => {
          recOnlyKills.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      },
    } as Parameters<typeof recoverPersistedSlotsOnly>[0]);
    expect(recOnlyKills, "recoverPersistedSlotsOnly must NOT loop killGoal on confirmed redacted-trace failure").toEqual(
      [],
    );
    expect(recOnlyRes.exitCode).toBe(0);
  }, 20_000);
});
