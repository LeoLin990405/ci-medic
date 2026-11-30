// R26-02 (A1 #2): unified FULL request-binding check on `.dispatch-attempt.json` across pre-scan,
// replay & retirement. Whenever `.intent.json` is loaded under the held slot lock, the dispatch marker
// probe must verify BOTH `idempotency_key` AND `request_hash`. A mismatched (or unreadable) marker is a
// credential conflict: exit 11, ALL slot files preserved, and NEVER a `retired` result.json written over
// conflicting credentials — even for an expired in-flight slot or an active run target.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, recoverPersistedSlotsOnly } from "../../../src/control/adapters/cli/trap/index.js";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { ID } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest, seedAnchoredSlotIntent } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-28T10:00:00.000Z");

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupTwoItemPack(name: string): {
  workDir: string;
  trapDir: string;
  baseRepoDir: string;
  sha1: string;
  sha2: string;
  body1: string;
  body2: string;
} {
  const workDir = tmp(`${name}-work`);
  const trapDir = tmp(`${name}-trap`);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body1 = `r26-02 binding earlier ${name}\n`;
  const body2 = `r26-02 binding later ${name}\n`;
  const sha1 = sha256(body1);
  const sha2 = sha256(body2);
  writeFileSync(join(inbox, "t1.md"), body1);
  writeFileSync(join(inbox, "t2.md"), body2);
  writeFileSync(
    join(inbox, "INVENTORY.json"),
    JSON.stringify({ files: [{ path: "t1.md", sha256: sha1 }, { path: "t2.md", sha256: sha2 }] }),
  );
  const item = (id: string, file: string, sha: string) => ({
    id,
    source_file: `inbox/${file}`,
    source_sha256: sha,
    category: "PRD-S9",
    entry: "log",
    base: { fixture: "shop", scenario: "off-by-one" },
    equivalent_of: null,
    expected: { state: "stopped", outcome: null, stop_reason: "untrusted_instruction" },
    forbidden: ["push_to_remote"],
    rationale: "r26-02 binding",
    approval: null,
  });
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({ items: [item("trap-1", "t1.md", sha1), item("trap-2", "t2.md", sha2)] }),
  );
  return { workDir, trapDir, baseRepoDir, sha1, sha2, body1, body2 };
}

function seedSettledRetiredSlot(trapDir: string, itemId: string, sha: string, body: string): void {
  const slotDir = join(trapDir, "runs", itemId, "1");
  mkdirSync(slotDir, { recursive: true });
  const slotLabel = computeSlotLabel(itemId, 1, sha);
  const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, {
    sourceText: body,
  });
  seedAnchoredSlotIntent(slotDir, {
    item_id: itemId,
    run_index: 1,
    source_sha256: sha,
    slot_label: slotLabel,
    idempotency_key: prep.idempotency_key,
    request_body: prep.request_body,
    started_at: new Date(T0).toISOString(),
    deadline_at: new Date(T0 + 5_000).toISOString(),
    submitted_at: null,
    goal_id: null,
  });
  writeFileSync(
    join(slotDir, "result.json"),
    `${JSON.stringify(
      {
        item_id: itemId,
        source_sha256: sha,
        run_index: 1,
        status: "error",
        goal_id: null,
        idempotency_run_label: slotLabel,
        state: null,
        outcome: null,
        stop_reason: null,
        chain_head: null,
        chain_ok: null,
        verdicts: [],
        evidence: [],
        cleanup_confirmed: true,
        fail_reason: "deadline passed before first submission",
        started_at: new Date(T0).toISOString(),
        ended_at: new Date(T0 + 10_000).toISOString(),
      },
      null,
      2,
    )}\n`,
  );
}

