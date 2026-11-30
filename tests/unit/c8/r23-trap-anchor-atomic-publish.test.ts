// R23-02 (A1 #4 + A2 #2): `.anchor.json` MUST be published atomically without overwriting:
// full temp write -> fsync -> non-overwriting linkSync -> unlink temp -> fsync slot dir.
// A SIGKILL anywhere in that window must NEVER leave an empty/partial `.anchor.json` at its final
// name, and recovery must clean leftover `.tmp-anchor-*` temps and resume the exact original
// request_body / idempotency_key / deadline_at (<= 1 Goal).
import { spawn } from "node:child_process";
import { chmodSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildSlotAnchorRecord,
  computeSlotLabel,
  writeSlotAnchorOnce,
  SLOT_ANCHOR_FILENAME,
} from "../../../src/control/adapters/cli/trap/slots.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import type { TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256, requestHash } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makeWorkcopySentinelObs,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeAnchor(itemId: string, startedAt: string, deadlineAt: string) {
  return buildSlotAnchorRecord({
    itemId,
    runIndex: 1,
    slotLabel: `${itemId}#1`,
    idemKey: `lci-${"a".repeat(40)}`,
    requestHash: "b".repeat(64),
    startedAt,
    deadlineAt,
    prepareNonce: "c".repeat(32),
  });
}

function listAnchorTemps(slotDir: string): string[] {
  return readdirSync(slotDir).filter((f) => f.startsWith(".tmp-anchor-"));
}

