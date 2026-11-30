// R28-02 (A1 #2 + A2 #2, Imp #2): separate identity binding from terminal observation, reuse the single
// verified binding under the slot lock, and ALWAYS proceed into bounded kill + confirmCleanup when an
// expired Goal is verified unless BOTH authoritative terminal state AND cleanup confirmation hold.
// Markers are schema-valid `.dispatch-attempt.json` (`attempted_at`) with genuine idempotency-key /
// request-hash conflicts, and `fetchTerminalObservation` FAILS so the stop must not abort as
// `query_unavailable`. Failed binding still yields 0 kill / 0 POST.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureSentinelDir, computeSlotLabel, recoverPersistedSlotsOnly, runTrapItem, writeIntent } from "../../../src/control/adapters/cli/trap/index.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest, seedAnchoredSlotIntent } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-28T10:00:00.000Z");

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r28-02 marker expired stop ${name}\n`;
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
          rationale: "r28-02",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

function writeDispatchAttempt(slotDir: string, body: Record<string, unknown>): void {
  writeFileSync(join(slotDir, ".dispatch-attempt.json"), `${JSON.stringify(body)}\n`);
}

function seedIntent(
  slotDir: string,
  sha: string,
  prep: { idempotency_key: string; request_body: Record<string, unknown> },
  deadlineAtMs: number,
): string {
  const sentDir = join(slotDir, ".host-sentinels");
  mkdirSync(sentDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(sentDir, { bigint: true });
  const slotLabel = computeSlotLabel("trap-1", 1, sha);
  writeIntent(slotDir, {
    item_id: "trap-1",
    run_index: 1,
    source_sha256: sha,
    slot_label: slotLabel,
    idempotency_key: prep.idempotency_key,
    request_hash: requestHash(prep.request_body),
    request_body: prep.request_body,
    started_at: new Date(T0).toISOString(),
    deadline_at: new Date(deadlineAtMs).toISOString(),
    submitted_at: new Date(T0 + 1_000).toISOString(),
    goal_id: ID.goal,
    sentinel_dir: sentDir,
    sentinel_dir_dev: String(st.dev),
    sentinel_dir_ino: String(st.ino),
    host_sentinel_before: captureSentinelDir(sentDir),
  });
  return slotLabel;
}

function seedRetiredResult(slotDir: string, sha: string, slotLabel: string, deadlineAtMs: number): void {
  writeFileSync(
    join(slotDir, "result.json"),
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
        started_at: new Date(T0).toISOString(),
        ended_at: new Date(deadlineAtMs + 10_000).toISOString(),
      },
      null,
      2,
    )}\n`,
  );
}

