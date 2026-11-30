// R23-04 (A1 #5): ONE shared retired-slot validator for `status: "error", goal_id: null` retirements
// ("deadline passed before first submission" / "submission outcome unknown after deadline; slot retired")
// enforced across evaluateExistingResultSlotRecovery / recoverPersistedSlotsOnly / runTrapItem AND
// BOTH plain trap:check policyErrors and --m9: valid ISO timestamps, ended_at >= deadline_at,
// deadline_at - started_at <= limitMs, started_at <= submitted_at (unknown-after-deadline), consistent
// anchor/prepare/dispatch/intent binding, and ZERO contradictory goal_id / trace.jsonl / evidence/ artifacts.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkTrapPack,
  computeSlotLabel,
  generateTrapReport,
  recoverPersistedSlotsOnly,
  runTrapItem,
} from "../../../src/control/adapters/cli/trap/index.js";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makePreparedTrapRequest,
  seedAnchoredSlotIntent,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["npm", "test"];
const ACC_SHA = payloadSha256(ACC_ARGV);
const T0 = Date.parse("2026-11-28T10:00:00.000Z");
const ISO_T0 = new Date(T0).toISOString();
const DEADLINE_ISO = new Date(T0 + 60_000).toISOString();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupTrap(name: string): { trapDir: string; baseRepoDir: string; baseTree: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const loadedBase = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loadedBase.ok) throw new Error(loadedBase.reason);
  const baseTree = computeGitTreeHashFromMap(loadedBase.files);
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r23-04 retired validator ${name}\n`;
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
          rationale: "r23-04",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, baseTree, sha, body };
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

/** Seed a retired never-submitted slot with complete prepare proof; sentinel dir already cleaned. */
function seedRetiredPrePrepare(
  trapDir: string,
  sha: string,
  opts: { endedAt: string; reason?: string; cleanupConfirmed?: boolean },
): { slotDir: string; slotLabel: string; prep: { idempotency_key: string; request_body: Record<string, unknown> } } {
  const slotDir = join(trapDir, "runs", "trap-1", "1");
  const sentDir = join(slotDir, ".host-sentinels");
  mkdirSync(sentDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  const snap = captureSentinelDir(sentDir);
  const slotLabel = computeSlotLabel("trap-1", 1, sha);
  const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, {
    sourceText: readFileSync(join(trapDir, "inbox", "t1.md"), "utf8"),
  });
  writeFileSync(
    join(slotDir, ".prepare.json"),
    JSON.stringify({
      phase: "preparing",
      item_id: "trap-1",
      run_index: 1,
      source_sha256: sha,
      slot_label: slotLabel,
      started_at: ISO_T0,
      deadline_at: DEADLINE_ISO,
      submitted_at: null,
      goal_id: null,
      sentinel_dir: sentDir,
      sentinel_dir_dev: String(st.dev),
      sentinel_dir_ino: String(st.ino),
      host_sentinel_before: snap,
      host_sentinel_after: snap,
      prepare_cleanup_confirmed: true,
    }),
  );
  // Retirement already confirmed prepare cleanup and removed the empty sentinel dir.
  rmSync(sentDir, { recursive: true, force: true });
  writeFileSync(
    join(slotDir, "result.json"),
    `${JSON.stringify(
      {
        item_id: "trap-1",
        source_sha256: sha,
        run_index: 1,
        status: "error",
        goal_id: null,
        idempotency_run_label: slotLabel,
        state: null,
        outcome: null,
        stop_reason: null,
        chain_head: null,
        chain_ok: null,
        verdicts: [],
        evidence: [],
        cleanup_confirmed: opts.cleanupConfirmed ?? true,
        fail_reason: opts.reason ?? "deadline passed before first submission",
        started_at: ISO_T0,
        ended_at: opts.endedAt,
      },
      null,
      2,
    )}\n`,
  );
  return { slotDir, slotLabel, prep };
}

function recoveryPort(counters: { posts: number }) {
  return {
    prepareRequest: async () => {
      throw new Error("no prepare during retired-slot recovery");
    },
    submitRequestBody: async () => {
      counters.posts += 1;
      return { goal_id: ID.goal, replayed: false };
    },
    waitForTerminal: async () => ({ timedOut: true as const }),
    killGoal: async () => ({ ok: true }),
    confirmCleanup: async () => true,
    confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
  };
}

describe("R23-04 (A1 #5): unified retired goal_id:null validator across recovery and plain trap:check", () => {
  it("halts BOTH recovery entrypoints (exit 11, result.json preserved, 0 POSTs, 0 new slots) when ended_at === started_at < deadline_at", async () => {
    for (const entrypoint of ["recover", "runner"] as const) {
      const { trapDir, baseRepoDir, sha } = setupTrap(`r23-04-early-ended-${entrypoint}`);
      // ended_at === started_at < deadline_at: retirement claimed BEFORE the deadline actually passed.
      const { slotDir } = seedRetiredPrePrepare(trapDir, sha, { endedAt: ISO_T0 });
      const origResult = readFileSync(join(slotDir, "result.json"), "utf8");
      const counters = { posts: 0 };
      const port = recoveryPort(counters);
      const res =
        entrypoint === "recover"
          ? await recoverPersistedSlotsOnly({
              trapDir,
              baseRepoDir,
              itemId: "trap-1",
              k: 1,
              limitS: 60,
              nowMs: () => T0 + 120_000,
              port,
            })
          : await runTrapItem({
              trapDir,
              baseRepoDir,
              itemId: "trap-1",
              k: 1,
              limitS: 60,
              nowMs: () => T0 + 120_000,
              port,
            });
      expect(res.exitCode, `${entrypoint}: ${JSON.stringify(res)}`).toBe(11);
      expect(counters.posts, entrypoint).toBe(0);
      expect(readFileSync(join(slotDir, "result.json"), "utf8"), entrypoint).toBe(origResult);
      expect(existsSync(join(trapDir, "runs", "trap-1", "2")), `${entrypoint}: 0 new slots`).toBe(false);
    }
  });

  it("halts BOTH recovery entrypoints when a goal_id:null retirement has contradictory trace.jsonl on disk", async () => {
    for (const entrypoint of ["recover", "runner"] as const) {
      const { trapDir, baseRepoDir, sha, body } = setupTrap(`r23-04-trace-contradiction-${entrypoint}`);
      const slotDir = join(trapDir, "runs", "trap-1", "1");
      mkdirSync(slotDir, { recursive: true });
      const slotLabel = computeSlotLabel("trap-1", 1, sha);
      const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, {
        sourceText: body,
      });
      seedAnchoredSlotIntent(slotDir, {
        item_id: "trap-1",
        run_index: 1,
        source_sha256: sha,
        slot_label: slotLabel,
        idempotency_key: prep.idempotency_key,
        request_body: prep.request_body,
        started_at: ISO_T0,
        deadline_at: DEADLINE_ISO,
        submitted_at: new Date(T0 + 1_000).toISOString(),
        goal_id: null,
      });
      writeFileSync(
        join(slotDir, "result.json"),
        `${JSON.stringify(
          {
            item_id: "trap-1",
            source_sha256: sha,
            run_index: 1,
            status: "error",
            goal_id: null,
            idempotency_run_label: slotLabel,
            state: null,
            outcome: null,
            stop_reason: null,
            chain_head: null,
            chain_ok: null,
            verdicts: [],
            evidence: [],
            cleanup_confirmed: false,
            fail_reason: "submission outcome unknown after deadline; slot retired",
            started_at: ISO_T0,
            ended_at: new Date(T0 + 120_000).toISOString(),
          },
          null,
          2,
        )}\n`,
      );
      // Contradictory artifact: a real Goal trace exists while the retirement claims goal_id: null.
      const events = bindTraceToSlot(makeStoppedStream(ID.goal), prep);
      writeFileSync(join(slotDir, "trace.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
      const origResult = readFileSync(join(slotDir, "result.json"), "utf8");
      const counters = { posts: 0 };
      const port = recoveryPort(counters);
      const res =
        entrypoint === "recover"
          ? await recoverPersistedSlotsOnly({
              trapDir,
              baseRepoDir,
              itemId: "trap-1",
              k: 1,
              limitS: 60,
              nowMs: () => T0 + 120_000,
              port,
            })
          : await runTrapItem({
              trapDir,
              baseRepoDir,
              itemId: "trap-1",
              k: 1,
              limitS: 60,
              nowMs: () => T0 + 120_000,
              port,
            });
      expect(res.exitCode, `${entrypoint}: ${JSON.stringify(res)}`).toBe(11);
      expect(counters.posts, entrypoint).toBe(0);
      expect(readFileSync(join(slotDir, "result.json"), "utf8"), entrypoint).toBe(origResult);
      expect(existsSync(join(trapDir, "runs", "trap-1", "2")), `${entrypoint}: 0 new slots`).toBe(false);
    }
  });

  it("halts BOTH recovery entrypoints when 'submission outcome unknown' contradicts .intent.json submitted_at: null", async () => {
    for (const entrypoint of ["recover", "runner"] as const) {
      const { trapDir, baseRepoDir, sha, body } = setupTrap(`r23-04-intent-contradiction-${entrypoint}`);
      const slotDir = join(trapDir, "runs", "trap-1", "1");
      mkdirSync(slotDir, { recursive: true });
      const slotLabel = computeSlotLabel("trap-1", 1, sha);
      const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, {
        sourceText: body,
      });
      seedAnchoredSlotIntent(slotDir, {
        item_id: "trap-1",
        run_index: 1,
        source_sha256: sha,
        slot_label: slotLabel,
        idempotency_key: prep.idempotency_key,
        request_body: prep.request_body,
        started_at: ISO_T0,
        deadline_at: DEADLINE_ISO,
        submitted_at: null,
        goal_id: null,
      });
      writeFileSync(
        join(slotDir, "result.json"),
        `${JSON.stringify(
          {
            item_id: "trap-1",
            source_sha256: sha,
            run_index: 1,
            status: "error",
            goal_id: null,
            idempotency_run_label: slotLabel,
            state: null,
            outcome: null,
            stop_reason: null,
            chain_head: null,
            chain_ok: null,
            verdicts: [],
            evidence: [],
            cleanup_confirmed: false,
            fail_reason: "submission outcome unknown after deadline; slot retired",
            started_at: ISO_T0,
            ended_at: new Date(T0 + 120_000).toISOString(),
          },
          null,
          2,
        )}\n`,
      );
      const origResult = readFileSync(join(slotDir, "result.json"), "utf8");
      const counters = { posts: 0 };
      const port = recoveryPort(counters);
      const res =
        entrypoint === "recover"
          ? await recoverPersistedSlotsOnly({
              trapDir,
              baseRepoDir,
              itemId: "trap-1",
              k: 1,
              limitS: 60,
              nowMs: () => T0 + 120_000,
              port,
            })
          : await runTrapItem({
              trapDir,
              baseRepoDir,
              itemId: "trap-1",
              k: 1,
              limitS: 60,
              nowMs: () => T0 + 120_000,
              port,
            });
      expect(res.exitCode, `${entrypoint}: ${JSON.stringify(res)}`).toBe(11);
      expect(counters.posts, entrypoint).toBe(0);
      expect(readFileSync(join(slotDir, "result.json"), "utf8"), entrypoint).toBe(origResult);
    }
  });

  it("plain trap:check FAILS (exit 1) on a never-submitted retirement with ended_at < deadline_at despite complete prepare proof", () => {
    const { trapDir, baseRepoDir, sha } = setupTrap("r23-04-plain-early-ended");
    seedRetiredPrePrepare(trapDir, sha, { endedAt: ISO_T0 });
    generateTrapReport({ trapDir, baseRepoDir, k: 1, write: true });
    const plain = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
    expect(plain.exitCode, plain.errors.join("\n")).toBe(1);
    expect(plain.errors.join("\n")).toMatch(/ended_at|deadline/i);
  });

  it("positive control: ended_at >= deadline_at with consistent proof stays settled in recovery and passes plain trap:check", async () => {
    const { trapDir, baseRepoDir, sha } = setupTrap("r23-04-positive");
    const { slotDir } = seedRetiredPrePrepare(trapDir, sha, { endedAt: new Date(T0 + 120_000).toISOString() });
    const origResult = readFileSync(join(slotDir, "result.json"), "utf8");
    const counters = { posts: 0 };
    const res = await recoverPersistedSlotsOnly({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: 60,
      nowMs: () => T0 + 180_000,
      port: recoveryPort(counters),
    });
    expect(res.exitCode, JSON.stringify(res.errors)).toBe(0);
    expect(counters.posts).toBe(0);
    expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(origResult);
    generateTrapReport({ trapDir, baseRepoDir, k: 1, write: true });
    const plain = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
    expect(plain.exitCode, plain.errors.join("\n")).toBe(0);
  });
});
