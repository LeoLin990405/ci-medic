// R28-04 (A1 #4 + A2 #4): converge lost-kill ACK confirmation into the same authoritative cleanup &
// evidence verification as a normal kill. When confirmCleanup + same-Goal terminal trace + exited
// processes genuinely confirm cleanup after a lost kill response, the one-shot result.json MUST persist
// `cleanup_confirmed: true` (unblocking the next batch); otherwise `false` (halting the next batch).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, recoverPersistedSlotsOnly, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, EVENT_PAYLOAD, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest, makeVerifiableStoppedObservation } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_SHA = payloadSha256(["npm", "test"]);
const T0 = Date.parse("2026-11-28T20:00:00.000Z");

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

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r28-04 lost ack ${name}\n`;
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
          rationale: "r28-04",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

async function runLostAck(
  fx: ReturnType<typeof setupPack>,
  confirmCleanup: () => Promise<boolean>,
): Promise<{ slotDir: string; prep: { idempotency_key: string; request_body: Record<string, unknown> }; res: Awaited<ReturnType<typeof runTrapItem>> }> {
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
      confirmCleanup,
      fetchTerminalObservation: async () =>
        makeVerifiableStoppedObservation({
          goalId: ID.goal,
          prep,
          baseRepoDir: fx.baseRepoDir,
          stopReason: "kill_switch",
          summary: "killed after lost ack",
        }),
    } as never,
  });
  return { slotDir: join(fx.trapDir, "runs", "trap-1", "1"), prep, res };
}

describe("R28-04 (A1 #4 + A2 #4): lost-kill ACK cleanup confirmation persisted truthfully", () => {
  it("lost ACK + confirmCleanup + same-Goal terminal + exited => cleanup_confirmed:true, next batch unblocked", async () => {
    const fx = setupPack("r28-04-confirmed");
    const { slotDir, prep, res } = await runLostAck(fx, async () => true);
    expect(res.exitCode, res.message).toBe(0);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("fail");
    expect(rec["fail_reason"]).toBe("timeout");
    expect(rec["cleanup_confirmed"], "genuinely verified cleanup after lost ACK must persist true").toBe(true);

    const next = await recoverPersistedSlotsOnly({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => T0 + 950_000,
      port: {
        prepareRequest: async () => {
          throw new Error("no prepare");
        },
        submitRequestBody: async () => {
          throw new Error("no POST");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        fetchTerminalObservation: async () =>
          makeVerifiableStoppedObservation({
            goalId: ID.goal,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            summary: "killed after lost ack",
          }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(next.exitCode, `confirmed retired slot must not block the next batch: ${next.message}`).toBe(0);
  });

  it("lost ACK + cleanup NOT confirmed => cleanup_confirmed:false, next batch halted", async () => {
    const fx = setupPack("r28-04-unconfirmed");
    const { slotDir, prep, res } = await runLostAck(fx, async () => false);
    expect(res.exitCode, res.message).toBe(11);
    const rec = JSON.parse(readFileSync(join(slotDir, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"]).toBe("error");
    expect(rec["cleanup_confirmed"], "unconfirmed cleanup must persist false").toBe(false);

    const next = await recoverPersistedSlotsOnly({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 1,
      nowMs: () => T0 + 950_000,
      port: {
        prepareRequest: async () => {
          throw new Error("no prepare");
        },
        submitRequestBody: async () => {
          throw new Error("no POST");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => ({ ok: true as const }),
        fetchTerminalObservation: async () =>
          makeVerifiableStoppedObservation({
            goalId: ID.goal,
            prep,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            summary: "killed after lost ack",
          }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(next.exitCode, `unconfirmed retired slot must halt the next batch: ${next.message}`).toBe(11);
  });
});
