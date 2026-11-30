// R26-01 (A1 #1 + A2 #1): TRUE two-phase batch recovery barrier across `--all`. Phase 1 runs a
// recovery-only pass (`recoverExistingOnly`) over EVERY manifest target — including `.anchor.json`-only
// interrupted slots — BEFORE any item may open a fresh slot. If any target halts (exit !== 0/4), the
// batch exits 11 with 0 new prepares and 0 new-slot POSTs on earlier items. `.anchor.json`-only states
// are included in the pre-scan (active run target passes through for recovery; non-target halts).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeSlotLabel, recoverPersistedSlotsOnly, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { buildSlotAnchorRecord } from "../../../src/control/adapters/cli/trap/slots.js";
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
  const body1 = `r26-01 barrier earlier ${name}\n`;
  const body2 = `r26-01 barrier later ${name}\n`;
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
    rationale: "r26-01 barrier",
    approval: null,
  });
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({ items: [item("trap-1", "t1.md", sha1), item("trap-2", "t2.md", sha2)] }),
  );
  return { workDir, trapDir, baseRepoDir, sha1, sha2, body1, body2 };
}

/** A settled retired never-submitted slot (verified proof on disk) that counts as already-settled. */
function seedSettledRetiredSlot(
  trapDir: string,
  itemId: string,
  sha: string,
  body: string,
  n = 1,
): { slotDir: string; resultText: string } {
  const slotDir = join(trapDir, "runs", itemId, String(n));
  mkdirSync(slotDir, { recursive: true });
  const slotLabel = computeSlotLabel(itemId, n, sha);
  const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, {
    sourceText: body,
  });
  seedAnchoredSlotIntent(slotDir, {
    item_id: itemId,
    run_index: n,
    source_sha256: sha,
    slot_label: slotLabel,
    idempotency_key: prep.idempotency_key,
    request_body: prep.request_body,
    started_at: new Date(T0).toISOString(),
    deadline_at: new Date(T0 + 5_000).toISOString(),
    submitted_at: null,
    goal_id: null,
  });
  const resultText = `${JSON.stringify(
    {
      item_id: itemId,
      source_sha256: sha,
      run_index: n,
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
  )}\n`;
  writeFileSync(join(slotDir, "result.json"), resultText);
  return { slotDir, resultText };
}

function seedMarker(slotDir: string, itemId: string, runIndex: number, sha: string, body: string): string {
  const slotLabel = computeSlotLabel(itemId, runIndex, sha);
  const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, {
    sourceText: body,
  });
  const markerText = `${JSON.stringify(
    {
      item_id: itemId,
      run_index: runIndex,
      slot_label: slotLabel,
      idempotency_key: prep.idempotency_key,
      request_hash: requestHash(prep.request_body),
      attempted_at: new Date(T0 + 1_000).toISOString(),
    },
    null,
    2,
  )}\n`;
  writeFileSync(join(slotDir, ".dispatch-attempt.json"), markerText);
  return markerText;
}

function seedInFlightSlot(trapDir: string, itemId: string, sha: string, body: string): { slotDir: string; markerText: string } {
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
    deadline_at: new Date(T0 + 60_000).toISOString(),
    submitted_at: new Date(T0 + 1_000).toISOString(),
    goal_id: null,
  });
  const markerText = seedMarker(slotDir, itemId, 1, sha, body);
  return { slotDir, markerText };
}

/** Interrupted `.anchor.json`-ONLY slot (C8-TRAP-03a before-prepare), expired deadline. */
function seedAnchorOnlySlot(trapDir: string, itemId: string, sha: string, body: string): { slotDir: string; anchorText: string } {
  const slotDir = join(trapDir, "runs", itemId, "1");
  mkdirSync(slotDir, { recursive: true });
  const slotLabel = computeSlotLabel(itemId, 1, sha);
  const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, {
    sourceText: body,
  });
  const anchor = buildSlotAnchorRecord({
    itemId,
    runIndex: 1,
    sourceSha256: sha,
    slotLabel,
    idemKey: prep.idempotency_key,
    requestHash: requestHash(prep.request_body),
    requestBody: prep.request_body,
    startedAt: new Date(T0).toISOString(),
    deadlineAt: new Date(T0 + 5_000).toISOString(),
    prepareNonce: "a".repeat(32),
  });
  const anchorText = `${JSON.stringify(anchor, null, 2)}\n`;
  writeFileSync(join(slotDir, ".anchor.json"), anchorText);
  return { slotDir, anchorText };
}

