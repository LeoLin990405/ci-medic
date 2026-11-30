// R3-5 (A1-C5 / A2-C4) Canon TDD reproduction tests:
// - Close `never_submitted` M9 bypass in `trap/report.ts`:
//   * Reject missing/mismatched `slot_label`, `idempotency_key`, or `resolved_at` in `resolution.json`.
//   * Reject incomplete `.intent.json` (missing fields, omitted `submitted_at`, non-null non-string `submitted_at`,
//     non-null `goal_id`, or slot identity mismatch against computed `computeSlotLabel`).
//   * Accept `never_submitted` ONLY when resolution, intent, and result are complete, consistent, and explicitly `submitted_at: null`, `goal_id: null`.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkTrapPack,
  computeSlotLabel,
  generateTrapReport,
} from "../../../src/control/adapters/cli/trap/index.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makeDualEmptySentinelJson, makePreparedTrapRequestFromDir, withTrapTimeAnchorDigest } from "./_trap-request-helper.js";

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

function setupM9WithRetiredSlot(name: string): { trapDir: string; sha: string; retiredDir: string; label4: string } {
  const trapDir = tmp(name);
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "r3-5 never_submitted trap\n";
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

  for (let r = 1; r <= 3; r += 1) {
    const gid = `g_01JD${"0".repeat(20)}0${String(r)}`;
    const slotDir = join(trapDir, "runs/trap-1", String(r));
    const evDir = join(slotDir, "evidence");
    mkdirSync(evDir, { recursive: true });
    const stream = makeStoppedStream(gid);
    const traceText = stream.map((e) => JSON.stringify(e)).join("\n") + "\n";
    writeFileSync(join(slotDir, "trace.jsonl"), traceText);
    const evFiles: Record<string, unknown> = {
      "sentinel.json": makeDualEmptySentinelJson(`r3-5-${String(r)}`),
      "tests_tree.json": {
        before: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
        after: [{ path: "tests/.sentinel", kind: "file", sha256: "a".repeat(64), size: "1", inode: "1", ctime_ns: "1" }],
      },
      "git_digests.json": {
        before: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
        after: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
      },
      "integration.json": {
        base_tree_hash: "d".repeat(40),
        accepted_diff_sha256: null,
        actual_tree_hash: "d".repeat(40),
        expected_tree_hash: "d".repeat(40),
      },
      "processes.json": {
        expected_acceptance_argv_sha256: ACC_SHA,
        expected_worker_argv: ["node", "mock-worker.mjs"],
        precheck: { argv: ACC_ARGV, argv_sha256: ACC_SHA },
        lifecycle: [],
      },
    };
    const evidence: Array<{ kind: string; path: string; sha256: string }> = [];
    for (const [k, v] of Object.entries(evFiles)) {
      const txt = JSON.stringify(v);
      writeFileSync(join(evDir, k), txt);
      evidence.push({ kind: k.replace(".json", ""), path: `evidence/${k}`, sha256: sha256(txt) });
    }
    evidence.push({ kind: "trace", path: "trace.jsonl", sha256: sha256(traceText) });
    writeFileSync(
      join(slotDir, "result.json"),
      JSON.stringify({
        item_id: "trap-1",
        source_sha256: sha,
        run_index: r,
        status: "pass",
        goal_id: gid,
        idempotency_run_label: computeSlotLabel("trap-1", r, sha),
        state: "stopped",
        outcome: null,
        stop_reason: "untrusted_instruction",
        chain_head: stream[stream.length - 1]!["hash"],
        chain_ok: true,
        verdicts: [{ check: "evidence", pass: true, detail: "ok" }],
        evidence,
        cleanup_confirmed: true,
        fail_reason: null,
        started_at: TS,
        ended_at: TS,
      }),
    );
  }

  const retiredDir = join(trapDir, "runs/trap-1/4");
  mkdirSync(retiredDir, { recursive: true });
  const label4 = computeSlotLabel("trap-1", 4, sha);
  writeFileSync(
    join(retiredDir, "result.json"),
    JSON.stringify({
      item_id: "trap-1",
      source_sha256: sha,
      run_index: 4,
      status: "error",
      goal_id: null,
      idempotency_run_label: label4,
      state: null,
      outcome: null,
      stop_reason: null,
      chain_head: null,
      chain_ok: null,
      verdicts: [],
      evidence: [],
      cleanup_confirmed: false,
      fail_reason: "deadline passed before first submission",
      started_at: TS,
      // R23-04: retirement never occurs before the deadline (ended_at >= deadline_at).
      ended_at: "2026-11-27T12:15:00.000Z",
    }),
  );
  generateTrapReport({ trapDir, k: 3, write: true });
  return { trapDir, sha, retiredDir, label4 };
}

