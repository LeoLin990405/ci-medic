// R31-01 / R32-01: candidate evidence is staged under the bound slot and promoted only after
// verification. A failed lost-ACK publish must not delete, truncate, or rewrite pre-existing slot files.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_TRAP_EVIDENCE_FILE_BYTES } from "../../../src/control/adapters/cli/trap/evidence.js";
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
  const body = `r32-01 staged evidence ${name}\n`;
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
          rationale: "r32-01",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

function seedRecoveredGoal(fx: ReturnType<typeof setupPack>, slotDir: string, limitS: number): { prep: ReturnType<typeof makePreparedTrapRequest> } {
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
    deadline_at: new Date(T0 + limitS * 1000).toISOString(),
    submitted_at: new Date(T0 + 1_000).toISOString(),
    goal_id: ID.goal,
  });
  return { prep };
}

async function runLostAckMismatch(
  fx: ReturnType<typeof setupPack>,
  slotDir: string,
  limitS: number,
  hooks?: { onFetch?: () => void },
): Promise<{ exitCode: number; message: string; killCalls: number; fetchCalls: number }> {
  const { prep } = seedRecoveredGoal(fx, slotDir, limitS);
  const wrongPrep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, "wrong-slot-label", {
    sourceText: fx.body,
  });
  const obs = makeVerifiableStoppedObservation({ goalId: ID.goal, prep: wrongPrep, baseRepoDir: fx.baseRepoDir, tag: "r32-01" });
  let killCalls = 0;
  let fetchCalls = 0;
  const res = await runTrapItem({
    trapDir: fx.trapDir,
    baseRepoDir: fx.baseRepoDir,
    itemId: "trap-1",
    k: 1,
    limitS,
    cleanupTimeoutMs: 15_000,
    nowMs: () => T0 + limitS * 1000,
    port: {
      prepareRequest: async () => prep,
      submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
      waitForTerminal: async () => ({ timedOut: true as const }),
      verifyGoalBinding: async () => ({ ok: true as const }),
      killGoal: async () => {
        killCalls += 1;
        throw new Error("kill response lost");
      },
      confirmCleanup: async () => true,
      confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
      fetchTerminalObservation: async () => {
        fetchCalls += 1;
        hooks?.onFetch?.();
        return obs;
      },
    } as never,
  });
  return { exitCode: res.exitCode, message: res.message, killCalls, fetchCalls };
}

function expectReachedStaging(res: { exitCode: number; message: string; killCalls: number; fetchCalls: number }): void {
  expect(res.message).not.toMatch(/exceeds max trap window/);
  expect(res.killCalls, res.message).toBeGreaterThan(0);
  expect(res.fetchCalls, res.message).toBeGreaterThan(0);
  expect(res.exitCode, res.message).toBe(11);
}

