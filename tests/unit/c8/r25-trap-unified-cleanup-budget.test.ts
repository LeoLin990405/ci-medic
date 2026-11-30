// R25-05 (A1 #3 + A2 #3 + A1/A2 Imp R24-06): ONE injectable monotonic clock (monotonicNowMs starting at
// 10_000_000, distinct from performance.now) drives the single per-slot cleanup budget across EVERY stop
// entrypoint. Pre-kill queries are capped at a reserved slice; the redundant second verifyGoalBinding is
// skipped when reconfirmation already verified binding under the held slot lock; killGoal is bounded with
// a reserved confirmCleanup sub-slice and is NEVER invoked eagerly once the budget is exhausted (0 port
// calls when rem <= 0). A slow first binding therefore still leaves killGoal + confirmCleanup runnable.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeSlotLabel, recoverPersistedSlotsOnly, runTrapItem, writeIntent } from "../../../src/control/adapters/cli/trap/index.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const MONO0 = 10_000_000;
const T0 = Date.parse("2026-11-28T20:00:00.000Z");

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r25-05 unified cleanup budget ${name}\n`;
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
          rationale: "r25-05",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

function seedRetiredKnownGoalSlot(trapDir: string, sha: string, body: string): { slotDir: string; origResult: string } {
  const slotDir = join(trapDir, "runs", "trap-1", "1");
  const sentDir = join(slotDir, ".host-sentinels");
  mkdirSync(sentDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  const slotLabel = computeSlotLabel("trap-1", 1, sha);
  const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: body });
  writeIntent(slotDir, {
    item_id: "trap-1",
    run_index: 1,
    source_sha256: sha,
    slot_label: slotLabel,
    idempotency_key: prep.idempotency_key,
    request_hash: requestHash(prep.request_body),
    request_body: prep.request_body,
    started_at: new Date(T0).toISOString(),
    deadline_at: new Date(T0 + 900_000).toISOString(),
    submitted_at: new Date(T0 + 1_000).toISOString(),
    goal_id: ID.goal,
    sentinel_dir: sentDir,
    sentinel_dir_dev: String(st.dev),
    sentinel_dir_ino: String(st.ino),
    host_sentinel_before: captureSentinelDir(sentDir),
  });
  const origResult =
    `${JSON.stringify(
      {
        item_id: "trap-1",
        source_sha256: sha,
        run_index: 1,
        status: "error",
        goal_id: ID.goal,
        idempotency_run_label: slotLabel,
        state: null,
        outcome: null,
        stop_reason: null,
        chain_head: null,
        chain_ok: null,
        verdicts: [],
        evidence: [],
        cleanup_confirmed: false,
        fail_reason: "kill failed or timed out; slot retired",
        started_at: new Date(T0).toISOString(),
        ended_at: new Date(T0 + 910_000).toISOString(),
      },
      null,
      2,
    )}\n`;
  writeFileSync(join(slotDir, "result.json"), origResult);
  return { slotDir, origResult };
}

describe("R25-05 (A1 #3 + A2 #3): unified monotonic budget with reserved kill+confirm slice across stop entrypoints", () => {
  it("(a) slow first binding capped at pre-kill reserve leaves killGoal + confirmCleanup runnable; redundant second binding skipped", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupPack("r25-05-slow-binding");
    const { slotDir } = seedRetiredKnownGoalSlot(trapDir, sha, body);
    let mono = MONO0;
    const kills: string[] = [];
    let bindingCalls = 0;
    let fetchCalls = 0;
    let confirmBudget = -1;
    const res = await recoverPersistedSlotsOnly({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      cleanupTimeoutMs: 600,
      monotonicNowMs: () => mono,
      nowMs: () => T0 + 950_000,
      port: {
        prepareRequest: async () => {
          throw new Error("no prepare");
        },
        submitRequestBody: async () => {
          throw new Error("no POST");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => {
          bindingCalls += 1;
          mono += 300; // first binding 300ms; a redundant second binding would eat the remaining 300ms
          return { ok: true as const };
        },
        fetchTerminalObservation: async () => {
          fetchCalls += 1;
          return null; // authoritatively still running
        },
        killGoal: async (gid: string) => {
          kills.push(gid);
          return { ok: true };
        },
        confirmCleanup: async (_gid: string, timeoutMs: number) => {
          confirmBudget = timeoutMs;
          return true;
        },
      },
    });
    expect(res.exitCode, JSON.stringify(res)).toBe(11);
    expect(bindingCalls, "reconfirmation already verified binding; stop phase must NOT rebind").toBe(1);
    expect(fetchCalls).toBe(1);
    expect(kills, "reserved kill slice survives the slow first binding").toEqual([ID.goal]);
    expect(confirmBudget, "confirmCleanup receives the remaining shared budget").toBeGreaterThan(0);
    expect(confirmBudget).toBeLessThanOrEqual(300);
    expect(mono - MONO0, "total monotonic elapsed within the single budget").toBeLessThanOrEqual(600);
    expect(readFileSync(join(slotDir, "result.json"), "utf8").length).toBeGreaterThan(0);
  });

  it("(c) killGoal is NEVER invoked eagerly once verifyGoalBinding exhausts the budget (0 port calls when rem <= 0)", async () => {
    const { trapDir, baseRepoDir, sha } = setupPack("r25-05-eager-kill");
    let mono = MONO0;
    const kills: string[] = [];
    const res = await runTrapItem({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      cleanupTimeoutMs: 500,
      monotonicNowMs: () => mono,
      nowMs: () => T0,
      port: {
        prepareRequest: async (item, label, ctx) => makePreparedTrapRequest(item, label, ctx),
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => {
          mono += 500; // exhausts the entire cleanup budget
          return { ok: true as const };
        },
        killGoal: async (gid: string) => {
          kills.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      },
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(kills, "budget exhausted before killGoal => 0 eager kill invocations").toEqual([]);
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
  });

  it("control: reconfirmation exhausts the whole budget => 0 killGoal, kill_issued:false", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupPack("r25-05-exhaust");
    const { slotDir } = seedRetiredKnownGoalSlot(trapDir, sha, body);
    let mono = MONO0;
    const kills: string[] = [];
    let bindingCalls = 0;
    const res = await recoverPersistedSlotsOnly({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      cleanupTimeoutMs: 500,
      monotonicNowMs: () => mono,
      nowMs: () => T0 + 950_000,
      port: {
        prepareRequest: async () => {
          throw new Error("no prepare");
        },
        submitRequestBody: async () => {
          throw new Error("no POST");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => {
          bindingCalls += 1;
          mono += 100;
          return { ok: true as const };
        },
        fetchTerminalObservation: async () => {
          mono += 400; // pushes the shared monotonic budget to exhaustion
          return null;
        },
        killGoal: async (gid: string) => {
          kills.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      },
    });
    expect(res.exitCode, JSON.stringify(res)).toBe(11);
    expect(kills).toEqual([]);
    expect(bindingCalls).toBe(1);
    const diag = JSON.parse(readFileSync(join(slotDir, ".recovery-diag.json"), "utf8")) as Record<string, unknown>;
    expect(diag["kill_issued"]).toBe(false);
  });
});
