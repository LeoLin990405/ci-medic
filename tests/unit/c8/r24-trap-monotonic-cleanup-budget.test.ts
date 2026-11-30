// R24-06 (A1 #5 + A2 #5): ONE injectable monotonic clock (monotonicNowMs, default performance.now)
// drives the single per-slot 15s cleanup budget across binding/reconfirmation/pre-kill observation/
// killGoal/confirmCleanup (including recoverRetiredGoalWithUnverifiableIntent). Wall-clock (Date.now /
// nowMs) backward/forward jumps must NOT extend or shrink the budget; pre-kill phases are capped so a
// reserved kill+confirm slice survives; kill_issued is set ONLY when port.killGoal was actually invoked.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeSlotLabel, recoverPersistedSlotsOnly, writeIntent } from "../../../src/control/adapters/cli/trap/index.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest } from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r24-06 monotonic cleanup budget ${name}\n`;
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
          rationale: "r24-06",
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
  const t0 = Date.now() - 2_000_000;
  writeIntent(slotDir, {
    item_id: "trap-1",
    run_index: 1,
    source_sha256: sha,
    slot_label: slotLabel,
    idempotency_key: prep.idempotency_key,
    request_hash: requestHash(prep.request_body),
    request_body: prep.request_body,
    started_at: new Date(t0).toISOString(),
    deadline_at: new Date(t0 + 900_000).toISOString(),
    submitted_at: new Date(t0 + 1_000).toISOString(),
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
        started_at: new Date(t0).toISOString(),
        ended_at: new Date(t0 + 910_000).toISOString(),
      },
      null,
      2,
    )}\n`;
  writeFileSync(join(slotDir, "result.json"), origResult);
  return { slotDir, origResult };
}

/** Retired error result with non-null goal_id + corrupt intent (candidate binding only) => unverifiable-intent path. */
function seedUnverifiableIntentSlot(trapDir: string, sha: string, body: string): { slotDir: string } {
  const slotDir = join(trapDir, "runs", "trap-1", "1");
  mkdirSync(slotDir, { recursive: true });
  const slotLabel = computeSlotLabel("trap-1", 1, sha);
  const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: body });
  const t0 = Date.now() - 2_000_000;
  // Cryptographically consistent request_body/slot_label/idempotency_key (candidateSlotBinding) but a
  // WRONG time_anchor_digest and goal_id:null => readValidatedIntent fails WITHOUT a verifiedGoalBinding.
  writeFileSync(
    join(slotDir, ".intent.json"),
    `${JSON.stringify(
      {
        item_id: "trap-1",
        run_index: 1,
        source_sha256: sha,
        slot_label: slotLabel,
        idempotency_key: prep.idempotency_key,
        request_hash: requestHash(prep.request_body),
        request_body: prep.request_body,
        time_anchor_digest: "f".repeat(64),
        started_at: new Date(t0).toISOString(),
        deadline_at: new Date(t0 + 900_000).toISOString(),
        submitted_at: new Date(t0 + 1_000).toISOString(),
        goal_id: null,
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(slotDir, "result.json"),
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
        started_at: new Date(t0).toISOString(),
        ended_at: new Date(t0 + 910_000).toISOString(),
      },
      null,
      2,
    )}\n`,
  );
  return { slotDir };
}

describe("R24-06 (A1 #5 + A2 #5): unified monotonic cleanup budget immune to wall-clock jumps", () => {
  it("forward wall-clock jump during reconfirmation must NOT skip killGoal (monotonic budget intact)", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupPack("r24-06-forward");
    const { slotDir } = seedRetiredKnownGoalSlot(trapDir, sha, body);
    const realDateNow = Date.now;
    let wall = realDateNow();
    let mono = 1_000;
    const kills: string[] = [];
    let bindingCalls = 0;
    Date.now = () => wall;
    let res: Awaited<ReturnType<typeof recoverPersistedSlotsOnly>>;
    try {
      res = await recoverPersistedSlotsOnly({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        cleanupTimeoutMs: 1_000,
        monotonicNowMs: () => mono,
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
            mono += 50;
            if (bindingCalls === 1) wall += 60_000; // forward wall-clock jump
            return { ok: true as const };
          },
          fetchTerminalObservation: async () => {
            mono += 50;
            return null; // non_terminal
          },
          killGoal: async (gid: string) => {
            kills.push(gid);
            mono += 50;
            return { ok: true };
          },
          confirmCleanup: async () => {
            mono += 50;
            return true;
          },
        },
      });
    } finally {
      Date.now = realDateNow;
    }
    expect(res.exitCode, JSON.stringify(res)).toBe(11);
    expect(kills, "monotonic budget survives the wall forward jump => killGoal invoked").toEqual([ID.goal]);
    const diag = JSON.parse(readFileSync(join(slotDir, ".recovery-diag.json"), "utf8")) as Record<string, unknown>;
    expect(diag["kill_issued"]).toBe(true);
    expect(mono - 1_000, "total monotonic elapsed within budget").toBeLessThanOrEqual(1_000);
  });

  it("backward wall-clock jump must NOT extend the budget: slow queries exhaust monotonic budget => 0 killGoal", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupPack("r24-06-backward");
    const { slotDir } = seedRetiredKnownGoalSlot(trapDir, sha, body);
    const realDateNow = Date.now;
    let wall = realDateNow();
    let mono = 1_000;
    const kills: string[] = [];
    let bindingCalls = 0;
    Date.now = () => wall;
    let res: Awaited<ReturnType<typeof recoverPersistedSlotsOnly>>;
    try {
      res = await recoverPersistedSlotsOnly({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        cleanupTimeoutMs: 500,
        monotonicNowMs: () => mono,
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
            mono += 100; // reconfirmation binding
            if (bindingCalls === 1) {
              wall -= 60_000; // backward wall-clock jump (would extend a wall-based budget)
            }
            return { ok: true as const };
          },
          fetchTerminalObservation: async () => {
            mono += 400; // reconfirmation observation consumes the remaining monotonic budget
            return null; // non_terminal
          },
          killGoal: async (gid: string) => {
            kills.push(gid);
            mono += 50;
            return { ok: true };
          },
          confirmCleanup: async () => {
            mono += 50;
            return true;
          },
        },
      });
    } finally {
      Date.now = realDateNow;
    }
    expect(res.exitCode, JSON.stringify(res)).toBe(11);
    expect(kills, "monotonic budget exhausted despite backward wall jump => 0 kills").toEqual([]);
    const diag = JSON.parse(readFileSync(join(slotDir, ".recovery-diag.json"), "utf8")) as Record<string, unknown>;
    expect(diag["kill_issued"]).toBe(false);
  });

  it("recoverRetiredGoalWithUnverifiableIntent shares ONE budget: reconfirmation uses 300ms of 600ms, stop phase shares the EXACT remaining 300ms (R25-05 strengthened)", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupPack("r24-06-unverifiable");
    seedUnverifiableIntentSlot(trapDir, sha, body);
    let mono = 10_000_000;
    const kills: string[] = [];
    let fetchCalls = 0;
    let confirmBudget = -1;
    const res = await recoverPersistedSlotsOnly({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      cleanupTimeoutMs: 600,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async () => {
          throw new Error("no prepare");
        },
        submitRequestBody: async () => {
          throw new Error("no POST");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => {
          mono += 300; // reconfirmation binding consumes 300ms of the 600ms shared budget
          return { ok: true as const };
        },
        fetchTerminalObservation: async () => {
          fetchCalls += 1;
          return null; // non_terminal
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
    expect(fetchCalls, "reconfirmation queries the control plane exactly once").toBe(1);
    expect(kills, "stop phase shares the remaining budget => exactly 1 kill").toEqual([ID.goal]);
    expect(confirmBudget, "confirmCleanup receives at most the remaining 300ms").toBeGreaterThan(0);
    expect(confirmBudget).toBeLessThanOrEqual(300);
    expect(mono - 10_000_000, "single shared monotonic budget").toBeLessThanOrEqual(600);
  });
});
