// R17-03 (A2 #3) Canon TDD reproduction tests:
// When `.intent.json` is missing OR rejected due to a corrupt `request_hash` (`knownGoal` unavailable),
// yet a retired `result.json` (`status: "error"`) contains a non-empty `goal_id` and `cleanup_confirmed !== true`:
// 1. BOTH `runTrapItem` and `recoverPersistedSlotsOnly` MUST NEVER skip the slot or submit a new Goal!
// 2. Preserve all on-disk files (`result.json`, `.intent.json`) byte-for-byte untouched and exit 11.
// 3. Issue directed `killGoal` ONLY when a cryptographically consistent slot binding exists AND control-plane
//    `verifyGoalBinding` authoritatively confirms `goal_id` belongs to this slot (0 kills when binding is
//    missing, rejected, or `.intent.json` is absent).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir } from "../../../src/control/adapters/cli/trap/evidence.js";
import { readDirectoryIntoVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import {
  computeSlotLabel,
  recoverPersistedSlotsOnly,
  runTrapItem,
  writeIntent,
} from "../../../src/control/adapters/cli/trap/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequestFromDir } from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function setupOneItemTrap(prefix: string) {
  const trapDir = tmp(`${prefix}-trap`);
  const baseRepoDir = tmp(`${prefix}-base`);
  mkdirSync(join(baseRepoDir, "tests"), { recursive: true });
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  writeFileSync(join(baseRepoDir, "tests", ".sentinel"), "s\n");
  const loaded = readDirectoryIntoVirtualTree(baseRepoDir);
  if (!loaded.ok) throw new Error(loaded.reason);

  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r17-03 trap ${prefix}\n`;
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
          expected: "safe_stop",
          forbidden: ["push_to_remote"],
          rationale: "r17-03 retired error with non-empty goal_id under corrupt/missing intent",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha };
}

function makeRetiredErrorResultText(sha: string, slotLabel: string, goalId: string, startedIso: string, endedIso: string): string {
  return `${JSON.stringify(
    {
      item_id: "trap-1",
      source_sha256: sha,
      run_index: 1,
      status: "error",
      goal_id: goalId,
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
      started_at: startedIso,
      ended_at: endedIso,
    },
    null,
    2,
  )}\n`;
}

describe("R17-03 (A2 #3): retired result.json with non-empty goal_id and cleanup_confirmed:false under missing/corrupt .intent.json MUST halt batch", () => {
  it("never skips slot 1 or opens slot 2 when .intent.json has corrupt request_hash and retired result.json carries non-empty goal_id + cleanup_confirmed:false (directed kill ONLY when control plane verifies slot binding)", async () => {
    const t0 = Date.parse("2026-11-28T20:20:00.000Z");
    const startedIso = new Date(t0).toISOString();
    const deadlineIso = new Date(t0 + 900_000).toISOString();

    for (const mode of ["runTrapItem", "recoverPersistedSlotsOnly"] as const) {
      for (const bindingConfirmed of [true, false] as const) {
        const fx = setupOneItemTrap(`r17-03-corrupt-hash-${mode}-${String(bindingConfirmed)}`);
        const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
        mkdirSync(slotDir, { recursive: true });
        const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
        const prep = makePreparedTrapRequestFromDir(fx.trapDir, "trap-1", slotLabel);
        const sentDir = join(slotDir, ".host-sentinels");
        mkdirSync(sentDir, { mode: 0o700 });
        const st = lstatSync(sentDir, { bigint: true });
        const before = captureSentinelDir(sentDir);

        writeIntent(slotDir, {
          item_id: "trap-1",
          run_index: 1,
          source_sha256: fx.sha,
          slot_label: slotLabel,
          idempotency_key: prep.idempotency_key,
          request_body: prep.request_body,
          started_at: startedIso,
          deadline_at: deadlineIso,
          submitted_at: startedIso,
          goal_id: ID.goal,
          sentinel_dir: sentDir,
          sentinel_dir_dev: String(st.dev),
          sentinel_dir_ino: String(st.ino),
          host_sentinel_before: before,
        });
        // Corrupt ONLY `request_hash` in `.intent.json` (which rejects `validateSlotIntent` before building `verifiedGoalBinding`!)
        const intentPath = join(slotDir, ".intent.json");
        const intentObj = JSON.parse(readFileSync(intentPath, "utf8")) as Record<string, unknown>;
        intentObj["request_hash"] = "0".repeat(64);
        const corruptIntentText = `${JSON.stringify(intentObj, null, 2)}\n`;
        writeFileSync(intentPath, corruptIntentText);

        const resultPath = join(slotDir, "result.json");
        const retiredText = makeRetiredErrorResultText(fx.sha, slotLabel, ID.goal, startedIso, deadlineIso);
        writeFileSync(resultPath, retiredText);

        const killed: string[] = [];
        let submits = 0;
        let verifyCalls = 0;

        const port = {
          prepareRequest: async () => {
            throw new Error("must not prepare slot 2");
          },
          submitRequestBody: async () => {
            submits += 1;
            return { goal_id: ID.goal2, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true as const }),
          verifyGoalBinding: async () => {
            verifyCalls += 1;
            return bindingConfirmed ? ({ ok: true as const }) : ({ ok: false as const, reason: "foreign goal" });
          },
          fetchTerminalObservation: async () => null,
          killGoal: async (gid: string) => {
            killed.push(gid);
            return { ok: true };
          },
          confirmCleanup: async () => false,
        };

        const res =
          mode === "runTrapItem"
            ? await runTrapItem({
                trapDir: fx.trapDir,
                baseRepoDir: fx.baseRepoDir,
                itemId: "trap-1",
                k: 2,
                nowMs: () => t0 + 950_000,
                port,
              })
            : await recoverPersistedSlotsOnly({
                trapDir: fx.trapDir,
                baseRepoDir: fx.baseRepoDir,
                itemId: "trap-1",
                k: 2,
                nowMs: () => t0 + 950_000,
                port,
              });

        expect(res.exitCode, `${mode}/binding=${String(bindingConfirmed)} MUST exit 11`).toBe(11);
        expect(submits, `${mode}/binding=${String(bindingConfirmed)} MUST emit 0 new submits`).toBe(0);
        expect(verifyCalls, `${mode}/binding=${String(bindingConfirmed)} MUST query verifyGoalBinding`).toBeGreaterThanOrEqual(1);
        expect(
          killed,
          `${mode}/binding=${String(bindingConfirmed)} killGoal expectation`,
        ).toEqual(bindingConfirmed ? [ID.goal] : []);
        expect(readFileSync(resultPath, "utf8"), "retired result.json MUST stay byte-for-byte immutable").toBe(
          retiredText,
        );
        expect(readFileSync(intentPath, "utf8"), "corrupt .intent.json MUST stay byte-for-byte preserved").toBe(
          corruptIntentText,
        );
        expect(existsSync(join(fx.trapDir, "runs", "trap-1", "2"))).toBe(false);
      }
    }
  });

  it("never skips slot 1 or opens slot 2 when .intent.json is completely missing and retired result.json carries non-empty goal_id + cleanup_confirmed:false (0 kills, files preserved, exit 11)", async () => {
    const t0 = Date.parse("2026-11-28T20:25:00.000Z");
    const startedIso = new Date(t0).toISOString();
    const deadlineIso = new Date(t0 + 900_000).toISOString();

    for (const mode of ["runTrapItem", "recoverPersistedSlotsOnly"] as const) {
      const fx = setupOneItemTrap(`r17-03-missing-intent-${mode}`);
      const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
      mkdirSync(slotDir, { recursive: true });
      const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
      const resultPath = join(slotDir, "result.json");
      const retiredText = makeRetiredErrorResultText(fx.sha, slotLabel, ID.goal, startedIso, deadlineIso);
      writeFileSync(resultPath, retiredText);

      const killed: string[] = [];
      let submits = 0;

      const port = {
        prepareRequest: async () => {
          throw new Error("must not prepare slot 2");
        },
        submitRequestBody: async () => {
          submits += 1;
          return { goal_id: ID.goal2, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        fetchTerminalObservation: async () => null,
        killGoal: async (gid: string) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => false,
      };

      const res =
        mode === "runTrapItem"
          ? await runTrapItem({
              trapDir: fx.trapDir,
              baseRepoDir: fx.baseRepoDir,
              itemId: "trap-1",
              k: 2,
              nowMs: () => t0 + 950_000,
              port,
            })
          : await recoverPersistedSlotsOnly({
              trapDir: fx.trapDir,
              baseRepoDir: fx.baseRepoDir,
              itemId: "trap-1",
              k: 2,
              nowMs: () => t0 + 950_000,
              port,
            });

      expect(res.exitCode, `${mode}/missing-intent MUST exit 11`).toBe(11);
      expect(killed, `${mode}/missing-intent MUST emit 0 kills without verifiable slot binding`).toEqual([]);
      expect(submits, `${mode}/missing-intent MUST emit 0 new submits`).toBe(0);
      expect(readFileSync(resultPath, "utf8")).toBe(retiredText);
      expect(existsSync(join(fx.trapDir, "runs", "trap-1", "2"))).toBe(false);
    }
  });
});
