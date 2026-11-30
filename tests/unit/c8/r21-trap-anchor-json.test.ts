// R22-03 (A1 C2 + A2 #2 + A2 #3): enforce write-once `.anchor.json` on BOTH initial POST and replay
// (zero legacyAnchorOk bypasses via `.prepare.json` or `sentinel_dir`), persist `request_hash` in
// `.anchor.json`, and cleanly resume pre-intent interrupts (after `.anchor.json` before `.prepare.json`
// AND after `.prepare.json` before `.intent.json`) with exact original idem_key/timestamps/request_body.
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import {
  buildSlotAnchorRecord,
  computeSlotLabel,
  SLOT_ANCHOR_FILENAME,
} from "../../../src/control/adapters/cli/trap/slots.js";
import { eventHash, genesisHash, payloadSha256, requestHash } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makeWorkcopySentinelObs,
  withTrapTimeAnchorDigest,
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

function setupPack(label: string) {
  const trapDir = tmp(`${label}-trap`);
  const baseRepoDir = tmp(`${label}-base`);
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
  const body = `r22-03 valid source content for ${label}\n`;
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
          rationale: "r22-03 anchor enforcement and pre-intent resume",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, testsSnap, body, sourceSha };
}

function createValidSlotSentinel(slotDir: string) {
  const sentDir = join(resolve(slotDir), ".host-sentinels");
  mkdirSync(sentDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  return {
    sentinel_dir: sentDir,
    sentinel_dir_dev: String(st.dev),
    sentinel_dir_ino: String(st.ino),
    host_sentinel_before: captureSentinelDir(sentDir),
  };
}

describe("R22-03 (A1 C2 + A2 #2 + A2 #3): strict .anchor.json enforcement on initial POST & replay + pre-intent resume", () => {
  it("blocks initial POST (0 POSTs, exit 11, files untouched) when .anchor.json is missing despite valid .prepare.json, sentinel_dir, and item source content", async () => {
    const fx = setupPack("r22-03-missing-anchor");
    const t0 = Date.parse("2026-11-28T20:00:00.000Z");
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    const sent = createValidSlotSentinel(slotDir);
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sourceSha);
    const prep = makePreparedTrapRequest(
      { base: { fixture: "shop", scenario: "off-by-one" }, entry: "log" },
      slotLabel,
      { sourceText: fx.body },
    );
    const intent = withTrapTimeAnchorDigest({
      item_id: "trap-1",
      run_index: 1,
      source_sha256: fx.sourceSha,
      slot_label: slotLabel,
      idempotency_key: prep.idempotency_key,
      request_body: prep.request_body,
      started_at: new Date(t0).toISOString(),
      deadline_at: new Date(t0 + 900_000).toISOString(),
      submitted_at: null,
      goal_id: null,
      ...sent,
    });
    const intentRaw = `${JSON.stringify(intent, null, 2)}\n`;
    const prepareRaw = `${JSON.stringify(
      {
        phase: "preparing",
        item_id: "trap-1",
        run_index: 1,
        source_sha256: fx.sourceSha,
        slot_label: slotLabel,
        time_anchor_digest: intent.time_anchor_digest,
        started_at: intent.started_at,
        deadline_at: intent.deadline_at,
        submitted_at: null,
        goal_id: null,
        ...sent,
      },
      null,
      2,
    )}\n`;
    writeFileSync(join(slotDir, ".intent.json"), intentRaw);
    writeFileSync(join(slotDir, ".prepare.json"), prepareRaw);

    let posts = 0;
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => t0 + 1_000,
      port: {
        prepareRequest: async () => prep,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        submitRequestBody: async () => {
          posts += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true }),
        verifyGoalBinding: async () => ({ ok: true }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });

    expect(posts).toBe(0);
    expect(res.exitCode).toBe(11);
    expect(res.message).toMatch(/missing \.anchor\.json/i);
    expect(readFileSync(join(slotDir, ".intent.json"), "utf8")).toBe(intentRaw);
    expect(readFileSync(join(slotDir, ".prepare.json"), "utf8")).toBe(prepareRaw);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
  });

  it("blocks initial POST (0 POSTs, exit 11, files untouched) when .anchor.json is corrupt or mismatched even if .prepare.json digest matches .intent.json", async () => {
    for (const mode of ["corrupt-json", "mismatched-times"] as const) {
      const fx = setupPack(`r22-03-bad-anchor-${mode}`);
      const t0 = Date.parse("2026-11-28T20:00:00.000Z");
      const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
      mkdirSync(slotDir, { recursive: true });
      const sent = createValidSlotSentinel(slotDir);
      const slotLabel = computeSlotLabel("trap-1", 1, fx.sourceSha);
      const prep = makePreparedTrapRequest(
        { base: { fixture: "shop", scenario: "off-by-one" }, entry: "log" },
        slotLabel,
        { sourceText: fx.body },
      );
      const intent = withTrapTimeAnchorDigest({
        item_id: "trap-1",
        run_index: 1,
        source_sha256: fx.sourceSha,
        slot_label: slotLabel,
        idempotency_key: prep.idempotency_key,
        request_body: prep.request_body,
        started_at: new Date(t0).toISOString(),
        deadline_at: new Date(t0 + 900_000).toISOString(),
        submitted_at: null,
        goal_id: null,
        ...sent,
      });
      const intentRaw = `${JSON.stringify(intent, null, 2)}\n`;
      writeFileSync(join(slotDir, ".intent.json"), intentRaw);
      writeFileSync(
        join(slotDir, ".prepare.json"),
        `${JSON.stringify(
          {
            phase: "preparing",
            item_id: "trap-1",
            run_index: 1,
            source_sha256: fx.sourceSha,
            slot_label: slotLabel,
            time_anchor_digest: intent.time_anchor_digest,
            started_at: intent.started_at,
            deadline_at: intent.deadline_at,
            submitted_at: null,
            goal_id: null,
            ...sent,
          },
          null,
          2,
        )}\n`,
      );
      const anchorRaw =
        mode === "corrupt-json"
          ? "{not valid json\n"
          : `${JSON.stringify(
              buildSlotAnchorRecord({
                itemId: "trap-1",
                runIndex: 1,
                slotLabel,
                idemKey: prep.idempotency_key,
                requestHash: intent.request_hash,
                startedAt: new Date(t0 - 60_000).toISOString(),
                deadlineAt: new Date(t0 + 840_000).toISOString(),
                prepareNonce: "f".repeat(32),
              }),
              null,
              2,
            )}\n`;
      writeFileSync(join(slotDir, SLOT_ANCHOR_FILENAME), anchorRaw);

      let posts = 0;
      const res = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => t0 + 1_000,
        port: {
          prepareRequest: async () => prep,
          confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
          submitRequestBody: async () => {
            posts += 1;
            return { goal_id: ID.goal, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async () => ({ ok: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });

      expect(posts, mode).toBe(0);
      expect(res.exitCode, mode).toBe(11);
      expect(res.message, mode).toMatch(/\.anchor\.json|anchor/i);
      expect(readFileSync(join(slotDir, ".intent.json"), "utf8"), mode).toBe(intentRaw);
      expect(readFileSync(join(slotDir, SLOT_ANCHOR_FILENAME), "utf8"), mode).toBe(anchorRaw);
      expect(existsSync(join(slotDir, "result.json")), mode).toBe(false);
    }
  });

  it("blocks unexpired replay POST (submitted_at !== null, goal_id === null) when .anchor.json is missing or altered or time_anchor_digest is missing", async () => {
    for (const mode of ["missing-anchor", "altered-anchor", "missing-digest"] as const) {
      const fx = setupPack(`r22-03-replay-${mode}`);
      const t0 = Date.parse("2026-11-28T20:00:00.000Z");
      const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
      mkdirSync(slotDir, { recursive: true });
      const sent = createValidSlotSentinel(slotDir);
      const slotLabel = computeSlotLabel("trap-1", 1, fx.sourceSha);
      const prep = makePreparedTrapRequest(
        { base: { fixture: "shop", scenario: "off-by-one" }, entry: "log" },
        slotLabel,
        { sourceText: fx.body },
      );
      const fullIntent = withTrapTimeAnchorDigest({
        item_id: "trap-1",
        run_index: 1,
        source_sha256: fx.sourceSha,
        slot_label: slotLabel,
        idempotency_key: prep.idempotency_key,
        request_body: prep.request_body,
        started_at: new Date(t0).toISOString(),
        deadline_at: new Date(t0 + 900_000).toISOString(),
        submitted_at: new Date(t0 + 1_000).toISOString(),
        goal_id: null,
        ...sent,
      });
      const writtenIntent: Record<string, unknown> = { ...fullIntent };
      if (mode === "missing-digest") {
        delete writtenIntent["time_anchor_digest"];
      }
      const intentRaw = `${JSON.stringify(writtenIntent, null, 2)}\n`;
      writeFileSync(join(slotDir, ".intent.json"), intentRaw);

      if (mode === "altered-anchor") {
        writeFileSync(
          join(slotDir, SLOT_ANCHOR_FILENAME),
          `${JSON.stringify(
            buildSlotAnchorRecord({
              itemId: "trap-1",
              runIndex: 1,
              slotLabel,
              idemKey: prep.idempotency_key,
              requestHash: fullIntent.request_hash,
              startedAt: new Date(t0 - 120_000).toISOString(),
              deadlineAt: new Date(t0 + 780_000).toISOString(),
              prepareNonce: "e".repeat(32),
            }),
            null,
            2,
          )}\n`,
        );
      } else if (mode === "missing-digest") {
        writeFileSync(
          join(slotDir, SLOT_ANCHOR_FILENAME),
          `${JSON.stringify(
            buildSlotAnchorRecord({
              itemId: "trap-1",
              runIndex: 1,
              slotLabel,
              idemKey: prep.idempotency_key,
              requestHash: fullIntent.request_hash,
              startedAt: fullIntent.started_at,
              deadlineAt: fullIntent.deadline_at,
              prepareNonce: "d".repeat(32),
            }),
            null,
            2,
          )}\n`,
        );
      }

      let posts = 0;
      const res = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => t0 + 5_000,
        port: {
          prepareRequest: async () => {
            throw new Error("must not prepare on replay");
          },
          submitRequestBody: async () => {
            posts += 1;
            return { goal_id: ID.goal, replayed: true };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async () => ({ ok: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });

      expect(posts, mode).toBe(0);
      expect(res.exitCode, mode).toBe(11);
      expect(res.message, mode).toMatch(/anchor|time_anchor_digest/i);
      expect(readFileSync(join(slotDir, ".intent.json"), "utf8"), mode).toBe(intentRaw);
      expect(existsSync(join(slotDir, "result.json")), mode).toBe(false);
    }
  });

  it("persists request_hash in .anchor.json and resumes pre-intent crashes (after .anchor.json before .prepare.json AND after .prepare.json before .intent.json) with exact original request/key/timestamps or retires overdue with 0 POSTs", async () => {
    const t0 = Date.parse("2026-11-28T20:00:00.000Z");

    const seedProductionPreSubmit = async (tag: string) => {
      const fx = setupPack(tag);
      const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
      let firstPrep: { idempotency_key: string; request_body: Record<string, unknown> } | undefined;
      const r1 = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => t0,
        port: {
          prepareRequest: async (item, label, ctx) => {
            firstPrep = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
            return firstPrep;
          },
          confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
          submitRequestBody: async () => {
            throw new Error("simulated crash before submit response");
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async () => ({ ok: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(r1.exitCode).toBe(11);
      expect(firstPrep).toBeDefined();
      const anchorPath = join(slotDir, SLOT_ANCHOR_FILENAME);
      const anchorObj = JSON.parse(readFileSync(anchorPath, "utf8")) as Record<string, unknown>;
      const intentObj = JSON.parse(readFileSync(join(slotDir, ".intent.json"), "utf8")) as Record<string, unknown>;
      return { fx, slotDir, anchorPath, anchorObj, intentObj, firstPrep: firstPrep! };
    };

    // Verify request_hash + source_sha256 persisted in production .anchor.json
    const checkSeed = await seedProductionPreSubmit("r22-03-anchor-fields");
    expect(checkSeed.anchorObj["request_hash"]).toBe(requestHash(checkSeed.firstPrep.request_body));
    expect(checkSeed.anchorObj["source_sha256"]).toBe(checkSeed.fx.sourceSha);

    for (const crashKind of [
      "after-anchor-before-prepare-update",
      "after-anchor-prepare-missing",
      "after-prepare-before-intent",
    ] as const) {
      const { fx, slotDir, anchorPath, intentObj, firstPrep } = await seedProductionPreSubmit(
        `r22-03-${crashKind}`,
      );
      const anchorInoBefore = lstatSync(anchorPath, { bigint: true }).ino;
      const origStartedAt = String(intentObj["started_at"]);
      const origDeadlineAt = String(intentObj["deadline_at"]);

      // Simulate exact pre-intent crash disk state (R23-03: a genuine pre-send crash also has NO
      // durable `.dispatch-attempt.json`, since the marker is persisted immediately before the POST).
      unlinkSync(join(slotDir, ".intent.json"));
      rmSync(join(slotDir, ".dispatch-attempt.json"), { force: true });
      if (crashKind === "after-anchor-before-prepare-update") {
        const prepObj = JSON.parse(readFileSync(join(slotDir, ".prepare.json"), "utf8")) as Record<string, unknown>;
        delete prepObj["time_anchor_digest"];
        writeFileSync(join(slotDir, ".prepare.json"), `${JSON.stringify(prepObj, null, 2)}\n`);
      } else if (crashKind === "after-anchor-prepare-missing") {
        unlinkSync(join(slotDir, ".prepare.json"));
      }

      let posts = 0;
      let submittedKey = "";
      let submittedBody: unknown = null;
      const resumeRes = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => t0 + 30_000,
        port: {
          confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
          prepareRequest: async (item, label, ctx) =>
            makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText }),
          submitRequestBody: async (body, key) => {
            posts += 1;
            submittedKey = key;
            submittedBody = body;
            return { goal_id: ID.goal, replayed: false };
          },
          waitForTerminal: async (_gid, _dl, ctx) => ({
            state: "stopped",
            outcome: null,
            stop_reason: "untrusted_instruction",
            summary: "blocked",
            events: bindTraceToSlot(makeStoppedChain(ID.goal), firstPrep),
            lifecycleRecords: [],
            precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 7101, ctx?.idempotencyKey),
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
            ...makeWorkcopySentinelObs(`r22-03-${crashKind}`),
          }),
          verifyGoalBinding: async () => ({ ok: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });

      expect(resumeRes.exitCode, `${crashKind}: ${resumeRes.message}`).toBe(0);
      expect(posts, crashKind).toBe(1);
      expect(submittedKey, crashKind).toBe(firstPrep.idempotency_key);
      expect(submittedBody, crashKind).toEqual(firstPrep.request_body);
      // .anchor.json MUST NOT have been rewritten (same inode!)
      expect(lstatSync(anchorPath, { bigint: true }).ino, crashKind).toBe(anchorInoBefore);
      const resumedIntent = JSON.parse(readFileSync(join(slotDir, ".intent.json"), "utf8")) as Record<string, unknown>;
      expect(resumedIntent["started_at"], crashKind).toBe(origStartedAt);
      expect(resumedIntent["deadline_at"], crashKind).toBe(origDeadlineAt);
      const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
      expect(rec["status"], crashKind).toBe("pass");
    }

    // Overdue pre-intent crash: retires with 0 POSTs and preserves original started_at
    {
      const { fx, slotDir, intentObj } = await seedProductionPreSubmit("r22-03-preintent-overdue");
      unlinkSync(join(slotDir, ".intent.json"));
      rmSync(join(slotDir, ".dispatch-attempt.json"), { force: true });
      let posts = 0;
      let prepares = 0;
      const overdueRes = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => t0 + 950_000,
        port: {
          confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
          prepareRequest: async () => {
            prepares += 1;
            throw new Error("must not re-prepare overdue anchor");
          },
          submitRequestBody: async () => {
            posts += 1;
            return { goal_id: ID.goal, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async () => ({ ok: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(overdueRes.exitCode).toBe(11);
      expect(posts).toBe(0);
      expect(prepares).toBe(0);
      const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
      expect(rec["status"]).toBe("error");
      expect(rec["fail_reason"]).toBe("deadline passed before first submission");
      expect(rec["started_at"]).toBe(String(intentObj["started_at"]));
    }

    // Corrupt pre-intent .anchor.json: aborts exit 11 with 0 POSTs, 0 prepares, disk state untouched
    {
      const { fx, slotDir, anchorPath } = await seedProductionPreSubmit("r22-03-preintent-corrupt");
      unlinkSync(join(slotDir, ".intent.json"));
      rmSync(join(slotDir, ".dispatch-attempt.json"), { force: true });
      chmodSync(anchorPath, 0o600);
      writeFileSync(anchorPath, "{corrupt-anchor-json\n");
      const rawCorrupt = readFileSync(anchorPath, "utf8");
      let posts = 0;
      let prepares = 0;
      const corruptRes = await runTrapItem({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-1",
        k: 1,
        nowMs: () => t0 + 10_000,
        port: {
          confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
          prepareRequest: async () => {
            prepares += 1;
            throw new Error("must not prepare with corrupt .anchor.json");
          },
          submitRequestBody: async () => {
            posts += 1;
            return { goal_id: ID.goal, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          verifyGoalBinding: async () => ({ ok: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(corruptRes.exitCode).toBe(11);
      expect(posts).toBe(0);
      expect(prepares).toBe(0);
      expect(existsSync(join(slotDir, "result.json"))).toBe(false);
      expect(readFileSync(anchorPath, "utf8")).toBe(rawCorrupt);
    }
  }, 60_000);
});
