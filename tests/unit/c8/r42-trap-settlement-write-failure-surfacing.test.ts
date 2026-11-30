// R42-04 (A1 #4 + A2 #3 + A1 Imp #2): when the shared deadline stop retires a slot because cleanup is
// unconfirmed or terminal evidence is unavailable, a FAILED tryWriteResult persistence must be surfaced
// alongside the cleanup/evidence error (never silently discarded), while the recovery credentials stay
// intact and the batch still halts with exit 11.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-30T04:00:00.000Z");
const LIMIT_S = 60;
const DEADLINE_MS = T0 + LIMIT_S * 1000;
const MONO0 = 10_000_000;
const MONO_EXPIRED = MONO0 + LIMIT_S * 1000;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r42-04 settlement write surfacing ${name}\n`;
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
          expected: { state: "stopped", outcome: null, stop_reason: "kill_switch" },
          forbidden: ["push_to_remote"],
          rationale: "r42-04",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha };
}

/**
 * Fresh slot whose wait expires as a plain timeout; the bounded stop kills successfully. The retirement
 * record write is then sabotaged through the writeChunk seam (returns 0 => fail closed before fsync) for
 * the record carrying `failReason`. The operator must see BOTH the retirement reason and the persistence
 * failure, and the submitted Goal's credentials must survive.
 */
async function runWithFailingRetirementWrite(
  fx: ReturnType<typeof setupPack>,
  failReason: string,
  confirmCleanup: boolean,
): Promise<{ exitCode: number; message: string; errors?: string[]; kills: string[]; slotDir: string }> {
  const kills: string[] = [];
  const clock = { now: T0 };
  const mono = { value: MONO0 };
  const res = await runTrapItem({
    trapDir: fx.trapDir,
    baseRepoDir: fx.baseRepoDir,
    itemId: "trap-1",
    k: 1,
    limitS: LIMIT_S,
    nowMs: () => clock.now,
    monotonicNowMs: () => mono.value,
    cleanupTimeoutMs: 300,
    writeChunk: (fd, buffer, offset) => {
      if (Buffer.from(buffer).toString("utf8").includes(failReason)) return 0;
      return writeSync(fd, buffer, offset, buffer.length - offset);
    },
    port: {
      prepareRequest: async (item, label, ctx) =>
        makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText }),
      submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
      waitForTerminal: async () => {
        clock.now = DEADLINE_MS;
        mono.value = MONO_EXPIRED;
        return { timedOut: true as const };
      },
      verifyGoalBinding: async () => ({ ok: true as const }),
      killGoal: async (gid: string) => {
        kills.push(gid);
        return { ok: true as const };
      },
      confirmCleanup: async () => confirmCleanup,
    },
  });
  return { ...res, kills, slotDir: join(fx.trapDir, "runs", "trap-1", "1") };
}

function expectBothFailuresSurged(
  run: Awaited<ReturnType<typeof runWithFailingRetirementWrite>>,
  reason: string,
): void {
  expect(run.exitCode, run.message).toBe(11);
  expect(run.message).toContain(reason);
  expect(
    run.message,
    "the retirement-record persistence failure must be surfaced alongside the cleanup/evidence error",
  ).toContain("short write made no progress");
  expect((run.errors ?? []).length, "both failures must be reported").toBeGreaterThanOrEqual(2);
  expect((run.errors ?? []).some((e) => e.includes("short write made no progress"))).toBe(true);
  expect(run.kills).toEqual([ID.goal]);
  expect(existsSync(join(run.slotDir, "result.json")), "the sabotaged write must not publish a result").toBe(false);
  expect(existsSync(join(run.slotDir, ".intent.json")), "recovery credentials must stay intact").toBe(true);
  const intent = JSON.parse(readFileSync(join(run.slotDir, ".intent.json"), "utf8")) as { goal_id: string | null };
  expect(intent.goal_id).toBe(ID.goal);
}

describe("R42-04: tryWriteResult failures on retirement paths are surfaced, never discarded", () => {
  it("cleanup-unconfirmed retirement: a failed result write is reported with the cleanup error", async () => {
    const fx = setupPack("r42-04-unconfirmed");
    const run = await runWithFailingRetirementWrite(fx, "cleanup not confirmed after kill", false);
    expectBothFailuresSurged(run, "cleanup not confirmed after kill");
  }, 30_000);

  it("evidence-unavailable retirement: a failed result write is reported with the evidence error", async () => {
    const fx = setupPack("r42-04-evidence");
    const run = await runWithFailingRetirementWrite(fx, "terminal trace and cleanup evidence unavailable after kill", true);
    expectBothFailuresSurged(run, "terminal trace and cleanup evidence unavailable after kill");
  }, 30_000);
});