describe("R28-02 (A1 #2 + A2 #2, Imp #2): binding reuse + expired verified directed stop despite failed fetch", () => {
  it("BOTH entrypoints: valid marker idempotency conflict + expired goal + verified binding + FAILING fetch => exit 11, 1 kill, 0 POST", async () => {
    for (const entrypoint of ["recover", "runner"] as const) {
      const { trapDir, baseRepoDir, sha, body } = setupPack(`r28-02-expired-kill-${entrypoint}`);
      const slotDir = join(trapDir, "runs", "trap-1", "1");
      mkdirSync(slotDir, { recursive: true });
      const slotLabel = computeSlotLabel("trap-1", 1, sha);
      const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: body });
      seedIntent(slotDir, sha, prep, T0 + 5_000);
      writeDispatchAttempt(slotDir, {
        item_id: "trap-1",
        run_index: 1,
        slot_label: slotLabel,
        idempotency_key: "WRONG_KEY",
        request_hash: requestHash(prep.request_body),
        attempted_at: new Date(T0).toISOString(),
      });
      const killed: string[] = [];
      const posts: unknown[] = [];
      let verifyCalls = 0;
      const port = {
        prepareRequest: async () => {
          throw new Error("no prepare");
        },
        submitRequestBody: async (rb: unknown, key: string) => {
          posts.push({ rb, key });
          throw new Error("no POST");
        },
        waitForTerminal: async () => ({ timedOut: true as const }),
        verifyGoalBinding: async () => {
          verifyCalls += 1;
          return { ok: true as const };
        },
        fetchTerminalObservation: async () => {
          throw new Error("terminal query lost");
        },
        killGoal: async (gid: string) => {
          killed.push(gid);
          return { ok: true };
        },
        confirmCleanup: async () => true,
      };
      const res =
        entrypoint === "recover"
          ? await recoverPersistedSlotsOnly({ trapDir, baseRepoDir, itemId: "trap-1", k: 1, nowMs: () => T0 + 950_000, port })
          : await runTrapItem({ trapDir, baseRepoDir, itemId: "trap-1", k: 1, nowMs: () => T0 + 950_000, port });
      expect(res.exitCode, entrypoint).toBe(11);
      expect(killed, `expired verified goal must stop despite failed fetch: ${res.message}`).toEqual([ID.goal]);
      expect(posts, entrypoint).toEqual([]);
      expect(verifyCalls, `single verified binding reused (${entrypoint})`).toBe(1);
      expect(readFileSync(join(slotDir, ".dispatch-attempt.json"), "utf8")).toContain("WRONG_KEY");
    }
  });

  it("before-publish: valid marker request_hash conflict + expired + verified + FAILING fetch => bounded kill, 0 POST", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupPack("r28-02-before-publish");
    const slotDir = join(trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    const slotLabel = computeSlotLabel("trap-1", 1, sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: body });
    seedAnchoredSlotIntent(slotDir, {
      item_id: "trap-1",
      run_index: 1,
      source_sha256: sha,
      slot_label: slotLabel,
      idempotency_key: prep.idempotency_key,
      request_body: prep.request_body,
      started_at: new Date(T0).toISOString(),
      deadline_at: new Date(T0 + 5_000).toISOString(),
      submitted_at: new Date(T0 + 1_000).toISOString(),
      goal_id: ID.goal,
    });
    writeDispatchAttempt(slotDir, {
      item_id: "trap-1",
      run_index: 1,
      slot_label: slotLabel,
      idempotency_key: prep.idempotency_key,
      request_hash: "deadbeef".repeat(8),
      attempted_at: new Date(T0).toISOString(),
    });
    const posts: unknown[] = [];
    const killed: string[] = [];
    const port = {
      prepareRequest: async () => {
        throw new Error("no prepare");
      },
      submitRequestBody: async (rb: unknown, key: string) => {
        posts.push({ rb, key });
        throw new Error("no POST");
      },
      waitForTerminal: async () => ({ timedOut: true as const }),
      verifyGoalBinding: async () => ({ ok: true as const }),
      fetchTerminalObservation: async () => {
        throw new Error("terminal query lost");
      },
      killGoal: async (gid: string) => {
        killed.push(gid);
        return { ok: true };
      },
      confirmCleanup: async () => true,
    };
    const res = await runTrapItem({ trapDir, baseRepoDir, itemId: "trap-1", k: 1, nowMs: () => T0 + 950_000, port });
    expect(res.exitCode).toBe(11);
    expect(killed, res.message).toEqual([ID.goal]);
    expect(posts).toEqual([]);
  });

  it("settled retired result + expired + verified binding + FAILING fetch => 1 kill, binding verified exactly once", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupPack("r28-02-settled-reuse");
    const slotDir = join(trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    const slotLabel = computeSlotLabel("trap-1", 1, sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: body });
    seedIntent(slotDir, sha, prep, T0 + 5_000);
    seedRetiredResult(slotDir, sha, slotLabel, T0 + 5_000);
    const killed: string[] = [];
    let verifyCalls = 0;
    let fetchCalls = 0;
    const port = {
      prepareRequest: async () => {
        throw new Error("no prepare");
      },
      submitRequestBody: async () => {
        throw new Error("no POST");
      },
      waitForTerminal: async () => ({ timedOut: true as const }),
      verifyGoalBinding: async () => {
        verifyCalls += 1;
        return { ok: true as const };
      },
      fetchTerminalObservation: async () => {
        fetchCalls += 1;
        throw new Error("terminal query lost");
      },
      killGoal: async (gid: string) => {
        killed.push(gid);
        return { ok: true };
      },
      confirmCleanup: async () => true,
    };
    const res = await recoverPersistedSlotsOnly({ trapDir, baseRepoDir, itemId: "trap-1", k: 1, nowMs: () => T0 + 950_000, port });
    expect(res.exitCode).toBe(11);
    expect(killed, `settled expired verified goal must stop despite failed fetch: ${res.message}`).toEqual([ID.goal]);
    expect(verifyCalls, "binding verified once and reused, not re-verified per phase").toBe(1);
    expect(fetchCalls).toBeGreaterThanOrEqual(1);
    expect(readFileSync(join(slotDir, "result.json"), "utf8")).toContain("kill failed or timed out; slot retired");
  });

  it("valid marker conflict + expired goal + verifyGoalBinding FAILURE => exit 11, 0 kills, 0 POST, marker preserved", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupPack("r28-02-bind-fail");
    const slotDir = join(trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    const slotLabel = computeSlotLabel("trap-1", 1, sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: body });
    seedAnchoredSlotIntent(slotDir, {
      item_id: "trap-1",
      run_index: 1,
      source_sha256: sha,
      slot_label: slotLabel,
      idempotency_key: prep.idempotency_key,
      request_body: prep.request_body,
      started_at: new Date(T0).toISOString(),
      deadline_at: new Date(T0 + 5_000).toISOString(),
      submitted_at: new Date(T0 + 1_000).toISOString(),
      goal_id: ID.goal,
    });
    writeDispatchAttempt(slotDir, {
      item_id: "trap-1",
      run_index: 1,
      slot_label: slotLabel,
      idempotency_key: "WRONG_KEY",
      request_hash: requestHash(prep.request_body),
      attempted_at: new Date(T0).toISOString(),
    });
    const killed: string[] = [];
    const posts: unknown[] = [];
    const port = {
      prepareRequest: async () => {
        throw new Error("no prepare");
      },
      submitRequestBody: async (rb: unknown, key: string) => {
        posts.push({ rb, key });
        throw new Error("no POST");
      },
      waitForTerminal: async () => ({ timedOut: true as const }),
      verifyGoalBinding: async () => ({ ok: false as const, reason: "binding mismatch" }),
      fetchTerminalObservation: async () => {
        throw new Error("terminal query lost");
      },
      killGoal: async (gid: string) => {
        killed.push(gid);
        return { ok: true };
      },
      confirmCleanup: async () => true,
    };
    const res = await recoverPersistedSlotsOnly({ trapDir, baseRepoDir, itemId: "trap-1", k: 1, nowMs: () => T0 + 950_000, port });
    expect(res.exitCode).toBe(11);
    expect(killed).toEqual([]);
    expect(posts).toEqual([]);
    expect(readFileSync(join(slotDir, ".dispatch-attempt.json"), "utf8")).toContain("WRONG_KEY");
  });

  it("valid marker conflict + known goal + BEFORE deadline + FAILING fetch => exit 11, 0 kills", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupPack("r28-02-pre-deadline");
    const slotDir = join(trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    const slotLabel = computeSlotLabel("trap-1", 1, sha);
    const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, { sourceText: body });
    seedAnchoredSlotIntent(slotDir, {
      item_id: "trap-1",
      run_index: 1,
      source_sha256: sha,
      slot_label: slotLabel,
      idempotency_key: prep.idempotency_key,
      request_body: prep.request_body,
      started_at: new Date(T0).toISOString(),
      deadline_at: new Date(T0 + 900_000).toISOString(),
      submitted_at: new Date(T0 + 1_000).toISOString(),
      goal_id: ID.goal,
    });
    writeDispatchAttempt(slotDir, {
      item_id: "trap-1",
      run_index: 1,
      slot_label: slotLabel,
      idempotency_key: "WRONG",
      request_hash: requestHash(prep.request_body),
      attempted_at: new Date(T0).toISOString(),
    });
    const killed: string[] = [];
    const port = {
      prepareRequest: async () => {
        throw new Error("no prepare");
      },
      submitRequestBody: async () => {
        throw new Error("no POST");
      },
      waitForTerminal: async () => ({ timedOut: true as const }),
      verifyGoalBinding: async () => ({ ok: true as const }),
      fetchTerminalObservation: async () => {
        throw new Error("terminal query lost");
      },
      killGoal: async (gid: string) => {
        killed.push(gid);
        return { ok: true };
      },
      confirmCleanup: async () => true,
    };
    const res = await recoverPersistedSlotsOnly({ trapDir, baseRepoDir, itemId: "trap-1", k: 1, nowMs: () => T0 + 10_000, port });
    expect(res.exitCode).toBe(11);
    expect(killed).toEqual([]);
  });
});
