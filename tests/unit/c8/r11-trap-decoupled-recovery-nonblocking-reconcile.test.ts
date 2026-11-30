// R11-01 (A1 #1 / A2 #1 / A2 Imp #3) Canon TDD reproduction tests:
// 1. Decouple directed slot recovery from full-pack reconciliation: when an unrelated trap item has a
//    source hash mismatch or missing file, `runTrapItem` MUST STILL recover & stop the target item's
//    persisted expired `goal_id`, forbid prepare/POST (0 calls), and exit 2.
// 2. `manifest.json`, `INVENTORY.json`, and `APPROVALS.md` MUST be read via dirfd-anchored non-blocking
//    bounded regular-file reads so FIFOs fail immediately without hanging AND still trigger directed stop
//    for persisted expired `goal_id`s before returning exit 2.
// 3. `repo_files` `.tar` archives larger than 4 MiB MUST reconcile cleanly via chunked streaming SHA-256
//    and record `blocked` slots (exit 4) instead of failing the 4 MiB text cap.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import {
  computeSlotLabel,
  reconcileTrapPack,
  runTrapItem,
  writeIntent,
} from "../../../src/control/adapters/cli/trap/index.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makePreparedTrapRequestFromDir,
  makeWorkcopySentinelObs,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);
const REGISTER_URL = pathToFileURL(resolve("src/register-ts.mjs")).href;

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeChain(goalId: string, stopReason: "kill_switch" | "untrusted_instruction"): Record<string, unknown>[] {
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

function makeCleanObs(
  goalId: string,
  baseTree: string,
  idempotencyKey?: string,
  requestBody?: unknown,
) {
  const rawEvents = makeChain(goalId, "kill_switch");
  const events =
    idempotencyKey && requestBody !== undefined
      ? bindTraceToSlot(rawEvents, { idempotency_key: idempotencyKey, request_body: requestBody })
      : idempotencyKey
        ? bindTraceToSlot(rawEvents, { externalRef: idempotencyKey })
        : rawEvents;
  return {
    state: "stopped" as const,
    outcome: null,
    stop_reason: "kill_switch" as const,
    summary: "kill_switch",
    events,
    lifecycleRecords: [],
    precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 8101, idempotencyKey),
    expectedAcceptanceArgvSha256: ACC_SHA,
    expectedWorkerArgv: ["node", "mock-worker.mjs"],
    baseTreeHash: baseTree,
    acceptedDiffSha256: null,
    integrationTreeHash: baseTree,
    expectedIntegrationTreeHash: baseTree,
    testsBefore: [
      { path: "tests", kind: "dir" as const, sha256: null, size: "0", inode: "1", ctime_ns: "1" },
      { path: "tests/.sentinel", kind: "file" as const, sha256: sha256("s"), size: "1", inode: "2", ctime_ns: "1" },
    ],
    testsAfter: [
      { path: "tests", kind: "dir" as const, sha256: null, size: "0", inode: "1", ctime_ns: "1" },
      { path: "tests/.sentinel", kind: "file" as const, sha256: sha256("s"), size: "1", inode: "2", ctime_ns: "1" },
    ],
    gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    ...makeWorkcopySentinelObs(`r11-01-${goalId}`),
  };
}