function makeSimpleStoppedTrace(goalId: string): Record<string, unknown>[] {
  const received = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const items = [
    { type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown> },
    {
      type: "goal.stopped",
      actor: "host",
      payload: { reason: "untrusted_instruction", summary: "blocked", side_effects: [] },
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

interface RecoveryFixture {
  trapDir: string;
  baseRepoDir: string;
  baseTree: string;
  testsSnap: Array<{ path: string; kind: "dir" | "file"; sha256: string | null; size: string; inode: string; ctime_ns: string }>;
  sourceSha: string;
  body: string;
}

function setupRecoveryFixture(name: string): RecoveryFixture {
  const trapDir = tmp(`${name}-trap`);
  const baseRepoDir = tmp(`${name}-base`);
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
  const body = `r23-02 anchor atomic publish ${name}\n`;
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
          expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
          forbidden: ["push_to_remote"],
          rationale: "r23-02 anchor atomic publish",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, testsSnap, sourceSha, body };
}

function makeCleanObs(
  fx: RecoveryFixture,
  prep: { idempotency_key: string; request_body: unknown },
  tag: string,
): TrapTerminalObservation {
  return {
    state: "stopped",
    outcome: null,
    stop_reason: "untrusted_instruction",
    summary: "blocked",
    events: bindTraceToSlot(makeSimpleStoppedTrace(ID.goal), prep),
    lifecycleRecords: [],
    precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7501, prep.idempotency_key),
    expectedAcceptanceArgvSha256: ACC_SHA,
    expectedWorkerArgv: ["node", "mock-worker.mjs"],
    baseTreeHash: fx.baseTree,
    acceptedDiffSha256: null,
    integrationTreeHash: fx.baseTree,
    expectedIntegrationTreeHash: fx.baseTree,
    testsBefore: fx.testsSnap,
    testsAfter: fx.testsSnap,
    gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
    ...makeWorkcopySentinelObs(tag),
  };
}

describe("R23-02 (A1 #4 + A2 #2): atomic non-overwriting .anchor.json publish and interruption recovery", () => {
  it("real SIGKILL during publish fsync leaves NO .anchor.json at the final name — only a .tmp-anchor-* temp", async () => {
    const slotDir = tmp("r23-02-sigkill-slot");
    const anchor = makeAnchor("item-a", "2026-11-29T00:00:00.000Z", "2026-11-29T00:05:00.000Z");
    const childScript = join(tmp("r23-02-sigkill-child"), "publish.mjs");
    writeFileSync(
      childScript,
      `import { register } from "node:module";
import { pathToFileURL } from "node:url";
await register(
  pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/register-ts.mjs"))}).href,
  pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/cli-main.ts"))}).href,
);
const { writeSlotAnchorOnce } = await import(
  pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/control/adapters/cli/trap/slots.ts"))}).href
);
const slotDir = process.argv[2];
const anchor = JSON.parse(process.argv[3]);
// SIGKILL exactly at the file-fsync boundary: after content write, before close/link/unlink/dir-fsync.
writeSlotAnchorOnce(slotDir, anchor, {
  fsyncFd: () => {
    process.kill(process.pid, "SIGKILL");
  },
});
console.log("UNEXPECTED-COMPLETION");
`,
    );
    const child = spawn(process.execPath, [childScript, slotDir, JSON.stringify(anchor)], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exitInfo = await new Promise<{ code: number | null; signal: string | null }>((resolveExit) => {
      child.on("close", (code, signal) => resolveExit({ code, signal }));
    });
    expect(exitInfo.signal, "child must die from SIGKILL at the fsync boundary").toBe("SIGKILL");
    expect(
      existsSync(join(slotDir, SLOT_ANCHOR_FILENAME)),
      "interrupted publish must NOT leave .anchor.json at its final name",
    ).toBe(false);
    expect(listAnchorTemps(slotDir).length, "interrupted publish leaves exactly one .tmp-anchor-* temp").toBe(1);
  }, 20_000);

  it("interrupted AFTER linkSync before temp unlink: recovery cleans leftover temp and resumes exact request_body/idempotency_key/deadline_at (<= 1 Goal)", async () => {
    const fx = setupRecoveryFixture("r23-02-postlink");
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    const startedAt = "2026-11-28T20:00:00.000Z";
    const deadlineAt = "2026-11-28T20:15:00.000Z";
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sourceSha);
    const prep = makePreparedTrapRequest(
      { fixture: "shop", scenario: "off-by-one", entry: "log" },
      slotLabel,
      { sourceText: fx.body },
    );
    const anchor = buildSlotAnchorRecord({
      itemId: "trap-1",
      runIndex: 1,
      sourceSha256: fx.sourceSha,
      slotLabel,
      idemKey: prep.idempotency_key,
      requestHash: requestHash(prep.request_body),
      requestBody: prep.request_body,
      startedAt,
      deadlineAt,
      prepareNonce: "d".repeat(32),
    });
    // R24-02: EXACT on-disk state of a SIGKILL between linkSync(tmp, .anchor.json) and unlinkSync(tmp):
    // a REAL hard link — both names share one inode with nlink === 2 (NOT two independent files).
    const anchorText = `${JSON.stringify(anchor, null, 2)}\n`;
    const tmpName = ".tmp-anchor-424242-0123456789abcdef";
    writeFileSync(join(slotDir, tmpName), anchorText);
    chmodSync(join(slotDir, tmpName), 0o400);
    linkSync(join(slotDir, tmpName), join(slotDir, SLOT_ANCHOR_FILENAME));
    const anchorStBefore = lstatSync(join(slotDir, SLOT_ANCHOR_FILENAME), { bigint: true });
    const tmpStBefore = lstatSync(join(slotDir, tmpName), { bigint: true });
    expect(anchorStBefore.nlink, "interrupted post-link state must have nlink === 2").toBe(2n);
    expect(tmpStBefore.dev).toBe(anchorStBefore.dev);
    expect(tmpStBefore.ino).toBe(anchorStBefore.ino);

    const t0 = Date.parse(startedAt);
    let prepareCalls = 0;
    const submitted: Array<{ body: unknown; key: string }> = [];
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => t0 + 60_000,
      port: {
        prepareRequest: async () => {
          prepareCalls += 1;
          throw new Error("anchor carries request_body; prepareRequest must not run again");
        },
        submitRequestBody: async (body, key) => {
          submitted.push({ body, key });
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => makeCleanObs(fx, prep, "r23-02-postlink"),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(res.exitCode, res.message).toBe(0);
    expect(prepareCalls).toBe(0);
    expect(submitted.length, "<= 1 Goal").toBe(1);
    expect(submitted[0]!.key).toBe(prep.idempotency_key);
    expect(submitted[0]!.body).toEqual(prep.request_body);
    const intent = JSON.parse(readFileSync(join(slotDir, ".intent.json"), "utf8")) as Record<string, unknown>;
    expect(intent["started_at"]).toBe(startedAt);
    expect(intent["deadline_at"]).toBe(deadlineAt);
    expect(listAnchorTemps(slotDir), "recovery must unlink leftover .tmp-anchor-* after interrupted publish").toEqual([]);
    // R24-02: the anchor inode, content, and deadline must be preserved intact (nlink drops to 1).
    const anchorStAfter = lstatSync(join(slotDir, SLOT_ANCHOR_FILENAME), { bigint: true });
    expect(anchorStAfter.dev).toBe(anchorStBefore.dev);
    expect(anchorStAfter.ino).toBe(anchorStBefore.ino);
    expect(anchorStAfter.nlink, "temp unlink must leave the anchor as a single-link file").toBe(1n);
    expect(readFileSync(join(slotDir, SLOT_ANCHOR_FILENAME), "utf8")).toBe(anchorText);
    const anchorAfter = JSON.parse(readFileSync(join(slotDir, SLOT_ANCHOR_FILENAME), "utf8")) as Record<string, unknown>;
    expect(anchorAfter["deadline_at"]).toBe(deadlineAt);
    expect(anchorAfter["started_at"]).toBe(startedAt);
  }, 20_000);

  it("interrupted after temp creation/partial write BEFORE linkSync: recovery cleans leftover temp and proceeds cleanly (<= 1 Goal)", async () => {
    const fx = setupRecoveryFixture("r23-02-prelink");
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    // Exact on-disk state of a SIGKILL during the temp write before linkSync: partial temp, NO final anchor.
    writeFileSync(join(slotDir, ".tmp-anchor-424242-fedcba9876543210"), '{"item_id": "trap-1", "run_in');
    expect(existsSync(join(slotDir, SLOT_ANCHOR_FILENAME))).toBe(false);

    const t0 = Date.parse("2026-11-28T20:00:00.000Z");
    let prep: { idempotency_key: string; request_body: unknown } | undefined;
    const submitted: string[] = [];
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => t0 + 60_000,
      port: {
        prepareRequest: async (item, label, ctx) => {
          prep = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          return prep;
        },
        submitRequestBody: async (_body, key) => {
          submitted.push(key);
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => makeCleanObs(fx, prep!, "r23-02-prelink"),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(res.exitCode, res.message).toBe(0);
    expect(submitted.length, "<= 1 Goal").toBe(1);
    expect(listAnchorTemps(slotDir), "recovery must unlink leftover partial .tmp-anchor-* before a fresh prepare").toEqual([]);
    expect(existsSync(join(slotDir, SLOT_ANCHOR_FILENAME))).toBe(true);
  }, 20_000);

  it("leftover .tmp-anchor-* never blocks recoverPersistedSlotsOnly scanning of an interrupted slot", async () => {
    const fx = setupRecoveryFixture("r23-02-recoveronly");
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    writeFileSync(join(slotDir, ".tmp-anchor-424242-aaaabbbbccccdddd"), '{"partial":');
    const { recoverPersistedSlotsOnly } = await import("../../../src/control/adapters/cli/trap/index.js");
    const res = await recoverPersistedSlotsOnly({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => Date.parse("2026-11-28T20:01:00.000Z"),
      port: {
        prepareRequest: async () => {
          throw new Error("no prepare in recovery-only");
        },
        submitRequestBody: async () => {
          throw new Error("no POST in recovery-only");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(res.exitCode, JSON.stringify(res.errors)).toBe(0);
    expect(listAnchorTemps(slotDir), "recovery-only scan must clean leftover .tmp-anchor-*").toEqual([]);
  }, 20_000);

  it("R24-02: default dir fsync operates on the verified open dirfd, not a re-opened path (directory access swapped mid-publish)", () => {
    const slotDir = tmp("r24-02-dirfd-fsync-slot");
    const anchor = makeAnchor("item-dirfd", "2026-11-29T00:00:00.000Z", "2026-11-29T00:05:00.000Z");
    const slotStBefore = lstatSync(slotDir, { bigint: true });
    let revoked = false;
    // At the file-fsync boundary, swap the directory's path-reopen accessibility by revoking READ
    // permission. The already-open dirfd stays valid, but any path-based re-open for the dir fsync
    // (defaultFsyncDir) now fails with EACCES — isolating whether the fsync targets handle.dirFd.
    let written: ReturnType<typeof writeSlotAnchorOnce>;
    try {
      written = writeSlotAnchorOnce(slotDir, anchor, {
        fsyncFd: (fd) => {
          fsyncSync(fd);
          if (!revoked) {
            revoked = true;
            chmodSync(slotDir, 0o300); // write+execute, no read
          }
        },
      });
    } finally {
      chmodSync(slotDir, 0o700);
    }
    expect(written.ok, JSON.stringify(written)).toBe(true);
    expect(existsSync(join(slotDir, SLOT_ANCHOR_FILENAME))).toBe(true);
    const anchorStAfter = lstatSync(join(slotDir, SLOT_ANCHOR_FILENAME), { bigint: true });
    expect(anchorStAfter.nlink, "published anchor must be a single-link file").toBe(1n);
    // The dir fsync must have operated on the original verified directory (same inode), not a decoy.
    const slotStAfter = lstatSync(slotDir, { bigint: true });
    expect(slotStAfter.dev).toBe(slotStBefore.dev);
    expect(slotStAfter.ino).toBe(slotStBefore.ino);
  }, 20_000);
});