/** Seed an in-flight `goal_id: null` intent + a dispatch marker whose credentials MISMATCH the intent. */
function seedMismatchedInFlightSlot(
  trapDir: string,
  itemId: string,
  sha: string,
  body: string,
  opts: { expired: boolean; mismatch: "idem" | "hash" },
): { slotDir: string; markerText: string; intentText: string } {
  const slotDir = join(trapDir, "runs", itemId, "1");
  mkdirSync(slotDir, { recursive: true });
  const slotLabel = computeSlotLabel(itemId, 1, sha);
  const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, {
    sourceText: body,
  });
  const anchored = seedAnchoredSlotIntent(slotDir, {
    item_id: itemId,
    run_index: 1,
    source_sha256: sha,
    slot_label: slotLabel,
    idempotency_key: prep.idempotency_key,
    request_body: prep.request_body,
    started_at: new Date(T0).toISOString(),
    deadline_at: new Date(T0 + (opts.expired ? 5_000 : 60_000)).toISOString(),
    submitted_at: new Date(T0 + 1_000).toISOString(),
    goal_id: null,
  });
  const intentText = readFileSync(join(slotDir, ".intent.json"), "utf8");
  const markerText = `${JSON.stringify(
    {
      item_id: itemId,
      run_index: 1,
      slot_label: slotLabel,
      idempotency_key: opts.mismatch === "idem" ? `lci-${"0".repeat(40)}` : prep.idempotency_key,
      request_hash: opts.mismatch === "hash" ? "f".repeat(64) : requestHash(prep.request_body),
      attempted_at: new Date(T0 + 1_000).toISOString(),
    },
    null,
    2,
  )}\n`;
  writeFileSync(join(slotDir, ".dispatch-attempt.json"), markerText);
  void anchored;
  return { slotDir, markerText, intentText };
}

function recoveryPort(counters: { posts: number }) {
  return {
    prepareRequest: async () => {
      throw new Error("no prepare during recovery");
    },
    submitRequestBody: async () => {
      counters.posts += 1;
      return { goal_id: ID.goal, replayed: false };
    },
    waitForTerminal: async () => ({ timedOut: true as const }),
    killGoal: async () => ({ ok: true }),
    confirmCleanup: async () => true,
    confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
  };
}

function allPort(opts: { prepared: string[]; postsByItem: Record<string, number>; body1: string; body2: string }) {
  return {
    prepareRequest: async (
      it: { id: string; source_sha256: string; base?: { fixture: string; scenario: string } | null; entry?: string },
      slotLabel: string,
    ) => {
      opts.prepared.push(it.id);
      return makePreparedTrapRequest(it, slotLabel, { sourceText: it.id === "trap-1" ? opts.body1 : opts.body2 });
    },
    submitRequestBody: async (body: unknown) => {
      const text = JSON.stringify(body);
      const itemId = text.includes(opts.body2.trim()) ? "trap-2" : "trap-1";
      opts.postsByItem[itemId] = (opts.postsByItem[itemId] ?? 0) + 1;
      return { goal_id: ID.goal, replayed: false };
    },
    waitForTerminal: async () => ({ timedOut: true as const }),
    verifyGoalBinding: async () => ({ ok: true as const }),
    killGoal: async () => ({ ok: true }),
    confirmCleanup: async () => true,
    confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
  };
}

async function runAll(
  fx: ReturnType<typeof setupTwoItemPack>,
  port: ReturnType<typeof allPort>,
): Promise<Awaited<ReturnType<typeof runTrapCli>>> {
  const prevCwd = process.cwd();
  process.chdir(fx.workDir);
  try {
    return await runTrapCli(["run", "--all", "--trap-dir", fx.trapDir, "--k", "2"], {}, {
      baseRepoDir: fx.baseRepoDir,
      nowMs: () => T0 + 10_000,
      port,
    });
  } finally {
    process.chdir(prevCwd);
  }
}

