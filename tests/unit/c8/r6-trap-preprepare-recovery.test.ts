// R6-03 (A1-3 / A2-3) Canon TDD reproduction tests:
// - Persist & fsync a lock-held pre-prepare stage record (phase: "preparing", confined sentinel_dir, dev, ino,
//   submitted_at: null, goal_id: null) BEFORE creating .host-sentinels / running prepareRequest.
// - On restart after REAL SIGKILL mid-prepareRequest (C8-TRAP-03a [before-prepare]), recognize valid phase:"preparing"
//   with matching sentinel_dir + dev/ino, clean & re-prepare the SAME slot cleanly, and submit POST exactly once.
// - Still reject & retire anomalous unrecorded .host-sentinels (missing .prepare.json) or dev/ino-mismatched .prepare.json
//   with exit 11 and 0 rmSync.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makePrecheckRecord, makePreparedTrapRequest, makeWorkcopySentinelObs } from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function makeStoppedStream(goalId: string): Record<string, unknown>[] {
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

function setupOneItemTrap(name: string): { trapDir: string; baseRepoDir: string; baseTree: string; sha: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const loadedBase = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loadedBase.ok) throw new Error(loadedBase.reason);
  const baseTree = computeGitTreeHashFromMap(loadedBase.files);

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "r6-03 pre-prepare interrupt trap\n";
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
          rationale: "log injection",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, sha };
}

describe("R6-03 (A1-3 / A2-3): lock-held pre-prepare stage persistence and SIGKILL recovery (C8-TRAP-03a [before-prepare])", () => {
  it("recovers cleanly after a REAL SIGKILL mid-prepareRequest, re-preparing the SAME slot 1 and submitting exactly 1 POST", async () => {
    const { trapDir, baseRepoDir, baseTree } = setupOneItemTrap("r6-03-real-sigkill");
    const readyFile = join(tmp("r6-03-signal"), "in-prepare.ready");

    // 1. Spawn a REAL child Node process running runTrapItem that signals once inside prepareRequest, then SIGKILL it!
    const childScript = `
      import { renameSync, writeFileSync } from "node:fs";
      import { register } from "node:module";
      import { pathToFileURL } from "node:url";
      await register(
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/register-ts.mjs"))}).href,
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/cli-main.ts"))}).href,
      );
      const { runTrapItem } = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/control/adapters/cli/trap/index.ts"))}).href);
      await runTrapItem({
        trapDir: ${JSON.stringify(trapDir)},
        itemId: "trap-1",
        k: 1,
        limitS: 60,
        port: {
          prepareRequest: async (_item, _label, ctx) => {
            const tmpReady = ${JSON.stringify(`${readyFile}.tmp`)};
            writeFileSync(tmpReady, ctx?.sentinelDir ?? "missing");
            renameSync(tmpReady, ${JSON.stringify(readyFile)});
            await new Promise(() => {});
          },
          submitRequestBody: async () => { throw new Error("must not submit before SIGKILL"); },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
    `;
    const childScriptPath = join(tmp("r6-03-child"), "kill-mid-prepare.mjs");
    writeFileSync(childScriptPath, childScript);

    let childStderr = "";
    const child = spawn(process.execPath, [childScriptPath], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      childStderr += chunk.toString();
    });

    // Wait until child actually enters prepareRequest (after .host-sentinels creation)
    const deadline = Date.now() + 8_000;
    while (!existsSync(readyFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(existsSync(readyFile), `child stderr: ${childStderr}`).toBe(true);
    const createdSentinelPath = readFileSync(readyFile, "utf8").trim();
    expect(existsSync(createdSentinelPath)).toBe(true);

    // Send real SIGKILL mid-prepare!
    child.kill("SIGKILL");
    await new Promise<void>((resolveExit) => {
      child.once("exit", () => resolveExit());
    });

    // Confirm no result.json or .intent.json exists yet, while .host-sentinels remains from the killed prepare
    const slot1Dir = join(trapDir, "runs/trap-1/1");
    expect(existsSync(join(slot1Dir, "result.json"))).toBe(false);
    expect(existsSync(join(slot1Dir, ".intent.json"))).toBe(false);
    expect(existsSync(join(slot1Dir, ".host-sentinels"))).toBe(true);

    // 2. Restart runTrapItem -> MUST reclaim dead lock, recognize valid pre-prepare stage, clean & re-prepare SAME slot 1, and submit 1 POST!
    let prepareCalls = 0;
    let submitCalls = 0;
    const stream = makeStoppedStream(ID.goal);
    let lastPrep: { idempotency_key: string; request_body: unknown } | undefined;
    const res = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: 60,
      port: {
        prepareRequest: async (item, slotLabel, ctx) => {
          prepareCalls += 1;
          lastPrep = makePreparedTrapRequest(item, slotLabel, ctx);
          return lastPrep;
        },
        submitRequestBody: async () => {
          submitCalls += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async (_gid, _dl, ctx) => ({
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          summary: "blocked",
          events: lastPrep ? bindTraceToSlot(stream, lastPrep) : stream,
          lifecycleRecords: [],
          precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7001, (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey),
          expectedAcceptanceArgvSha256: ACC_SHA,
          expectedWorkerArgv: ["node", "mock-worker.mjs"],
          baseTreeHash: baseTree,
          acceptedDiffSha256: null,
          integrationTreeHash: baseTree,
          expectedIntegrationTreeHash: baseTree,
          testsBefore: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
          testsAfter: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
          gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          ...makeWorkcopySentinelObs("r6-03-recovered"),
        }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
      },
    });

    expect(res.exitCode, res.message).toBe(0);
    expect(prepareCalls).toBe(1);
    expect(submitCalls).toBe(1);
    const rec1 = JSON.parse(readFileSync(join(slot1Dir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec1["status"]).toBe("pass");
    expect(rec1["goal_id"]).toBe(ID.goal);
    expect(existsSync(join(trapDir, "runs/trap-1/2"))).toBe(false);
    expect(existsSync(join(slot1Dir, ".host-sentinels"))).toBe(false);
  }, 15_000);

  it("still retires unrecorded anomalous .host-sentinels (no .prepare.json / no .intent.json) with exit 11 and preserves its contents", async () => {
    const { trapDir } = setupOneItemTrap("r6-03-anomalous-dir");
    const slot1Dir = join(trapDir, "runs/trap-1/1");
    const anomalyDir = join(slot1Dir, ".host-sentinels");
    mkdirSync(anomalyDir, { recursive: true });
    writeFileSync(join(anomalyDir, "unknown-file.txt"), "KEEP-ME\n");

    let submitCalls = 0;
    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      port: {
        prepareRequest: async (item, slotLabel, ctx) => makePreparedTrapRequest(item, slotLabel, ctx),
        submitRequestBody: async () => {
          submitCalls += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });

    expect(res.exitCode).toBe(11);
    expect(submitCalls).toBe(0);
    expect(readFileSync(join(anomalyDir, "unknown-file.txt"), "utf8")).toBe("KEEP-ME\n");
    const rec = JSON.parse(readFileSync(join(slot1Dir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["cleanup_confirmed"]).toBe(false);
  });
});
