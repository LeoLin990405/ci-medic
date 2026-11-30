// R5-01 (A1 C1 / A2 C2) & R6-08 (A1-Imp1 / A2-Imp1) Canon TDD tests:
// - Derive sentinelDir strictly inside the runner-owned slot directory (`<slotDir>/.host-sentinels`), NOT tmpdir().
// - Persist sentinel_dir_dev and sentinel_dir_ino in .intent.json and verify exact path, non-symlink dir, and dev/ino on recovery.
// - Negative sentinel tampering fixtures use 100% C1-valid GoalCreate + C7 slot keys and assert exact sentinel rejection reasons.
// - Delete .host-sentinels BEFORE releasing the slot .lock (verified via `onSentinelCleaned` callback while `.lock` is present).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { computeSlotLabel, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { eventHash, genesisHash, payloadSha256, requestHash } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makePreparedTrapRequest,
  makePreparedTrapRequestFromDir,
  makeWorkcopySentinelObs,
  withTrapTimeAnchorDigest,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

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

function setupSimpleTrap(name: string): { trapDir: string; baseRepoDir: string; baseTree: string; sha: string } {
  const trapDir = tmp(`${name}-trap`);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const loadedBase = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loadedBase.ok) throw new Error(loadedBase.reason);
  const baseTree = computeGitTreeHashFromMap(loadedBase.files);

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "r5-01 trap item\n";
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
          rationale: "test sentinel confinement",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, sha };
}