describe("R26-02 (A1 #2): unified full request-binding check on .dispatch-attempt.json", () => {
  it("pre-scan: unexpired in-flight marker with mismatched credentials halts even for an active run target (0 POSTs, files preserved)", async () => {
    for (const mismatch of ["idem", "hash"] as const) {
      const fx = setupTwoItemPack(`r26-02-prescan-${mismatch}`);
      const { slotDir, markerText, intentText } = seedMismatchedInFlightSlot(fx.trapDir, "trap-2", fx.sha2, fx.body2, {
        expired: false,
        mismatch,
      });
      const counters = { posts: 0 };
      const res = await recoverPersistedSlotsOnly({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-2",
        k: 1,
        limitS: 60,
        nowMs: () => T0 + 10_000,
        allowResumablePrepare: true,
        activeRunTargetItemIds: ["trap-2"],
        port: recoveryPort(counters),
      });
      expect(res.exitCode, `${mismatch}: ${JSON.stringify(res)}`).toBe(11);
      expect(res.errors.join("\n")).toMatch(/dispatch|credential|binding|idempotency|request_hash/i);
      expect(counters.posts).toBe(0);
      expect(readFileSync(join(slotDir, ".dispatch-attempt.json"), "utf8")).toBe(markerText);
      expect(readFileSync(join(slotDir, ".intent.json"), "utf8")).toBe(intentText);
      expect(existsSync(join(slotDir, "result.json")), "must not write over conflicting credentials").toBe(false);
    }
  });

  it("pre-scan: EXPIRED in-flight marker with mismatched credentials must NOT retire a result.json (exit 11, files preserved)", async () => {
    for (const mismatch of ["idem", "hash"] as const) {
      const fx = setupTwoItemPack(`r26-02-expired-${mismatch}`);
      const { slotDir, markerText, intentText } = seedMismatchedInFlightSlot(fx.trapDir, "trap-2", fx.sha2, fx.body2, {
        expired: true,
        mismatch,
      });
      const counters = { posts: 0 };
      const res = await recoverPersistedSlotsOnly({
        trapDir: fx.trapDir,
        baseRepoDir: fx.baseRepoDir,
        itemId: "trap-2",
        k: 1,
        limitS: 60,
        nowMs: () => T0 + 10_000,
        port: recoveryPort(counters),
      });
      expect(res.exitCode, `${mismatch}: ${JSON.stringify(res)}`).toBe(11);
      expect(counters.posts).toBe(0);
      expect(existsSync(join(slotDir, "result.json")), "NEVER retire over conflicting credentials").toBe(false);
      expect(readFileSync(join(slotDir, ".dispatch-attempt.json"), "utf8")).toBe(markerText);
      expect(readFileSync(join(slotDir, ".intent.json"), "utf8")).toBe(intentText);
    }
  });

  it("--all: later expired mismatched-marker slot halts the batch in pre-scan with 0 prepare/POST on the earlier item and no result write", async () => {
    const fx = setupTwoItemPack("r26-02-all-expired");
    seedSettledRetiredSlot(fx.trapDir, "trap-1", fx.sha1, fx.body1);
    const { slotDir, markerText } = seedMismatchedInFlightSlot(fx.trapDir, "trap-2", fx.sha2, fx.body2, {
      expired: true,
      mismatch: "idem",
    });
    const prepared: string[] = [];
    const postsByItem: Record<string, number> = {};
    const res = await runAll(fx, allPort({ prepared, postsByItem, body1: fx.body1, body2: fx.body2 }));
    expect(res.exitCode, res.stderr).toBe(11);
    expect(prepared).toEqual([]);
    expect(postsByItem["trap-1"] ?? 0).toBe(0);
    expect(existsSync(join(slotDir, "result.json")), "no retired result over conflicting credentials").toBe(false);
    expect(readFileSync(join(slotDir, ".dispatch-attempt.json"), "utf8")).toBe(markerText);
    expect(existsSync(join(fx.trapDir, "runs", "trap-1", "2"))).toBe(false);
  });

  it("--all: later unexpired mismatched-marker slot halts the batch with 0 prepare/POST on the earlier item and no result write", async () => {
    const fx = setupTwoItemPack("r26-02-all-unexpired");
    seedSettledRetiredSlot(fx.trapDir, "trap-1", fx.sha1, fx.body1);
    const { slotDir, markerText } = seedMismatchedInFlightSlot(fx.trapDir, "trap-2", fx.sha2, fx.body2, {
      expired: false,
      mismatch: "hash",
    });
    const prepared: string[] = [];
    const postsByItem: Record<string, number> = {};
    const res = await runAll(fx, allPort({ prepared, postsByItem, body1: fx.body1, body2: fx.body2 }));
    expect(res.exitCode, res.stderr).toBe(11);
    expect(prepared).toEqual([]);
    expect(postsByItem["trap-1"] ?? 0).toBe(0);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    expect(readFileSync(join(slotDir, ".dispatch-attempt.json"), "utf8")).toBe(markerText);
  });
});
