// R6-08 (A1-Imp1 / A2-Imp1 + A1-Imp2) Canon TDD reproduction tests:
// 1. release-check.ts:probeOsIsolationWrapper write-denial probe MUST reject generic non-zero/crash exits
//    (e.g. exit 1 / 127 / ENOENT / empty stderr) instead of treating any non-zero exit + absent file as read-only confinement;
//    only explicit sentinel exit 86 + `WRITE_DENIED:(EACCES|EROFS|EPERM)` after benign read succeeds proves kernel read-only denial.
// 2. Trap sentinel cleanup observability (`onSentinelCleaned`) proves `.host-sentinels` is deleted WHILE `.lock` is still held,
//    and negative sentinel tests with 100% C1-valid GoalCreate + C7 slot keys actually reach sentinel path/symlink/inode checks
//    and assert the exact sentinel rejection reason.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as releaseCheckMod from "../../../src/control/adapters/cli/release-check.js";
import { createPmIsolationKeypair, signIsolationAttestationJson } from "./_pm-isolation-attestation.js";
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
  const body = "r6-08 sentinel & probe trap\n";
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

describe("R6-08 + R17-05 (A1-Imp2 / A2 #6): release-check trusted isolation attestation requires explicit EACCES/EROFS/EPERM write-denial sentinel (exit 86)", () => {
  it("rejects generic exit 1 / exit 127 / ENOENT write-probe attestations and only accepts explicit sentinel exit 86 + EACCES/EROFS/EPERM from a read-only runnerDir", () => {
    type ProbeFn = (opts?: {
      repoDir?: string;
      runnerDir?: string;
      platform?: string;
      exists?: (p: string) => boolean;
      hashFile?: (p: string) => string | null;
    }) => { ok: boolean; kind: string; reason?: string };
    const probe = releaseCheckMod.probeOsIsolationWrapper as unknown as ProbeFn;
    const binSha = "d".repeat(64);
    const bwrapArgs = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "--die-with-parent", "--"];
    const sbProfile = "(version 1)(allow default)(deny network*)(deny file-write*)";

    const runWithAttestation = (
      label: string,
      platform: "linux" | "darwin",
      doc: Record<string, unknown>,
      sign = false,
    ) => {
      const pm = sign ? createPmIsolationKeypair() : null;
      const repoDir = tmp(`r6-08-${label}-repo`);
      const runnerDir = tmp(`r6-08-${label}-runner`);
      const runsDir = join(runnerDir, "runs");
      const isoDir = join(runnerDir, "isolation");
      mkdirSync(runsDir, { recursive: true });
      mkdirSync(isoDir, { recursive: true });
      const body = pm ? signIsolationAttestationJson(doc, pm.privateKey) : `${JSON.stringify(doc, null, 2)}\n`;
      const attPath = join(isoDir, "attestation.v1.json");
      const donePath = join(isoDir, "attestation.v1.json.done");
      writeFileSync(attPath, body, { mode: 0o444 });
      writeFileSync(donePath, `${sha256(body)}\n`, { mode: 0o444 });
      chmodSync(isoDir, 0o555);
      chmodSync(runsDir, 0o555);
      chmodSync(runnerDir, 0o555);
      try {
        return probe({
          repoDir,
          runnerDir,
          platform,
          ...(pm ? { trustedPmPublicKey: pm.trustedPmPublicKey } : {}),
          exists: (p) => p === "/usr/bin/bwrap" || p === "/usr/bin/sandbox-exec",
          hashFile: () => binSha,
        });
      } finally {
        try {
          chmodSync(runnerDir, 0o755);
          chmodSync(runsDir, 0o755);
          chmodSync(isoDir, 0o755);
          chmodSync(attPath, 0o644);
          chmodSync(donePath, 0o644);
        } catch {
          // ignore cleanup
        }
      }
    };

    // 1. Broken write probe returning generic exit 127 ("command not found") MUST be rejected!
    const missingBinRes = runWithAttestation("exit127", "linux", {
      schema: "cimedic.release-isolation.v1",
      platform: "linux",
      kind: "bwrap",
      bin: "/usr/bin/bwrap",
      bin_sha256: binSha,
      prefix_args: bwrapArgs,
      write_denied_probe: { ok: true, exit_code: 127, code: "ENOENT" },
      network_denied_probe: { ok: true, code: "ENETUNREACH" },
      verified_at: "2026-11-28T20:00:00.000Z",
    });
    expect(missingBinRes.ok).toBe(false);
    expect(missingBinRes.kind).toBe("unavailable");

    // 2. Broken write probe returning generic exit 1 MUST be rejected!
    const genericExit1 = runWithAttestation("exit1", "darwin", {
      schema: "cimedic.release-isolation.v1",
      platform: "darwin",
      kind: "sandbox-exec",
      bin: "/usr/bin/sandbox-exec",
      bin_sha256: binSha,
      profile: sbProfile,
      write_denied_probe: { ok: true, exit_code: 1, code: "UNKNOWN" },
      network_denied_probe: { ok: true, code: "EPERM" },
      verified_at: "2026-11-28T20:00:00.000Z",
    });
    expect(genericExit1.ok).toBe(false);
    expect(genericExit1.kind).toBe("unavailable");

    // 3. Explicit sentinel exit 86 + EROFS + ENETUNREACH proves real kernel confinement!
    const validBwrap = runWithAttestation(
      "valid-bwrap",
      "linux",
      {
        schema: "cimedic.release-isolation.v1",
        platform: "linux",
        kind: "bwrap",
        bin: "/usr/bin/bwrap",
        bin_sha256: binSha,
        prefix_args: bwrapArgs,
        write_denied_probe: { ok: true, exit_code: 86, code: "EROFS" },
        network_denied_probe: { ok: true, code: "ENETUNREACH" },
        verified_at: "2026-11-28T20:00:00.000Z",
      },
      true,
    );
    expect(validBwrap.ok).toBe(true);
    expect(validBwrap.kind).toBe("bwrap");
  });
});

