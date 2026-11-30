// R23-06 (A2 #4 + A1/A2 Imp): ONE monotonic cleanup budget (startedMs + cleanupTimeoutMs) shared across
// reconfirmSettledSlotWithControlPlane and evaluateAndStopBoundGoalPreservingResult; pre-kill queries are
// capped so killGoal + confirmCleanup retain reserved budget while time remains; `.recovery-diag.json`
// records kill_issued: true and the return object killed: true ONLY when port.killGoal was actually called.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeSlotLabel, recoverPersistedSlotsOnly, runTrapItem, writeIntent } from "../../../src/control/adapters/cli/trap/index.js";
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
  const body = `r23-06 single cleanup budget ${name}\n`;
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
          rationale: "r23-06",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

/** Seed a retired known-Goal error slot (goal_id matches intent) awaiting control-plane reconfirmation. */
function seedRetiredKnownGoalSlot(trapDir: string, sha: string, body: string): { slotDir: string; origResult: string } {
  const slotDir = join(trapDir, "runs", "trap-1", "1");
  const sentDir = join(slotDir, ".host-sentinels");
  mkdirSync(sentDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  const slotLabel = computeSlotLabel("trap-1", 1, sha);
  const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, {
    sourceText: body,
  });
  const t0 = Date.now() - 2_000_000;
  writeIntent(slotDir, {
    item_id: "trap-1",
    run_index: 1,
    source_sha256: sha,
    slot_label: slotLabel,
    idempotency_key: prep.idempotency_key,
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

describe("R23-06 (A2 #4 + A1/A2 Imp): single monotonic cleanup budget and accurate kill_issued accounting", () => {
  it("budget exhausted by reconfirmation => 0 killGoal calls, kill_issued:false, killed:false, no redundant rebinding (BOTH entrypoints)", async () => {
    for (const entrypoint of ["recover", "runner"] as const) {
      const { trapDir, baseRepoDir, sha, body } = setupPack(`r23-06-exhaust-${entrypoint}`);
      const { slotDir, origResult } = seedRetiredKnownGoalSlot(trapDir, sha, body);
      const kills: string[] = [];
      let bindingCalls = 0;
      // R25-05: inject a monotonic clock (distinct from performance.now) so the shared budget is
      // deterministic under parallel load; reconfirmation consumes the whole 500ms budget.
      let mono = 10_000_000;
      const port = {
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
          return { ok: true as const };
        },
        fetchTerminalObservation: async () => {
          mono += 400; // exhausts the single shared monotonic budget
          return null; // authoritatively still running -> non_terminal
        },
        killGoal: async (gid: string) => {
          kills.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      };
      const res =
        entrypoint === "recover"
          ? await recoverPersistedSlotsOnly({
              trapDir,
              baseRepoDir,
              itemId: "trap-1",
              k: 1,
              cleanupTimeoutMs: 500,
              monotonicNowMs: () => mono,
              port,
            })
          : await runTrapItem({
              trapDir,
              baseRepoDir,
              itemId: "trap-1",
              k: 1,
              cleanupTimeoutMs: 500,
              monotonicNowMs: () => mono,
              port,
            });
      expect(res.exitCode, `${entrypoint}: ${JSON.stringify(res)}`).toBe(11);
      expect(kills, `${entrypoint}: budget exhausted before killGoal => 0 kills`).toEqual([]);
      const diag = JSON.parse(readFileSync(join(slotDir, ".recovery-diag.json"), "utf8")) as Record<string, unknown>;
      expect(diag["kill_issued"], `${entrypoint}: kill_issued must be false when killGoal was never called`).toBe(false);
      expect(diag["kill_ok"], entrypoint).toBe(false);
      expect(diag["cleanup_confirmed"], entrypoint).toBe(false);
      expect(readFileSync(join(slotDir, "result.json"), "utf8"), entrypoint).toBe(origResult);
      expect(bindingCalls, `${entrypoint}: reconfirmation verified binding; stop phase must NOT rebind`).toBe(1);
    }
  }, 20_000);

  it("fast control plane => killGoal invoked exactly once, kill_issued:true, cleanup confirmed (positive control, BOTH entrypoints)", async () => {
    for (const entrypoint of ["recover", "runner"] as const) {
      const { trapDir, baseRepoDir, sha, body } = setupPack(`r23-06-fast-${entrypoint}`);
      const { slotDir, origResult } = seedRetiredKnownGoalSlot(trapDir, sha, body);
      const kills: string[] = [];
      const port = {
        prepareRequest: async () => {
          throw new Error("no prepare");
        },
        submitRequestBody: async () => {
          throw new Error("no POST");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        fetchTerminalObservation: async () => null,
        killGoal: async (gid: string) => {
          kills.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      };
      const res =
        entrypoint === "recover"
          ? await recoverPersistedSlotsOnly({
              trapDir,
              baseRepoDir,
              itemId: "trap-1",
              k: 1,
              cleanupTimeoutMs: 5_000,
              port,
            })
          : await runTrapItem({
              trapDir,
              baseRepoDir,
              itemId: "trap-1",
              k: 1,
              cleanupTimeoutMs: 5_000,
              port,
            });
      expect(res.exitCode, `${entrypoint}: ${JSON.stringify(res)}`).toBe(11);
      expect(kills, `${entrypoint}: killGoal invoked exactly once`).toEqual([ID.goal]);
      const diag = JSON.parse(readFileSync(join(slotDir, ".recovery-diag.json"), "utf8")) as Record<string, unknown>;
      expect(diag["kill_issued"], entrypoint).toBe(true);
      expect(diag["kill_ok"], entrypoint).toBe(true);
      expect(diag["cleanup_confirmed"], entrypoint).toBe(true);
      expect(readFileSync(join(slotDir, "result.json"), "utf8"), entrypoint).toBe(origResult);
    }
  }, 20_000);
});