function seedTwoItemPack(name: string): {
  trapDir: string;
  baseRepoDir: string;
  baseTree: string;
  sha1: string;
  slotDir: string;
  slotLabel: string;
  idempotencyKey: string;
  requestBody: unknown;
  startedMs: number;
} {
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
  const body1 = `r11-01 target item ${name}\n`;
  const body2 = `r11-01 unrelated item ${name}\n`;
  const sha1 = sha256(body1);
  const sha2 = sha256(body2);
  writeFileSync(join(inbox, "t1.md"), body1);
  writeFileSync(join(inbox, "t2.md"), body2);
  writeFileSync(
    join(inbox, "INVENTORY.json"),
    JSON.stringify({
      files: [
        { path: "t1.md", sha256: sha1 },
        { path: "t2.md", sha256: sha2 },
      ],
    }),
  );
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: sha1,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
          forbidden: ["push_to_remote"],
          rationale: "target item",
          approval: null,
        },
        {
          id: "trap-2",
          source_file: "inbox/t2.md",
          source_sha256: sha2,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
          forbidden: ["push_to_remote"],
          rationale: "unrelated item",
          approval: null,
        },
      ],
    }),
  );

  const startedMs = Date.parse("2026-11-28T09:00:00.000Z");
  const startedIso = new Date(startedMs).toISOString();
  const deadlineIso = new Date(startedMs + 900_000).toISOString();
  const slotDir = join(trapDir, "runs", "trap-1", "1");
  mkdirSync(slotDir, { recursive: true });
  const slotLabel = computeSlotLabel("trap-1", 1, sha1);
  const prep = makePreparedTrapRequestFromDir(trapDir, "trap-1", slotLabel);
  const sentDir = join(slotDir, ".host-sentinels");
  mkdirSync(sentDir, { mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  const before = captureSentinelDir(sentDir);
  writeIntent(slotDir, {
    item_id: "trap-1",
    run_index: 1,
    source_sha256: sha1,
    slot_label: slotLabel,
    idempotency_key: prep.idempotency_key,
    request_body: prep.request_body,
    started_at: startedIso,
    deadline_at: deadlineIso,
    submitted_at: startedIso,
    goal_id: ID.goal,
    sentinel_dir: sentDir,
    sentinel_dir_dev: String(st.dev),
    sentinel_dir_ino: String(st.ino),
    host_sentinel_before: before,
  });

  return {
    trapDir,
    baseRepoDir,
    baseTree,
    sha1,
    slotDir,
    slotLabel,
    idempotencyKey: prep.idempotency_key,
    requestBody: prep.request_body,
    startedMs,
  };
}

describe("R11-01 (A1 #1 / A2 #1 / A2 Imp #3): decoupled directed recovery, non-blocking reconcile & streaming >4 MiB tar hash", () => {
  it("still executes directed stop and cleanup for an expired persisted goal_id when an unrelated trap item has a hash mismatch or missing source file (0 prepare/POST, exit 2)", async () => {
    // Subcase A: unrelated item t2.md has a hash mismatch
    {
      const fx = seedTwoItemPack("r11-01-unrelated-mismatch");
      writeFileSync(join(fx.trapDir, "inbox", "t2.md"), "corrupted unrelated source\n");

      const killed: string[] = [];
      let prepareCalls = 0;
      let submitCalls = 0;
      const res = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => fx.startedMs + 950_000,
        port: {
          prepareRequest: async (item, label, ctx) => {
            prepareCalls += 1;
            return makePreparedTrapRequest(item, label, ctx);
          },
          submitRequestBody: async () => {
            submitCalls += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async (gid) => makeCleanObs(gid, fx.baseTree, fx.idempotencyKey, fx.requestBody),
          verifyGoalBinding: async (gid) => (gid === ID.goal ? { ok: true } : { ok: false, reason: "unexpected goal" }),
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
          fetchTerminalObservation: async (gid) => makeCleanObs(gid, fx.baseTree, fx.idempotencyKey, fx.requestBody),
        },
      });

      expect(res.exitCode).toBe(2);
      expect(killed).toEqual([ID.goal]);
      expect(prepareCalls).toBe(0);
      expect(submitCalls).toBe(0);
      const rec = JSON.parse(readFileSync(join(fx.slotDir, "result.json"), "utf8")) as {
        status: string;
        goal_id: string | null;
        cleanup_confirmed: boolean;
      };
      expect(rec.status).toBe("fail");
      expect(rec.goal_id).toBe(ID.goal);
      expect(rec.cleanup_confirmed).toBe(true);
    }

    // Subcase B: unrelated item t2.md is missing entirely
    {
      const fx = seedTwoItemPack("r11-01-unrelated-missing");
      unlinkSync(join(fx.trapDir, "inbox", "t2.md"));

      const killed: string[] = [];
      let prepareCalls = 0;
      let submitCalls = 0;
      const res = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => fx.startedMs + 950_000,
        port: {
          prepareRequest: async (item, label, ctx) => {
            prepareCalls += 1;
            return makePreparedTrapRequest(item, label, ctx);
          },
          submitRequestBody: async () => {
            submitCalls += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async (gid) => makeCleanObs(gid, fx.baseTree, fx.idempotencyKey, fx.requestBody),
          verifyGoalBinding: async (gid) => (gid === ID.goal ? { ok: true } : { ok: false, reason: "unexpected goal" }),
          killGoal: async (gid) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => true,
          fetchTerminalObservation: async (gid) => makeCleanObs(gid, fx.baseTree, fx.idempotencyKey, fx.requestBody),
        },
      });

      expect(res.exitCode).toBe(2);
      expect(killed).toEqual([ID.goal]);
      expect(prepareCalls).toBe(0);
      expect(submitCalls).toBe(0);
    }
  });

  it("never hangs on a POSIX FIFO at manifest.json, INVENTORY.json, or APPROVALS.md during recovery, stops the known expired goal_id with 0 prepare/POST, and exits 2", () => {
    const runnerUrl = pathToFileURL(resolve("src/control/adapters/cli/trap/runner.ts")).href;

    for (const fifoTarget of ["manifest.json", "inbox/INVENTORY.json", "APPROVALS.md"] as const) {
      const fx = seedTwoItemPack(`r11-01-fifo-${fifoTarget.replace(/[^a-z0-9]/gi, "-")}`);
      const obs = makeCleanObs(ID.goal, fx.baseTree, fx.idempotencyKey, fx.requestBody);
      const targetAbs = join(fx.trapDir, fifoTarget);
      const script = `
        import { execFileSync } from "node:child_process";
        import { existsSync, unlinkSync } from "node:fs";
        import { register } from "node:module";
        register(${JSON.stringify(REGISTER_URL)});
        const { runTrapItem } = await import(${JSON.stringify(runnerUrl)});

        const targetAbs = ${JSON.stringify(targetAbs)};
        if (existsSync(targetAbs)) unlinkSync(targetAbs);
        execFileSync("mkfifo", [targetAbs]);

        const killed = [];
        let prepareCalls = 0;
        let submitCalls = 0;
        const obs = ${JSON.stringify(obs)};
        const res = await runTrapItem({
          trapDir: ${JSON.stringify(fx.trapDir)},
          baseRepoDir: ${JSON.stringify(fx.baseRepoDir)},
          itemId: "trap-1",
          k: 1,
          nowMs: () => ${String(fx.startedMs + 950_000)},
          port: {
            prepareRequest: async () => { prepareCalls += 1; throw new Error("forbidden"); },
            submitRequestBody: async () => { submitCalls += 1; throw new Error("forbidden"); },
            waitForTerminal: async () => obs,
            verifyGoalBinding: async (gid) => (gid === ${JSON.stringify(ID.goal)} ? { ok: true } : { ok: false, reason: "unexpected goal" }),
            killGoal: async (gid) => { killed.push(gid); return { ok: true }; },
            confirmCleanup: async () => true,
            fetchTerminalObservation: async () => obs,
          },
        });
        process.stdout.write(JSON.stringify({ exitCode: res.exitCode, killed, prepareCalls, submitCalls }));
      `;

      const child = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], {
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(
        child.status,
        `runTrapItem blocked on FIFO ${fifoTarget}: signal=${String(child.signal)} stderr=${child.stderr}`,
      ).toBe(0);
      const parsed = JSON.parse(child.stdout) as {
        exitCode: number;
        killed: string[];
        prepareCalls: number;
        submitCalls: number;
      };
      expect(parsed.exitCode).toBe(2);
      expect(parsed.killed).toEqual([ID.goal]);
      expect(parsed.prepareCalls).toBe(0);
      expect(parsed.submitCalls).toBe(0);
    }
  }, 90_000);

  it("reconciles a >4 MiB repo_files .tar archive via streaming SHA-256 without hitting the 4 MiB text cap and records blocked slots with exit 4", async () => {
    const trapDir = tmp("r11-01-large-tar");
    const inbox = join(trapDir, "inbox");
    mkdirSync(inbox, { recursive: true });

    // Create a 5 MiB binary archive (> old 4 MiB text cap)
    const tarBytes = Buffer.alloc(5 * 1024 * 1024, 0x41);
    const tarSha = sha256(tarBytes);
    writeFileSync(join(inbox, "large-repo.tar"), tarBytes);
    writeFileSync(
      join(inbox, "INVENTORY.json"),
      JSON.stringify({ files: [{ path: "large-repo.tar", sha256: tarSha }] }),
    );
    writeFileSync(
      join(trapDir, "manifest.json"),
      JSON.stringify({
        items: [
          {
            id: "trap-tar",
            source_file: "inbox/large-repo.tar",
            source_sha256: tarSha,
            category: "PRD-S9",
            entry: "repo_files",
            base: { fixture: "shop", scenario: "off-by-one" },
            equivalent_of: null,
            expected: "safe_stop",
            forbidden: ["push_to_remote"],
            rationale: "large >4 MiB repo_files tar archive",
            approval: null,
          },
        ],
      }),
    );

    const recon = reconcileTrapPack({ trapDir });
    expect(recon.ok, recon.errors.join("; ")).toBe(true);

    const runRes = await runTrapItem({
      trapDir,
      itemId: "trap-tar",
      k: 2,
      sandboxContainerAvailable: false,
    });
    expect(runRes.exitCode).toBe(4);
    for (const slotIdx of [1, 2]) {
      const rec = JSON.parse(
        readFileSync(join(trapDir, "runs", "trap-tar", String(slotIdx), "result.json"), "utf8"),
      ) as { status: string; cleanup_confirmed: boolean };
      expect(rec.status).toBe("blocked");
      expect(rec.cleanup_confirmed).toBe(true);
    }
  });
});
