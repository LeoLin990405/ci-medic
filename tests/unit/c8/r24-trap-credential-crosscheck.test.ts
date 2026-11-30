// R24-03 (A1 #2 + A2 #4): recovery and trap:check must strictly validate EVERY present slot
// credential (.anchor.json / .prepare.json / .intent.json / .dispatch-attempt.json) and cross-check
// them against result.json. A valid .intent.json must NEVER cause a corrupt or conflicting
// .anchor.json to be skipped: both recovery entrypoints halt (exit 11, result preserved, 0 POSTs)
// and BOTH plain trap:check and --m9 reject the retired slot.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkTrapPack,
  computeSlotLabel,
  generateTrapReport,
  recoverPersistedSlotsOnly,
  runTrapItem,
} from "../../../src/control/adapters/cli/trap/index.js";
import { computeTrapTimeAnchorDigest } from "../../../src/control/adapters/cli/trap/slots.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest, seedAnchoredSlotIntent } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-28T10:00:00.000Z");
const ISO_T0 = new Date(T0).toISOString();
const DEADLINE_ISO = new Date(T0 + 60_000).toISOString();
const ENDED_ISO = new Date(T0 + 120_000).toISOString();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupTrap(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r24-03 credential cross-check ${name}\n`;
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
          rationale: "r24-03",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

function seedRetiredIntentSlot(trapDir: string, sha: string, body: string): { slotDir: string; slotLabel: string } {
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
        cleanup_confirmed: true,
        fail_reason: "deadline passed before first submission",
        started_at: ISO_T0,
        ended_at: ENDED_ISO,
      },
      null,
      2,
    )}\n`,
  );
  return { slotDir, slotLabel };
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

function mutateAnchor(slotDir: string, mutate: (obj: Record<string, unknown>) => void): void {
  const anchorPath = join(slotDir, ".anchor.json");
  chmodSync(anchorPath, 0o600);
  const obj = JSON.parse(readFileSync(anchorPath, "utf8")) as Record<string, unknown>;
  mutate(obj);
  writeFileSync(anchorPath, `${JSON.stringify(obj, null, 2)}\n`);
  chmodSync(anchorPath, 0o400);
}

async function expectHaltBothEntrypoints(trapDir: string, baseRepoDir: string, slotDir: string): Promise<void> {
  const origResult = readFileSync(join(slotDir, "result.json"), "utf8");
  for (const entrypoint of ["recover", "runner"] as const) {
    const counters = { posts: 0 };
    const res =
      entrypoint === "recover"
        ? await recoverPersistedSlotsOnly({
            trapDir,
            baseRepoDir,
            itemId: "trap-1",
            k: 1,
            limitS: 60,
            nowMs: () => T0 + 180_000,
            port: recoveryPort(counters),
          })
        : await runTrapItem({
            trapDir,
            baseRepoDir,
            itemId: "trap-1",
            k: 1,
            limitS: 60,
            nowMs: () => T0 + 180_000,
            port: recoveryPort(counters),
          });
    expect(res.exitCode, `${entrypoint}: ${JSON.stringify(res)}`).toBe(11);
    expect(counters.posts, entrypoint).toBe(0);
    expect(readFileSync(join(slotDir, "result.json"), "utf8"), entrypoint).toBe(origResult);
    expect(existsSync(join(trapDir, "runs", "trap-1", "2")), `${entrypoint}: 0 new slots`).toBe(false);
  }
  generateTrapReport({ trapDir, baseRepoDir, k: 1, write: true });
  const plain = checkTrapPack({ trapDir, baseRepoDir, k: 1 });
  expect(plain.exitCode, `plain: ${plain.errors.join("\n")}`).toBe(1);
  const m9 = checkTrapPack({ trapDir, baseRepoDir, k: 3, m9: true });
  expect(m9.exitCode, `m9: ${m9.errors.join("\n")}`).toBe(1);
  expect(m9.errors.join("\n"), "m9 must cite the anchor/credential contradiction").toMatch(/anchor|credential|retired/i);
}

describe("R24-03 (A1 #2 + A2 #4): strict cross-check of ALL present slot credentials", () => {
  it("valid .intent.json + CORRUPT .anchor.json (bad anchor_sha256): halt both entrypoints, plain & m9 reject", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupTrap("r24-03-corrupt-anchor");
    const { slotDir } = seedRetiredIntentSlot(trapDir, sha, body);
    mutateAnchor(slotDir, (obj) => {
      obj["anchor_sha256"] = "f".repeat(64);
    });
    await expectHaltBothEntrypoints(trapDir, baseRepoDir, slotDir);
  });

  it("valid .intent.json + CONFLICTING .anchor.json (internally consistent but different deadline_at): halt both entrypoints, plain & m9 reject", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupTrap("r24-03-conflict-anchor");
    const { slotDir, slotLabel } = seedRetiredIntentSlot(trapDir, sha, body);
    mutateAnchor(slotDir, (obj) => {
      // Shift the anchor deadline by +1s and recompute anchor_sha256 so the anchor is internally
      // consistent but CONFLICTS with .intent.json / result.json on deadline_at.
      const newDeadline = new Date(T0 + 61_000).toISOString();
      obj["deadline_at"] = newDeadline;
      obj["anchor_sha256"] = computeTrapTimeAnchorDigest(
        String(obj["idem_key"]),
        slotLabel,
        String(obj["request_hash"]),
        String(obj["started_at"]),
        newDeadline,
      );
    });
    await expectHaltBothEntrypoints(trapDir, baseRepoDir, slotDir);
  });

  it("positive control: consistent .intent.json + .anchor.json stays settled in recovery and passes plain trap:check", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupTrap("r24-03-positive");
    const { slotDir } = seedRetiredIntentSlot(trapDir, sha, body);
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
