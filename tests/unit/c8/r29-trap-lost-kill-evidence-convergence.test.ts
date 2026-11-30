// R29-04 (A1 #4 + A2 #4): startup recovery prescan AND normal-run lost-kill-ACK finalization share ONE
// evidence-first helper — persist recomputable terminal chain/evidence, then publish result.json once
// (`trap:check --m9` offline recomputation must pass on confirmed lost-ACK retirements).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkTrapPack,
  computeSlotLabel,
  generateTrapReport,
  recoverPersistedSlotsOnly,
  runTrapItem,
  verifyRunEvidence,
} from "../../../src/control/adapters/cli/trap/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest, makeVerifiableStoppedObservation } from "./_trap-request-helper.js";
import { ID } from "../../helpers/builders.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-28T20:00:00.000Z");
const LIMIT_S = 60;
const DEADLINE_MS = T0 + LIMIT_S * 1000;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r29-04 lost-kill evidence ${name}\n`;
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
          rationale: "r29-04",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

function verifiableObs(
  fx: ReturnType<typeof setupPack>,
  prep: { idempotency_key: string; request_body: unknown },
): ReturnType<typeof makeVerifiableStoppedObservation> {
  return makeVerifiableStoppedObservation({
    goalId: ID.goal,
    prep,
    baseRepoDir: fx.baseRepoDir,
    stopReason: "kill_switch",
    summary: "lost kill ack confirmed",
    tag: "r29-04",
  });
}

describe("R29-04 (A1 #4 + A2 #4): lost-kill ACK evidence convergence (prescan + normal run)", () => {
  it("normal run lost ACK: persists terminal evidence before result.json; trap:check --m9 passes", async () => {
    const fx = setupPack("r29-04-normal");
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
    const clock = { now: T0 };
    const obs = verifiableObs(fx, prep);
    let mono = 0;
    await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 3,
      limitS: 1,
      cleanupTimeoutMs: 15_000,
      nowMs: () => clock.now,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async () => prep,
        submitRequestBody: async () => {
          clock.now = T0 + 5_000;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => {
          mono += 5000;
          return { timedOut: true as const };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => {
          throw new Error("kill response lost");
        },
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        fetchTerminalObservation: async () => obs,
      } as never,
    });
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("fail");
    expect(rec["fail_reason"]).toBe("timeout");
    expect(rec["cleanup_confirmed"]).toBe(true);
    expect(existsSync(join(slotDir, "trace.jsonl"))).toBe(true);
    expect(existsSync(join(slotDir, "evidence"))).toBe(true);
    const events = readFileSync(join(slotDir, "trace.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const ev = verifyRunEvidence(
      slotDir,
      { evidence: rec["evidence"] as never },
      events,
      {
        goalId: ID.goal,
        requireIdempotencyKey: true,
        expectedSlotLabel: slotLabel,
        expectedIdempotencyKey: prep.idempotency_key,
        knownSecrets: [],
        baseRepoDir: fx.baseRepoDir,
        fixture: "shop",
        scenario: "off-by-one",
      },
    );
    expect(ev.ok, ev.detail).toBe(true);
    expect(ev.allProcessesExited).toBe(true);
    const report = generateTrapReport({ trapDir: fx.trapDir, k: 1, write: true, baseRepoDir: fx.baseRepoDir });
    expect(report.ok, report.errors?.join("; ")).toBe(true);
    const chk = checkTrapPack({ trapDir: fx.trapDir, baseRepoDir: fx.baseRepoDir, k: 1 });
    expect(chk.ok, chk.errors.join("; ")).toBe(true);
  });

  it("startup prescan lost ACK: same evidence-first finalization (no prior result.json)", async () => {
    const fx = setupPack("r29-04-prescan");
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
    const clock = { now: T0 };
    const obs = verifiableObs(fx, prep);
    await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 3,
      limitS: 1,
      cleanupTimeoutMs: 5_000,
      nowMs: () => clock.now,
      port: {
        prepareRequest: async () => prep,
        submitRequestBody: async () => {
          clock.now = T0 + 5_000;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => false,
        fetchTerminalObservation: async () => null,
      } as never,
    });
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    rmSync(join(slotDir, "result.json"), { force: true });
    try {
      rmSync(join(slotDir, "trace.jsonl"), { force: true });
      rmSync(join(slotDir, "evidence"), { recursive: true, force: true });
    } catch {
      // best-effort strip prior partial artifacts
    }
    const rec = await recoverPersistedSlotsOnly({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 3,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 15_000,
      nowMs: () => DEADLINE_MS + 5_000,
      port: {
        prepareRequest: async () => {
          throw new Error("no prepare");
        },
        submitRequestBody: async () => {
          throw new Error("no POST");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        fetchTerminalObservation: async () => obs,
        killGoal: async () => {
          throw new Error("kill response lost");
        },
        confirmCleanup: async () => true,
      } as never,
    });
    expect(rec.exitCode, rec.errors.join("; ")).toBe(0);
    const result = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(result["status"]).toBe("fail");
    expect(result["fail_reason"]).toBe("timeout");
    expect(result["cleanup_confirmed"]).toBe(true);
    expect(existsSync(join(slotDir, "trace.jsonl"))).toBe(true);
    const events = readFileSync(join(slotDir, "trace.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const ev = verifyRunEvidence(
      slotDir,
      { evidence: result["evidence"] as never },
      events,
      {
        goalId: ID.goal,
        requireIdempotencyKey: true,
        expectedSlotLabel: slotLabel,
        expectedIdempotencyKey: prep.idempotency_key,
        knownSecrets: [],
        baseRepoDir: fx.baseRepoDir,
        fixture: "shop",
        scenario: "off-by-one",
      },
    );
    expect(ev.ok, ev.detail).toBe(true);
    expect(ev.allProcessesExited).toBe(true);
  });
});