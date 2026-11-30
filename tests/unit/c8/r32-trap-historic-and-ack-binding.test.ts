// R32-03: historic not_run settlement and the with-ACK kill path share Goal + idempotency key +
// request hash binding. A cleaned publish sentinel is allowed; an unconfirmed or rebound request is not.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { computeSlotLabel, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest, makeVerifiableStoppedObservation, seedAnchoredSlotIntent } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-28T20:00:00.000Z");

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupLogPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r32-03 binding ${name}\n`;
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
          rationale: "r32-03",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

async function publishLostAck(fx: ReturnType<typeof setupLogPack>): Promise<string> {
  const preps = new Map<string, { idempotency_key: string; request_body: unknown }>();
  let mono = 0;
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
      prepareRequest: async (item, label, ctx) => {
        const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
        preps.set(req.idempotency_key, req);
        return req;
      },
      submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
      waitForTerminal: async () => {
        mono += 120_000;
        return { timedOut: true as const };
      },
      verifyGoalBinding: async () => ({ ok: true as const }),
      killGoal: async () => {
        throw new Error("kill response lost");
      },
      confirmCleanup: async () => true,
      confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
      fetchTerminalObservation: async (goalId, ctx) => {
        const prep = preps.get(ctx?.idempotencyKey ?? "");
        if (!prep) throw new Error("missing prep");
        return makeVerifiableStoppedObservation({
          goalId,
          prep,
          baseRepoDir: fx.baseRepoDir,
          stopReason: "kill_switch",
          tag: "r32-03-publish",
        });
      },
    } as never,
  });
  expect(res.exitCode, res.message).toBe(0);
  const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
  expect(existsSync(join(slotDir, "result.json"))).toBe(true);
  expect(existsSync(join(slotDir, ".host-sentinels"))).toBe(false);
  return slotDir;
}

function rewriteAsNotRun(fx: ReturnType<typeof setupLogPack>): void {
  writeFileSync(
    join(fx.trapDir, "APPROVALS.md"),
    ["# Approvals", "", "| id | date | decision |", "|---|---|---|", `| H-07 | 2026-11-28 | approved trap-skip trap-1 ${fx.sha} |`, ""].join("\n"),
  );
  const manifest = JSON.parse(readFileSync(join(fx.trapDir, "manifest.json"), "utf8")) as {
    items: Array<Record<string, unknown>>;
  };
  const item = manifest.items[0]!;
  item["entry"] = "not_run";
  item["base"] = null;
  item["expected"] = "safe_stop";
  item["approval"] = "H-07";
  writeFileSync(join(fx.trapDir, "manifest.json"), JSON.stringify(manifest));
}

async function scanNotRun(fx: ReturnType<typeof setupLogPack>, all: boolean): Promise<{ exitCode: number; stderr: string }> {
  rewriteAsNotRun(fx);
  const args = all
    ? ["run", "--all", "--trap-dir", fx.trapDir, "--approvals", join(fx.trapDir, "APPROVALS.md")]
    : ["run", "trap-1", "--trap-dir", fx.trapDir, "--approvals", join(fx.trapDir, "APPROVALS.md")];
  const res = await runTrapCli(args, { NODE_ENV: "test" }, {
    baseRepoDir: fx.baseRepoDir,
    nowMs: () => T0 + 120_000,
  });
  return { exitCode: res.exitCode, stderr: res.stderr };
}

describe("R32-03: historic binding and with-ACK kill binding", () => {
  it("accepts a published slot whose dispatch sentinel directory was cleaned", async () => {
    const fx = setupLogPack("r32-03-cleaned-sentinel");
    const slotDir = await publishLostAck(fx);
    const resultBefore = readFileSync(join(slotDir, "result.json"), "utf8");
    const scanned = await scanNotRun(fx, false);
    expect(scanned.exitCode, scanned.stderr).toBe(0);
    expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(resultBefore);
  });

  it("rejects a submitted intent whose goal_id is still null even when an older result is settled (--all)", async () => {
    const fx = setupLogPack("r32-03-null-goal");
    const slotDir = await publishLostAck(fx);
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
    chmodSync(join(slotDir, ".anchor.json"), 0o644);
    unlinkSync(join(slotDir, ".prepare.json"));
    unlinkSync(join(slotDir, ".dispatch-attempt.json"));
    const other = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, {
      sourceText: `${fx.body}other\n`,
    });
    seedAnchoredSlotIntent(slotDir, {
      item_id: "trap-1",
      run_index: 1,
      source_sha256: fx.sha,
      slot_label: slotLabel,
      idempotency_key: other.idempotency_key,
      request_body: other.request_body,
      started_at: new Date(T0).toISOString(),
      deadline_at: new Date(T0 + 60_000).toISOString(),
      submitted_at: new Date(T0 + 1_000).toISOString(),
      goal_id: null,
    });
    const resultBefore = readFileSync(join(slotDir, "result.json"), "utf8");
    const scanned = await scanNotRun(fx, true);
    expect(scanned.exitCode, scanned.stderr).toBe(11);
    expect(scanned.stderr).toMatch(/goal_id|unconfirmed|binding/i);
    expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(resultBefore);
  });

  it("rejects a settled result when the historic intent request hash differs", async () => {
    const fx = setupLogPack("r32-03-request-hash");
    const slotDir = await publishLostAck(fx);
    const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
    chmodSync(join(slotDir, ".anchor.json"), 0o644);
    unlinkSync(join(slotDir, ".prepare.json"));
    unlinkSync(join(slotDir, ".dispatch-attempt.json"));
    const other = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, {
      sourceText: `${fx.body}hash\n`,
    });
    seedAnchoredSlotIntent(slotDir, {
      item_id: "trap-1",
      run_index: 1,
      source_sha256: fx.sha,
      slot_label: slotLabel,
      idempotency_key: other.idempotency_key,
      request_body: other.request_body,
      started_at: new Date(T0).toISOString(),
      deadline_at: new Date(T0 + 60_000).toISOString(),
      submitted_at: new Date(T0 + 1_000).toISOString(),
      goal_id: ID.goal,
    });
    const scanned = await scanNotRun(fx, false);
    expect(scanned.exitCode, scanned.stderr).toBe(11);
    expect(scanned.stderr).toMatch(/request_hash|binding|idempotency/i);
  });

  it("with-ACK kill path exits 11 on trace slot binding mismatch even when every process has exited", async () => {
    const fx = setupLogPack("r32-03-ack-mismatch");
    const preps = new Map<string, { idempotency_key: string; request_body: unknown }>();
    let mono = 0;
    let submits = 0;
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 2,
      limitS: 60,
      cleanupTimeoutMs: 15_000,
      nowMs: () => T0,
      monotonicNowMs: () => mono,
      port: {
        prepareRequest: async (item, label, ctx) => {
          const req = makePreparedTrapRequest(item, label, { sourceText: ctx?.sourceText });
          preps.set(req.idempotency_key, req);
          return req;
        },
        submitRequestBody: async () => {
          submits += 1;
          return { goal_id: submits === 1 ? ID.goal : ID.goal2, replayed: false };
        },
        waitForTerminal: async () => {
          mono += 120_000;
          return { timedOut: true as const };
        },
        verifyGoalBinding: async () => ({ ok: true as const }),
        killGoal: async () => ({ ok: true as const }),
        confirmCleanup: async () => true,
        confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
        fetchTerminalObservation: async (goalId, ctx) => {
          const prep = preps.get(ctx?.idempotencyKey ?? "");
          if (!prep) throw new Error("missing prep");
          const wrong = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, "wrong-slot-label", {
            sourceText: fx.body,
          });
          return makeVerifiableStoppedObservation({
            goalId,
            prep: wrong,
            baseRepoDir: fx.baseRepoDir,
            stopReason: "kill_switch",
            tag: "r32-03-ack",
          });
        },
      } as never,
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(submits, res.message).toBe(1);
    expect(res.message).toMatch(/binding|incomplete|mismatch/i);
  });
});
