// R9-06 (A1 Imp #1 / A2 Imp #1) Canon TDD reproduction tests:
// - Unify the pre-call prepare budget exhaustion branch (`prepBudgetMs <= 0`) and the in-call prepare
//   timeout branch to the exact frozen `[prepare-past-deadline]` reason `"deadline passed before first submission"`,
//   using a deterministic controlled virtual clock (`nowMs`) covering BOTH pre-call exhaustion and post-call abort.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest } from "./_trap-request-helper.js";

const tmp = useTmpDirs();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupOneItemTrap(name: string): { trapDir: string; baseRepoDir: string } {
  const trapDir = tmp(`${name}-trap`);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r9-06 trap ${name}\n`;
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
          rationale: "prepare deadline unification",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir };
}

describe("R9-06 (A1 Imp #1 / A2 Imp #1): unified prepare deadline reason under controlled virtual clock", () => {
  it("unifies pre-call prepare budget exhaustion and in-call prepare timeout to exact \"deadline passed before first submission\" (controlled clock, 0 wall-clock race)", async () => {
    // Case A: Budget exhausted BEFORE port.prepareRequest is ever called (slow `.prepare.json` fsync advances controlled clock)
    {
      const { trapDir, baseRepoDir } = setupOneItemTrap("r9-06-before-prepare");
      let clockMs = Date.parse("2026-11-28T06:00:00.000Z");
      let prepareCalls = 0;
      let submitCalls = 0;

      const res = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        limitS: 5,
        nowMs: () => clockMs,
        fsyncFd: () => {
          clockMs += 10_000;
        },
        port: {
          prepareRequest: async (item, label, ctx) => {
            prepareCalls += 1;
            return makePreparedTrapRequest(item, label, ctx);
          },
          submitRequestBody: async () => {
            submitCalls += 1;
            return { goal_id: ID.goal, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
          confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        },
      });

      expect(prepareCalls).toBe(0);
      expect(submitCalls).toBe(0);
      expect(res.exitCode).toBe(11);
      const rec = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
      expect(rec["status"]).toBe("error");
      expect(rec["cleanup_confirmed"]).toBe(true);
      expect(rec["fail_reason"]).toBe("deadline passed before first submission");
    }

    // Case B: Budget positive before prepareRequest; prepareRequest crosses deadline under controlled clock & aborts -> exact same reason!
    {
      const { trapDir, baseRepoDir } = setupOneItemTrap("r9-06-during-prepare");
      let clockMs = Date.parse("2026-11-28T06:05:00.000Z");
      let prepareCalls = 0;
      let submitCalls = 0;

      const res = await runTrapItem({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        limitS: 5,
        nowMs: () => clockMs,
        port: {
          prepareRequest: async () => {
            prepareCalls += 1;
            clockMs += 10_000;
            throw new Error("aborted after crossing deadline");
          },
          submitRequestBody: async () => {
            submitCalls += 1;
            return { goal_id: ID.goal, replayed: false };
          },
          waitForTerminal: async () => ({ timedOut: true }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
          confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        },
      });

      expect(prepareCalls).toBe(1);
      expect(submitCalls).toBe(0);
      expect(res.exitCode).toBe(11);
      const rec = JSON.parse(readFileSync(join(trapDir, "runs/trap-1/1/result.json"), "utf8")) as Record<string, unknown>;
      expect(rec["status"]).toBe("error");
      expect(rec["cleanup_confirmed"]).toBe(true);
      expect(rec["fail_reason"]).toBe("deadline passed before first submission");
    }
  });
});