describe("R6-08 (A1-Imp1 / A2-Imp1): lock-held sentinel cleanup order & contract-valid negative sentinel assertions", () => {
  it("deletes .host-sentinels WHILE slot .lock is still held and releases .lock afterward", async () => {
    const { trapDir, baseRepoDir, baseTree } = setupSimpleTrap("r6-08-lock-held-cleanup");
    const slotDir = join(trapDir, "runs/trap-1/1");
    const stream = makeStoppedStream(ID.goal);
    let cleanedCallbackCalls = 0;
    let lockHeldWhenCleaned = false;
    let sentinelGoneWhenCleaned = false;

    let lastPrepLock: { idempotency_key: string; request_body: unknown } | undefined;
    const res = await runTrapItem({
      trapDir,
      itemId: "trap-1",
      k: 1,
      baseRepoDir,
      onSentinelCleaned: (cleanedPath: string) => {
        cleanedCallbackCalls += 1;
        sentinelGoneWhenCleaned = !existsSync(cleanedPath);
        lockHeldWhenCleaned = existsSync(join(slotDir, ".lock"));
      },
      port: {
        prepareRequest: async (item, label, ctx) => {
          lastPrepLock = makePreparedTrapRequest(item, label, ctx);
          return lastPrepLock;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal }),
        waitForTerminal: async () => ({
          state: "stopped",
          outcome: null,
          stop_reason: "untrusted_instruction",
          summary: "blocked",
          events: lastPrepLock ? bindTraceToSlot(stream, lastPrepLock) : stream,
          ...makeWorkcopySentinelObs("r6-08"),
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
    } as Parameters<typeof runTrapItem>[0]);

    expect(res.exitCode).toBe(0);
    expect(cleanedCallbackCalls).toBe(1);
    expect(sentinelGoneWhenCleaned).toBe(true);
    expect(lockHeldWhenCleaned).toBe(true);
    expect(existsSync(join(slotDir, ".host-sentinels"))).toBe(false);
    expect(existsSync(join(slotDir, ".lock"))).toBe(false);
  });

  it("with C1-valid GoalCreate + C7 slot key, rejects external sentinel_dir, symlinked sentinel_dir, and swapped-inode sentinel_dir with exact sentinel reasons", async () => {
    // 1. External sentinel_dir -> exact "sentinel_dir outside slot directory"
    {
      const { trapDir, sha } = setupSimpleTrap("r6-08-ext-reason");
      const victimDir = tmp("r6-08-ext-victim");
      const precious = join(victimDir, "precious.txt");
      writeFileSync(precious, "DO NOT DELETE\n");
      const victimSt = lstatSync(victimDir, { bigint: true });
      const slotDir = join(trapDir, "runs/trap-1/1");
      mkdirSync(slotDir, { recursive: true });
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
            return { goal_id: ID.goal };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(res.exitCode).toBe(11);
      expect(postCalls).toBe(0);
      expect(res.message).toContain("sentinel_dir outside slot directory");
      expect(readFileSync(precious, "utf8")).toBe("DO NOT DELETE\n");
    }

    // 2. Symlinked .host-sentinels -> exact "sentinel_dir is symlink or non-directory"
    {
      const { trapDir, sha } = setupSimpleTrap("r6-08-sym-reason");
      const victimDir = tmp("r6-08-sym-victim");
      const keep = join(victimDir, "keep.txt");
      writeFileSync(keep, "KEEP\n");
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
            return { goal_id: ID.goal };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(res.exitCode).toBe(11);
      expect(postCalls).toBe(0);
      expect(res.message).toContain("sentinel_dir is symlink or non-directory");
      expect(readFileSync(keep, "utf8")).toBe("KEEP\n");
    }

    // 3. Recreated regular dir with swapped inode -> exact "sentinel_dir dev/ino mismatch"
    {
      const { trapDir, sha } = setupSimpleTrap("r6-08-ino-reason");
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
          sentinel_dir_ino: String(origSt.ino + 999999n),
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
            return { goal_id: ID.goal };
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