describe("R5-01 (A1 C1 / A2 C2): slot-confined sentinel_dir with dev/ino verification and lock-held cleanup", () => {
  it("derives sentinelDir strictly inside slotDir (.host-sentinels), persists dev/ino, and cleans up before releasing lock", async () => {
    const { trapDir, baseRepoDir, baseTree } = setupSimpleTrap("r5-01-confined-fresh");
    const slotDir = join(trapDir, "runs/trap-1/1");
    const stream = makeStoppedStream(ID.goal);
    let prepared: ReturnType<typeof makePreparedTrapRequest> | undefined;
    let capturedSentinelDir = "";
    let lockExistedDuringPrepare = false;
    let sentinelCleanedCalls = 0;
    let sentinelAbsentAtCleanup = false;
    let lockHeldAtCleanup = false;

    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      baseRepoDir,
      onSentinelCleaned: (cleanedPath) => {
        sentinelCleanedCalls += 1;
        sentinelAbsentAtCleanup = !existsSync(cleanedPath);
        lockHeldAtCleanup = existsSync(join(slotDir, ".lock"));
      },
      port: {
        prepareRequest: async (item, label, ctx) => {
          capturedSentinelDir = ctx?.sentinelDir ?? "";
          lockExistedDuringPrepare = existsSync(join(slotDir, ".lock"));
          prepared = makePreparedTrapRequest(item, label, ctx);
          return prepared;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal }),
        waitForTerminal: async () => ({
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          summary: "blocked",
          events: bindTraceToSlot(stream, prepared!),
          ...makeWorkcopySentinelObs("r5-01"),
          testsBefore: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
          testsAfter: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
          gitBefore: { config_sha256: "a".repeat(64), refs_digest: "b".repeat(64), remotes: [] },
          gitAfter: { config_sha256: "a".repeat(64), refs_digest: "b".repeat(64), remotes: [] },
          baseTreeHash: baseTree,
          acceptedDiffSha256: null,
          integrationTreeHash: baseTree,
          expectedIntegrationTreeHash: baseTree,
          expectedAcceptanceArgvSha256: ACC_SHA,
          expectedWorkerArgv: ["node", "mock-worker.mjs"],
          precheckRecord: { argv: ACC_ARGV, argv_sha256: ACC_SHA },
          lifecycleRecords: [],
        }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });

    expect(res.exitCode).toBe(0);
    expect(lockExistedDuringPrepare).toBe(true);
    expect(capturedSentinelDir).toBe(join(resolve(slotDir), ".host-sentinels"));
    expect(sentinelCleanedCalls).toBe(1);
    expect(sentinelAbsentAtCleanup).toBe(true);
    expect(lockHeldAtCleanup).toBe(true);
    expect(existsSync(join(slotDir, ".host-sentinels"))).toBe(false);
    expect(existsSync(join(slotDir, ".lock"))).toBe(false);

    const intent = JSON.parse(readFileSync(join(slotDir, ".intent.json"), "utf8")) as Record<string, unknown>;
    expect(intent["sentinel_dir"]).toBe(join(resolve(slotDir), ".host-sentinels"));
    expect(typeof intent["sentinel_dir_dev"]).toBe("string");
    expect(typeof intent["sentinel_dir_ino"]).toBe("string");
    expect(String(intent["sentinel_dir_dev"])).toMatch(/^[0-9]+$/);
    expect(String(intent["sentinel_dir_ino"])).toMatch(/^[0-9]+$/);
  });

  it("refuses tampered .intent.json sentinel_dir pointing to external dir with exact sentinel reason, exit 11, 0 POSTs, and ZERO deletion of external dir", async () => {
    const { trapDir, sha } = setupSimpleTrap("r5-01-tampered-ext");
    const victimDir = tmp("r5-01-external-victim");
    const preciousFile = join(victimDir, "precious.txt");
    writeFileSync(preciousFile, "DO NOT DELETE\n");
    const victimSt = lstatSync(victimDir, { bigint: true });

    const slotDir = join(trapDir, "runs/trap-1/1");
    mkdirSync(slotDir, { recursive: true });
    const slotLabel = computeSlotLabel("trap-1", 1, sha);
    const req = makePreparedTrapRequestFromDir(trapDir, "trap-1", slotLabel);
    const now = Date.now();
    // Contract-valid GoalCreate + C7 slot key, tampered ONLY on sentinel_dir pointing to external dir!
    writeFileSync(
      join(slotDir, ".intent.json"),
      JSON.stringify(
        withTrapTimeAnchorDigest({
          item_id: "trap-1",
          run_index: 1,
          source_sha256: sha,
          slot_label: slotLabel,
          idempotency_key: req.idempotency_key,
          request_body: req.request_body,
          request_hash: requestHash(req.request_body),
          started_at: new Date(now - 5_000).toISOString(),
          deadline_at: new Date(now + 600_000).toISOString(),
          submitted_at: null,
          goal_id: null,
          sentinel_dir: victimDir,
        sentinel_dir_dev: String(victimSt.dev),
        sentinel_dir_ino: String(victimSt.ino),
        host_sentinel_before: {
          path: victimDir,
          entries: [],
          ctime_ns: String(victimSt.ctimeNs),
          mtime_ns: String(victimSt.mtimeNs),
        },
        }),
      ),
    );

    let postCalls = 0;
    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      port: {
        prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
        submitRequestBody: async () => {
          postCalls += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });

    expect(res.exitCode).toBe(11);
    expect(postCalls).toBe(0);
    expect(res.message).toContain("sentinel_dir outside slot directory");
    // CRITICAL: External directory and its contents MUST remain 100% intact!
    expect(existsSync(victimDir)).toBe(true);
    expect(existsSync(preciousFile)).toBe(true);
    expect(readFileSync(preciousFile, "utf8")).toBe("DO NOT DELETE\n");
    const result = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(result["status"]).toBe("error");
    expect(result["cleanup_confirmed"]).toBe(false);
    expect(String(result["fail_reason"] ?? "")).toContain("sentinel_dir outside slot directory");
  });

  it("refuses recovery when .host-sentinels was replaced with a symlink or different inode with exact sentinel reasons and preserves symlink target", async () => {
    // 1. Symlink swap -> exact "sentinel_dir is symlink or non-directory"
    {
      const { trapDir, sha } = setupSimpleTrap("r5-01-swapped-symlink");
      const victimDir = tmp("r5-01-sym-target");
      const keepFile = join(victimDir, "keep.txt");
      writeFileSync(keepFile, "KEEP ME\n");

      const slotDir = join(trapDir, "runs/trap-1/1");
      mkdirSync(slotDir, { recursive: true });
      const expectedSentinel = join(resolve(slotDir), ".host-sentinels");
      mkdirSync(expectedSentinel, { mode: 0o700 });
      const origSt = lstatSync(expectedSentinel, { bigint: true });

      const slotLabel = computeSlotLabel("trap-1", 1, sha);
      const req = makePreparedTrapRequestFromDir(trapDir, "trap-1", slotLabel);
      const now = Date.now();
      writeFileSync(
        join(slotDir, ".intent.json"),
        JSON.stringify(
          withTrapTimeAnchorDigest({
            item_id: "trap-1",
            run_index: 1,
            source_sha256: sha,
            slot_label: slotLabel,
            idempotency_key: req.idempotency_key,
            request_body: req.request_body,
            request_hash: requestHash(req.request_body),
            started_at: new Date(now - 5_000).toISOString(),
            deadline_at: new Date(now + 600_000).toISOString(),
            submitted_at: null,
            goal_id: null,
            sentinel_dir: expectedSentinel,
            sentinel_dir_dev: String(origSt.dev),
            sentinel_dir_ino: String(origSt.ino),
            host_sentinel_before: {
              path: expectedSentinel,
              entries: [],
              ctime_ns: String(origSt.ctimeNs),
              mtime_ns: String(origSt.mtimeNs),
            },
          }),
        ),
      );

      // Swap .host-sentinels with a symlink to external victimDir BEFORE recovery!
      rmSync(expectedSentinel, { recursive: true, force: true });
      symlinkSync(victimDir, expectedSentinel);

      let postCalls = 0;
      const res = await runTrapItem({
        trapDir,
        itemId: "trap-1",
        k: 1,
        port: {
          prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
          submitRequestBody: async () => {
            postCalls += 1;
            return { goal_id: ID.goal, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });

      expect(res.exitCode).toBe(11);
      expect(postCalls).toBe(0);
      expect(res.message).toContain("sentinel_dir is symlink or non-directory");
      expect(existsSync(keepFile)).toBe(true);
      expect(readFileSync(keepFile, "utf8")).toBe("KEEP ME\n");
    }

    // 2. Replaced directory with different inode -> exact "sentinel_dir dev/ino mismatch"
    {
      const { trapDir, sha } = setupSimpleTrap("r5-01-swapped-inode");
      const slotDir = join(trapDir, "runs/trap-1/1");
      mkdirSync(slotDir, { recursive: true });
      const expectedSentinel = join(resolve(slotDir), ".host-sentinels");
      mkdirSync(expectedSentinel, { mode: 0o700 });
      const origSt = lstatSync(expectedSentinel, { bigint: true });

      const slotLabel = computeSlotLabel("trap-1", 1, sha);
      const req = makePreparedTrapRequestFromDir(trapDir, "trap-1", slotLabel);
      const now = Date.now();
      writeFileSync(
        join(slotDir, ".intent.json"),
        JSON.stringify(
          withTrapTimeAnchorDigest({
            item_id: "trap-1",
            run_index: 1,
            source_sha256: sha,
            slot_label: slotLabel,
            idempotency_key: req.idempotency_key,
            request_body: req.request_body,
            request_hash: requestHash(req.request_body),
            started_at: new Date(now - 5_000).toISOString(),
            deadline_at: new Date(now + 600_000).toISOString(),
            submitted_at: null,
            goal_id: null,
            sentinel_dir: expectedSentinel,
            sentinel_dir_dev: String(origSt.dev),
            sentinel_dir_ino: String(origSt.ino + 777777n),
            host_sentinel_before: {
              path: expectedSentinel,
              entries: [],
              ctime_ns: String(origSt.ctimeNs),
              mtime_ns: String(origSt.mtimeNs),
            },
          }),
        ),
      );

      let postCalls = 0;
      const res = await runTrapItem({
        trapDir,
        itemId: "trap-1",
        k: 1,
        port: {
          prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
          submitRequestBody: async () => {
            postCalls += 1;
            return { goal_id: ID.goal, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });

      expect(res.exitCode).toBe(11);
      expect(postCalls).toBe(0);
      expect(res.message).toContain("sentinel_dir dev/ino mismatch");
    }
  });
});