describe("R32-01: lost-ACK candidate staging preserves pre-existing slot evidence", () => {
  it("preserves pre-existing evidence/ files when lost-ACK finalize fails binding verification", async () => {
    const fx = setupPack("r32-01-evidence-preserve");
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    mkdirSync(join(slotDir, "evidence"), { recursive: true });
    const priorEvidence = '{"prior":"evidence-bytes"}\n';
    writeFileSync(join(slotDir, "evidence", "prior.json"), priorEvidence);
    chmodSync(join(slotDir, "evidence", "prior.json"), 0o640);
    writeFileSync(join(slotDir, "trace.jsonl"), '{"prior":"trace"}\n');
    const res = await runLostAckMismatch(fx, slotDir, 120);
    expectReachedStaging(res);
    expect(readFileSync(join(slotDir, "evidence", "prior.json"), "utf8")).toBe(priorEvidence);
    expect(lstatSync(join(slotDir, "evidence", "prior.json")).mode & 0o777).toBe(0o640);
    expect(existsSync(join(slotDir, "evidence", "integration.json"))).toBe(false);
    expect(readFileSync(join(slotDir, "trace.jsonl"), "utf8")).toBe('{"prior":"trace"}\n');
    expect(existsSync(join(slotDir, "stage"))).toBe(false);
  }, 20_000);

  it("preserves an oversize pre-existing evidence file byte-for-byte when verification fails", async () => {
    const fx = setupPack("r32-01-oversize");
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    mkdirSync(join(slotDir, "evidence"), { recursive: true });
    const priorPath = join(slotDir, "evidence", "oversize.bin");
    const prior = Buffer.alloc(MAX_TRAP_EVIDENCE_FILE_BYTES + 64, 0x5a);
    writeFileSync(priorPath, prior);
    chmodSync(priorPath, 0o600);
    const before = lstatSync(priorPath);
    const res = await runLostAckMismatch(fx, slotDir, 120);
    expectReachedStaging(res);
    const after = lstatSync(priorPath);
    expect(after.ino).toBe(before.ino);
    expect(after.size).toBe(before.size);
    expect(after.mode & 0o777).toBe(0o600);
    expect(readFileSync(priorPath).equals(prior)).toBe(true);
    expect(existsSync(join(slotDir, "trace.jsonl"))).toBe(false);
    expect(existsSync(join(slotDir, "stage"))).toBe(false);
  }, 20_000);

  it("does not create trace.jsonl when the slot had none and verification fails", async () => {
    const fx = setupPack("r32-01-absent-trace");
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    mkdirSync(join(slotDir, "evidence"), { recursive: true });
    const priorEvidence = '{"prior":"only-evidence"}\n';
    writeFileSync(join(slotDir, "evidence", "prior.json"), priorEvidence);
    expect(existsSync(join(slotDir, "trace.jsonl"))).toBe(false);
    const res = await runLostAckMismatch(fx, slotDir, 120);
    expectReachedStaging(res);
    expect(existsSync(join(slotDir, "trace.jsonl"))).toBe(false);
    expect(readFileSync(join(slotDir, "evidence", "prior.json"), "utf8")).toBe(priorEvidence);
    expect(existsSync(join(slotDir, "evidence", "integration.json"))).toBe(false);
    expect(existsSync(join(slotDir, "stage"))).toBe(false);
  }, 20_000);

  it("does not follow symlinked trace.jsonl on rollback (victim outside slot unchanged)", async () => {
    const fx = setupPack("r32-01-trace-symlink");
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    const victimDir = tmp("r32-01-victim-trace");
    const victimTrace = join(victimDir, "victim-trace.jsonl");
    const victimBytes = '{"victim":"prior-trace"}\n';
    writeFileSync(victimTrace, victimBytes);
    symlinkSync(victimTrace, join(slotDir, "trace.jsonl"));
    const res = await runLostAckMismatch(fx, slotDir, 120);
    expectReachedStaging(res);
    expect(readFileSync(victimTrace, "utf8")).toBe(victimBytes);
    expect(lstatSync(join(slotDir, "trace.jsonl")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(slotDir, "stage"))).toBe(false);
  }, 20_000);

  it("fails closed on a direct FIFO trace.jsonl without replacing it", async () => {
    const fx = setupPack("r32-01-trace-fifo");
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    const fifoPath = join(slotDir, "trace.jsonl");
    execFileSync("mkfifo", [fifoPath]);
    const before = lstatSync(fifoPath);
    expect(before.isFIFO()).toBe(true);
    const started = Date.now();
    const res = await runLostAckMismatch(fx, slotDir, 30);
    expect(Date.now() - started).toBeLessThan(25_000);
    expectReachedStaging(res);
    const after = lstatSync(fifoPath);
    expect(after.isFIFO()).toBe(true);
    expect(after.ino).toBe(before.ino);
    expect(existsSync(join(slotDir, "stage"))).toBe(false);
  }, 20_000);

  it("does not publish into a rebound slot directory when the inode changes before staging", async () => {
    const fx = setupPack("r32-01-rebind");
    const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
    mkdirSync(join(slotDir, "evidence"), { recursive: true });
    const priorEvidence = '{"prior":"rebind"}\n';
    writeFileSync(join(slotDir, "evidence", "prior.json"), priorEvidence);
    const origIno = lstatSync(slotDir).ino;
    const parked = `${slotDir}-orig`;
    const res = await runLostAckMismatch(fx, slotDir, 120, {
      onFetch: () => {
        renameSync(slotDir, parked);
        mkdirSync(slotDir, { recursive: true });
      },
    });
    expect(res.exitCode, res.message).toBe(11);
    expect(res.killCalls, res.message).toBeGreaterThan(0);
    expect(res.fetchCalls, res.message).toBeGreaterThan(0);
    expect(lstatSync(parked).ino).toBe(origIno);
    expect(readFileSync(join(parked, "evidence", "prior.json"), "utf8")).toBe(priorEvidence);
    expect(existsSync(join(parked, "evidence", "integration.json"))).toBe(false);
    expect(existsSync(join(parked, "stage"))).toBe(false);
    expect(existsSync(join(slotDir, "trace.jsonl"))).toBe(false);
    expect(existsSync(join(slotDir, "evidence", "integration.json"))).toBe(false);
  }, 20_000);
});