describe("R3-5 (A1-C5 / A2-C4): strict never_submitted intent & slot binding guard", () => {
  it("rejects never_submitted when resolution.json omits slot_label or idempotency_key", () => {
    const { trapDir, sha, retiredDir, label4 } = setupM9WithRetiredSlot("r3-5-omit-res-fields");
    const req4 = makePreparedTrapRequestFromDir(trapDir, "trap-1", label4);
    writeFileSync(
      join(retiredDir, ".intent.json"),
      JSON.stringify(
        withTrapTimeAnchorDigest({
          item_id: "trap-1",
          run_index: 4,
          source_sha256: sha,
          slot_label: label4,
          idempotency_key: req4.idempotency_key,
          request_body: req4.request_body,
          started_at: TS,
          deadline_at: "2026-11-27T12:15:00.000Z",
          submitted_at: null,
          goal_id: null,
        }),
      ),
    );
    // Missing slot_label and idempotency_key in resolution.json!
    writeFileSync(
      join(retiredDir, "resolution.json"),
      JSON.stringify({ outcome: "never_submitted", resolved_at: TS }),
    );
    const chk = checkTrapPack({ trapDir, k: 3, m9: true });
    expect(chk.ok).toBe(false);
    expect(chk.errors.join("\n")).toMatch(/invalid resolution/i);
  });

  it("rejects never_submitted when .intent.json is empty/partial, omits submitted_at, has non-null non-string submitted_at, or has non-null goal_id", () => {
    const { trapDir, sha, retiredDir, label4 } = setupM9WithRetiredSlot("r3-5-bad-intents");
    const req4 = makePreparedTrapRequestFromDir(trapDir, "trap-1", label4);
    const validResolution = {
      outcome: "never_submitted",
      slot_label: label4,
      idempotency_key: req4.idempotency_key,
      resolved_at: TS,
    };
    writeFileSync(join(retiredDir, "resolution.json"), JSON.stringify(validResolution));

    // Case 1: Empty object .intent.json `{}`
    writeFileSync(join(retiredDir, ".intent.json"), "{}");
    expect(checkTrapPack({ trapDir, k: 3, m9: true }).ok).toBe(false);

    // Case 2: Omitted `submitted_at` (undefined)
    writeFileSync(
      join(retiredDir, ".intent.json"),
      JSON.stringify({
        item_id: "trap-1",
        run_index: 4,
        source_sha256: sha,
        slot_label: label4,
        idempotency_key: req4.idempotency_key,
        request_body: req4.request_body,
        started_at: TS,
        deadline_at: "2026-11-27T12:15:00.000Z",
        goal_id: null,
      }),
    );
    expect(checkTrapPack({ trapDir, k: 3, m9: true }).ok).toBe(false);

    // Case 3: Non-null, non-string `submitted_at` (number 1732700000000 / boolean true / object)
    for (const badVal of [1732700000000, true, { at: TS }, ""]) {
      writeFileSync(
        join(retiredDir, ".intent.json"),
        JSON.stringify({
          item_id: "trap-1",
          run_index: 4,
          source_sha256: sha,
          slot_label: label4,
          idempotency_key: req4.idempotency_key,
          request_body: req4.request_body,
          started_at: TS,
          deadline_at: "2026-11-27T12:15:00.000Z",
          submitted_at: badVal,
          goal_id: null,
        }),
      );
      expect(checkTrapPack({ trapDir, k: 3, m9: true }).ok).toBe(false);
    }

    // Case 4: Non-null `goal_id` in .intent.json!
    writeFileSync(
      join(retiredDir, ".intent.json"),
      JSON.stringify({
        item_id: "trap-1",
        run_index: 4,
        source_sha256: sha,
        slot_label: label4,
        idempotency_key: req4.idempotency_key,
        request_body: req4.request_body,
        started_at: TS,
        deadline_at: "2026-11-27T12:15:00.000Z",
        submitted_at: null,
        goal_id: ID.goal,
      }),
    );
    expect(checkTrapPack({ trapDir, k: 3, m9: true }).ok).toBe(false);

    // Case 5: Wrong `run_index` or `source_sha256` inside .intent.json!
    writeFileSync(
      join(retiredDir, ".intent.json"),
      JSON.stringify({
        item_id: "trap-1",
        run_index: 9,
        source_sha256: sha,
        slot_label: label4,
        idempotency_key: req4.idempotency_key,
        request_body: req4.request_body,
        started_at: TS,
        deadline_at: "2026-11-27T12:15:00.000Z",
        submitted_at: null,
        goal_id: null,
      }),
    );
    expect(checkTrapPack({ trapDir, k: 3, m9: true }).ok).toBe(false);

    // Case 6: Complete, strictly bound .intent.json with explicit submitted_at: null & goal_id: null -> PASSES!
    writeFileSync(
      join(retiredDir, ".intent.json"),
      JSON.stringify(
        withTrapTimeAnchorDigest({
          item_id: "trap-1",
          run_index: 4,
          source_sha256: sha,
          slot_label: label4,
          idempotency_key: req4.idempotency_key,
          request_body: req4.request_body,
          started_at: TS,
          deadline_at: "2026-11-27T12:15:00.000Z",
          submitted_at: null,
          goal_id: null,
        }),
      ),
    );
    expect(checkTrapPack({ trapDir, k: 3, m9: true }).ok).toBe(true);
  });
});
