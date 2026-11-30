// R30-03: verify full binding + verifyRunEvidence BEFORE overwriting live evidence; real trap:check --m9.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { makePreparedTrapRequest, makeVerifiableStoppedObservation, seedAnchoredSlotIntent } from "./_trap-request-helper.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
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
  const body = `r30-03 lost-kill guard ${name}\n`;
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
          rationale: "r30-03",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

describe("R30-03: lost-kill evidence guard", () => {
  it("mismatched slot idempotency on terminal obs preserves pre-existing trace and exits 11", async () => {
    const fx = setupPack("r30-03-idempotency");
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    // Deadline stays inside limitS so recovery does not stop at the max-window gate.
    // Wall clock is still before deadline; the monotonic jump expires the wait and enters lost-ACK kill.
    seedAnchoredSlotIntent(slotDir, {
      item_id: "trap-1",
      run_index: 1,
      source_sha256: fx.sha,
      slot_label: slotLabel,
      idempotency_key: prep.idempotency_key,
      request_body: prep.request_body,
      started_at: new Date(T0).toISOString(),
      deadline_at: new Date(T0 + 30_000).toISOString(),
      submitted_at: new Date(T0 + 1_000).toISOString(),
      goal_id: ID.goal,
    });
    const priorTrace = '{"prior":"evidence"}\n';
    writeFileSync(join(slotDir, "trace.jsonl"), priorTrace);
    const wrongPrep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, "wrong-slot-label", { sourceText: fx.body });
    const obs = makeVerifiableStoppedObservation({ goalId: ID.goal, prep: wrongPrep, baseRepoDir: fx.baseRepoDir, tag: "r30-03-wrong" });
    let mono = 0;
    let bindingChecks = 0;
    let killCalls = 0;
    let fetchCalls = 0;
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: 60,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async () => prep,
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => {
          mono += 120_000;
          return { timedOut: true as const };
        },
        verifyGoalBinding: async () => {
          bindingChecks += 1;
          return { ok: true as const };
        },
        killGoal: async () => {
          killCalls += 1;
          throw new Error("kill response lost");
        },
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        fetchTerminalObservation: async () => {
          fetchCalls += 1;
          return obs;
        },
      } as never,
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).not.toContain("exceeds max trap window");
    expect(bindingChecks, res.message).toBeGreaterThan(0);
    expect(killCalls, res.message).toBe(1);
    expect(fetchCalls, res.message).toBeGreaterThan(0);
    expect(readFileSync(join(slotDir, "trace.jsonl"), "utf8")).toBe(priorTrace);
    expect(existsSync(join(slotDir, "evidence", "integration.json")), "binding mismatch must roll staged evidence back").toBe(false);
  });

  it("lost ACK with verifyRunEvidence.ok false does not publish cleanup_confirmed true result", async () => {
    const fx = setupPack("r30-03-ev-fail");
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
    const wrongPrep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, "wrong-label", { sourceText: fx.body });
    const obs = makeVerifiableStoppedObservation({ goalId: ID.goal, prep: wrongPrep, baseRepoDir: fx.baseRepoDir, tag: "r30-03-ev" });
    let mono = 0;
    let killCalls = 0;
    let fetchCalls = 0;
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: 60,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async () => prep,
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => {
          mono += 120_000;
          return { timedOut: true as const };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => {
          killCalls += 1;
          throw new Error("kill response lost");
        },
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        fetchTerminalObservation: async () => {
          fetchCalls += 1;
          return obs;
        },
      } as never,
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(res.message).not.toContain("exceeds max trap window");
    expect(killCalls, res.message).toBe(1);
    expect(fetchCalls, res.message).toBeGreaterThan(0);
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    expect(existsSync(join(slotDir, "result.json")), res.message).toBe(true);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["cleanup_confirmed"]).not.toBe(true);
  });
});