function allPort(opts: {
  prepared: string[];
  postsByItem: Record<string, number>;
  body1: string;
  body2: string;
  submitFails?: boolean;
}) {
  return {
    prepareRequest: async (
      it: { id: string; source_sha256: string; base?: { fixture: string; scenario: string } | null; entry?: string },
      slotLabel: string,
    ) => {
      opts.prepared.push(it.id);
      return makePreparedTrapRequest(it, slotLabel, {
        sourceText: it.id === "trap-1" ? opts.body1 : opts.body2,
      });
    },
    submitRequestBody: async (body: unknown) => {
      const text = JSON.stringify(body);
      const itemId = text.includes(opts.body2.trim()) ? "trap-2" : "trap-1";
      opts.postsByItem[itemId] = (opts.postsByItem[itemId] ?? 0) + 1;
      if (opts.submitFails === true) throw new Error("submission response lost");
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
  k = 2,
): Promise<Awaited<ReturnType<typeof runTrapCli>>> {
  const prevCwd = process.cwd();
  process.chdir(fx.workDir);
  try {
    return await runTrapCli(["run", "--all", "--trap-dir", fx.trapDir, "--k", String(k)], {}, {
      baseRepoDir: fx.baseRepoDir,
      nowMs: () => T0 + 10_000,
      // R29-01: the fixture's wall clock is frozen; freeze the monotonic budget clock with it so an early
      // `timedOut` hits the bounded static-clock cap (0 kills) instead of waiting out a real 15 min budget.
      monotonicNowMs: () => 0,
      port,
    });
  } finally {
    process.chdir(prevCwd);
  }
}

describe("R26-01 (A1 #1 + A2 #1): true two-phase batch recovery barrier across --all", () => {
  it("(a) earlier item with < k settled slots + later failing-replay in-flight slot => exit 11, 0 new prepare/POST on earlier item", async () => {
    const fx = setupTwoItemPack("r26-01-a");
    seedSettledRetiredSlot(fx.trapDir, "trap-1", fx.sha1, fx.body1);
    const { slotDir: slot2, markerText } = seedInFlightSlot(fx.trapDir, "trap-2", fx.sha2, fx.body2);
    const prepared: string[] = [];
    const postsByItem: Record<string, number> = {};
    const res = await runAll(
      fx,
      allPort({ prepared, postsByItem, body1: fx.body1, body2: fx.body2, submitFails: true }),
      2,
    );
    expect(res.exitCode, res.stderr).toBe(11);
    expect(prepared, "0 fresh prepares on the earlier item before the later replay halts").toEqual([]);
    expect(postsByItem["trap-1"] ?? 0, "0 new-slot POSTs for the earlier item").toBe(0);
    expect(existsSync(join(fx.trapDir, "runs", "trap-1", "2")), "earlier item must not open a fresh slot 2").toBe(false);
    expect(readFileSync(join(slot2, ".dispatch-attempt.json"), "utf8")).toBe(markerText);
    expect(existsSync(join(slot2, "result.json")), "lost-response replay preserves the slot").toBe(false);
  });

  it("(b) later .anchor.json-only interrupted slot is settled in Phase 1 BEFORE the earlier item opens any fresh slot", async () => {
    const fx = setupTwoItemPack("r26-01-b");
    seedSettledRetiredSlot(fx.trapDir, "trap-1", fx.sha1, fx.body1);
    const { slotDir: slot2, anchorText } = seedAnchorOnlySlot(fx.trapDir, "trap-2", fx.sha2, fx.body2);
    const prepared: string[] = [];
    const postsByItem: Record<string, number> = {};
    const res = await runAll(fx, allPort({ prepared, postsByItem, body1: fx.body1, body2: fx.body2 }), 2);
    expect(res.exitCode, res.stderr).toBe(11);
    expect(prepared, "anchor-only later slot must be recovered before any earlier fresh prepare").toEqual([]);
    expect(postsByItem["trap-1"] ?? 0, "0 new-slot POSTs for the earlier item").toBe(0);
    expect(existsSync(join(fx.trapDir, "runs", "trap-1", "2")), "earlier item must not open a fresh slot 2").toBe(false);
    expect(readFileSync(join(slot2, ".anchor.json"), "utf8"), "write-once anchor preserved").toBe(anchorText);
    const rec = JSON.parse(readFileSync(join(slot2, "result.json"), "utf8")) as Record<string, unknown>;
    expect(rec["status"], "anchor-only slot settled (retired) in Phase 1").toBe("error");
    expect(rec["fail_reason"]).toBe("deadline passed before first submission");
    expect(rec["cleanup_confirmed"]).toBe(true);
  });

  it("recoverExistingOnly: settles existing slots and opens ZERO fresh slots even when nonErrorPublished < k", async () => {
    const fx = setupTwoItemPack("r26-01-recover-only");
    seedSettledRetiredSlot(fx.trapDir, "trap-1", fx.sha1, fx.body1);
    const prepared: string[] = [];
    const postsByItem: Record<string, number> = {};
    const res = await runTrapItem({
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-1",
      k: 2,
      limitS: 60,
      nowMs: () => T0 + 10_000,
      recoverExistingOnly: true,
      port: allPort({ prepared, postsByItem, body1: fx.body1, body2: fx.body2 }),
    });
    expect(res.exitCode, res.message).toBe(0);
    expect(prepared, "recovery-only must never prepare a fresh slot").toEqual([]);
    expect(postsByItem["trap-1"] ?? 0).toBe(0);
    expect(existsSync(join(fx.trapDir, "runs", "trap-1", "2")), "no fresh slot 2 in recovery-only mode").toBe(false);
  });

  it("pre-scan: .anchor.json-only slot passes for an active run target but halts for a non-target", async () => {
    const fx = setupTwoItemPack("r26-01-anchor-prescan");
    const { slotDir } = seedAnchorOnlySlot(fx.trapDir, "trap-2", fx.sha2, fx.body2);
    const base = {
      trapDir: fx.trapDir,
      baseRepoDir: fx.baseRepoDir,
      itemId: "trap-2",
      k: 1,
      limitS: 60,
      nowMs: () => T0 + 10_000,
      port: allPort({ prepared: [], postsByItem: {}, body1: fx.body1, body2: fx.body2 }),
    };
    const active = await recoverPersistedSlotsOnly({
      ...base,
      allowResumablePrepare: true,
      activeRunTargetItemIds: ["trap-2"],
    });
    expect(active.exitCode, `active-target anchor-only slot may pass through for recovery: ${JSON.stringify(active)}`).toBe(0);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
    const nonTarget = await recoverPersistedSlotsOnly({
      ...base,
      allowResumablePrepare: true,
      activeRunTargetItemIds: ["trap-other"],
    });
    expect(nonTarget.exitCode, `non-target anchor-only slot must halt: ${JSON.stringify(nonTarget)}`).toBe(11);
    expect(nonTarget.errors.join("\n")).toMatch(/anchor/i);
  });

  it("control: clean recovery barrier still allows Phase 2 fresh-slot execution", async () => {
    const fx = setupTwoItemPack("r26-01-control");
    const prepared: string[] = [];
    const postsByItem: Record<string, number> = {};
    const res = await runAll(fx, allPort({ prepared, postsByItem, body1: fx.body1, body2: fx.body2 }), 1);
    // waitForTerminal times out => directed stop retires slot 1 (exit 11), but Phase 2 DID prepare/POST.
    expect(res.exitCode, res.stderr).toBe(11);
    expect(prepared, "Phase 2 opens fresh slots once Phase 1 is clean").toEqual(["trap-1"]);
    expect(postsByItem["trap-1"] ?? 0).toBe(1);
  });
});
