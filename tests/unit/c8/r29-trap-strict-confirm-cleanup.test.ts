// R29-03 (A1 #5 + A2 #3): `TrapExecutionPort.confirmCleanup` MUST be consumed with strict `res === true`.
// Truthy non-boolean returns (e.g. `"false"`, `{}`) stay unconfirmed: preserve stop obligations, never
// persist `cleanup_confirmed: true`, and never skip targeted stop / batch unblock.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, recoverPersistedSlotsOnly, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, EVENT_PAYLOAD, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { bindTraceToSlot, makePreparedTrapRequest, seedAnchoredSlotIntent } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_SHA = payloadSha256(["npm", "test"]);
const T0 = Date.parse("2026-11-28T20:00:00.000Z");
const LIMIT_S = 60;
const DEADLINE_MS = T0 + LIMIT_S * 1000;
const MONO0 = 10_000_000;
const WAIT_DEADLINE_MONO = MONO0 + LIMIT_S * 1000;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeChainedTrace(goalId: string, specs: Array<{ type: string; payload: Record<string, unknown> }>): Record<string, unknown>[] {
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return specs.map((ev, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
    const env: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: typeof ev.payload["task_id"] === "string" ? ev.payload["task_id"] : null,
      causation_id: seq === 1 ? null : prevId,
      type: ev.type,
      v: 1,
      actor: (EVENT_ACTOR as Record<string, { ok: string }>)[ev.type]!.ok,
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

function receivedPayload(): Record<string, unknown> {
  return buildSmallFixedEventStream({ goalId: ID.goal, argvSha256: ACC_SHA })[0]!["payload"] as Record<string, unknown>;
}

function cleanTerminalObs(prep: { idempotency_key: string; request_body: unknown }): Record<string, unknown> {
  const trace = makeChainedTrace(ID.goal, [
    { type: "goal.received", payload: receivedPayload() },
    { type: "goal.stopped", payload: EVENT_PAYLOAD["goal.stopped"]() as Record<string, unknown> },
  ]);
  return {
    state: "stopped",
    outcome: null,
    stop_reason: "kill_switch",
    summary: "killed after lost ack",
    events: bindTraceToSlot(trace, prep),
    lifecycleRecords: [],
  };
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r29-03 strict confirm ${name}\n`;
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
          rationale: "r29-03",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

describe("R29-03 (A1 #5 + A2 #3): strict confirmCleanup === true", () => {
  it("lost kill receipt: truthy non-boolean confirmCleanup must NOT persist cleanup_confirmed:true", async () => {
    const fx = setupPack("r29-03-lost-ack");
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
    const clock = { now: T0 };
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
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
        killGoal: async () => {
          throw new Error("kill response lost");
        },
        confirmCleanup: async () => "false" as unknown as boolean,
        fetchTerminalObservation: async () => cleanTerminalObs(prep),
      } as never,
    });
    expect(res.exitCode).toBe(11);
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    expect(existsSync(join(slotDir, "result.json"))).toBe(true);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["cleanup_confirmed"], "JS-truthy string must stay unconfirmed").not.toBe(true);
    expect(String(rec["fail_reason"] ?? "")).not.toMatch(/cleanup confirmed after lost kill response/);
  });

  it("normal kill receipt: truthy object confirmCleanup must NOT unblock batch", async () => {
    const fx = setupPack("r29-03-normal-kill");
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
    const clock = { now: T0 };
    const mono = { value: MONO0 };
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 5_000,
      nowMs: () => clock.now,
      monotonicNowMs: () => mono.value,
      port: {
        prepareRequest: async () => prep,
        submitRequestBody: async () => {
          clock.now = T0 + 1_000;
          return { goal_id: ID.goal, replayed: false };
        },
        waitForTerminal: async () => {
          mono.value = WAIT_DEADLINE_MONO + 1;
          clock.now = DEADLINE_MS + 1;
          return { timedOut: true as const };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => ({ ok: true }) as unknown as Promise<boolean>,
        fetchTerminalObservation: async () => null,
      } as never,
    });
    expect(res.exitCode).toBe(11);
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["cleanup_confirmed"], "object truthy must not count as strict true").not.toBe(true);
  });

  it("pre-stop reconfirm: truthy confirmCleanup must NOT skip expired targeted stop on recovered slot", async () => {
    const fx = setupPack("r29-03-prescan");
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: fx.body });
    seedAnchoredSlotIntent(slotDir, {
      item_id: "trap-1",
      run_index: 1,
      source_sha256: fx.sha,
      slot_label: slotLabel,
      idempotency_key: prep.idempotency_key,
      request_body: prep.request_body,
      started_at: new Date(T0).toISOString(),
      deadline_at: new Date(DEADLINE_MS).toISOString(),
      submitted_at: new Date(T0 + 1_000).toISOString(),
      goal_id: ID.goal,
    });
  const kills: string[] = [];
    const rec = await recoverPersistedSlotsOnly({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: LIMIT_S,
      cleanupTimeoutMs: 8_000,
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
        fetchTerminalObservation: async () => cleanTerminalObs(prep),
        killGoal: async (gid: string) => {
          kills.push(gid);
          return { ok: true as const };
        },
        confirmCleanup: async () => 1 as unknown as Promise<boolean>,
      } as never,
    });
    expect(rec.exitCode, rec.errors.join("; ")).toBe(11);
    expect(kills, "kill still runs; only strict true may persist confirmed cleanup").toContain(ID.goal);
    const result = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(result["cleanup_confirmed"]).toBe(false);
  });
});