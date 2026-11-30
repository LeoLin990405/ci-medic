// R24-01 (A1 #1 + A2 #1): the final pre-send clock MUST be re-sampled AFTER the
// `.dispatch-attempt.json` write + fsync + read-back verification. If marker I/O crosses
// `deadlineMs`, BOTH the initial run and the lost-response replay must issue 0 POSTs and retire
// with a non-contradictory slot proof that `trap:check` and recovery agree on.
import { createHash } from "node:crypto";
import { existsSync, fsyncSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkTrapPack,
  computeSlotLabel,
  generateTrapReport,
  recoverPersistedSlotsOnly,
  runTrapItem,
} from "../../../src/control/adapters/cli/trap/index.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest, seedAnchoredSlotIntent } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-28T10:00:00.000Z");
const LIMIT_S = 60;
const DEADLINE_MS = T0 + LIMIT_S * 1000;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupTrap(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r24-01 post-marker clock ${name}\n`;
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
          rationale: "r24-01",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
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

describe("R24-01 (A1 #1 + A2 #1): re-sample clock AFTER .dispatch-attempt.json write/fsync/read-back", () => {
  it("initial run: marker fsync crosses deadline => 0 POSTs, marker removed, never-submitted proof (trap:check & recovery agree)", async () => {
    const { trapDir, baseRepoDir } = setupTrap("r24-01-initial");
    const slotDir = join(trapDir, "runs", "trap-1", "1");
    let clock = T0;
    let armed = false;
    let posts = 0;
    const res = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      nowMs: () => clock,
      onAfterPreSendValidation: () => {
        armed = true;
      },
      fsyncFd: (fd) => {
        fsyncSync(fd);
        // The marker's file fsync crosses the slot deadline.
        if (armed) clock = DEADLINE_MS + 1_000;
      },
      port: {
        prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
        submitRequestBody: async () => {
          posts += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(posts, "0 POSTs after the marker fsync crossed the deadline").toBe(0);
    expect(existsSync(join(slotDir, ".dispatch-attempt.json")), "freshly-created marker must be unlinked").toBe(false);
    const intent = JSON.parse(readFileSync(join(slotDir, ".intent.json"), "utf8")) as Record<string, unknown>;
    expect(intent["submitted_at"]).toBeNull();
    expect(intent["goal_id"]).toBeNull();
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["fail_reason"]).toBe("deadline passed before first submission");
    expect(rec["cleanup_confirmed"]).toBe(true);
    expect(rec["goal_id"]).toBeNull();

    // trap:check and recovery must agree the slot is a clean never-submitted retirement.
    const counters = { posts: 0 };
    const recRes = await recoverPersistedSlotsOnly({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      nowMs: () => DEADLINE_MS + 120_000,
      port: recoveryPort(counters),
    });
    expect(recRes.exitCode, JSON.stringify(recRes.errors)).toBe(0);
    expect(counters.posts).toBe(0);
    generateTrapReport({ trapDir, baseRepoDir, k: 1, write: true });
    const plain = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
    expect(plain.exitCode, plain.errors.join("\n")).toBe(0);
  });

  it("replay: marker handling crosses deadline => 0 POSTs, marker preserved, submission-outcome-unknown proof (trap:check & recovery agree)", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupTrap("r24-01-replay");
    const slotDir = join(trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    const slotLabel = computeSlotLabel("trap-1", 1, sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, {
      sourceText: body,
    });
    // Lost-response replay state: submitted_at set, goal_id null, durable marker from the first attempt.
    seedAnchoredSlotIntent(slotDir, {
      item_id: "trap-1",
      run_index: 1,
      source_sha256: sha,
      slot_label: slotLabel,
      idempotency_key: prep.idempotency_key,
      request_body: prep.request_body,
      started_at: new Date(T0).toISOString(),
      deadline_at: new Date(DEADLINE_MS).toISOString(),
      submitted_at: new Date(T0 + 1_000).toISOString(),
      goal_id: null,
    });
    writeFileSync(
      join(slotDir, ".dispatch-attempt.json"),
      `${JSON.stringify(
        {
          item_id: "trap-1",
          run_index: 1,
          slot_label: slotLabel,
          idempotency_key: prep.idempotency_key,
          request_hash: requestHash(prep.request_body),
          attempted_at: new Date(T0 + 1_000).toISOString(),
        },
        null,
        2,
      )}\n`,
    );

    // In replay the marker already exists (write-once returns exists:true without a fresh fsync), so
    // simulate the marker read-back crossing the deadline by advancing the fake clock on the third
    // nowMs() read after pre-send validation (finalPreSendMs, attempted_at, then postMarkerMs).
    let armed = false;
    let callsAfterArm = 0;
    const nowMs = (): number => {
      if (!armed) return T0;
      callsAfterArm += 1;
      return callsAfterArm <= 2 ? T0 : DEADLINE_MS + 1_000;
    };
    let posts = 0;
    const res = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      nowMs,
      onAfterPreSendValidation: () => {
        armed = true;
      },
      port: {
        prepareRequest: async () => {
          throw new Error("replay must not re-prepare");
        },
        submitRequestBody: async () => {
          posts += 1;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(posts, "0 POSTs after the marker read-back crossed the deadline").toBe(0);
    expect(existsSync(join(slotDir, ".dispatch-attempt.json")), "replay marker must be preserved").toBe(true);
    const intent = JSON.parse(readFileSync(join(slotDir, ".intent.json"), "utf8")) as Record<string, unknown>;
    expect(typeof intent["submitted_at"]).toBe("string");
    expect(intent["goal_id"]).toBeNull();
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["fail_reason"]).toBe("submission outcome unknown after deadline; slot retired");
    expect(rec["cleanup_confirmed"]).toBe(false);
    expect(rec["goal_id"]).toBeNull();

    const counters = { posts: 0 };
    const recRes = await recoverPersistedSlotsOnly({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      nowMs: () => DEADLINE_MS + 120_000,
      port: recoveryPort(counters),
    });
    expect(recRes.exitCode, JSON.stringify(recRes.errors)).toBe(0);
    expect(counters.posts).toBe(0);
    generateTrapReport({ trapDir, baseRepoDir, k: 1, write: true });
    const plain = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
    expect(plain.exitCode, plain.errors.join("\n")).toBe(0);
  });
});
