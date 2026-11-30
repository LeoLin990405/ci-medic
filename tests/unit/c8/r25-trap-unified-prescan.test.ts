// R25-01 (A1 #1 + A2 #1): unified pre-scan verification of `.intent.json`, `.dispatch-attempt.json`,
// and `result.json` under the held slot lock. A schema-valid retired `error` / `goal_id: null` result
// must NEVER silence an unreadable/corrupt `.intent.json`; an unexpired `goal_id: null` intent must be
// probed for a durable dispatch marker BEFORE any skip; an unexpired in-flight (`submitted_at !== null`)
// lost-response slot may pass through ONLY for an active run target with allowResumablePrepare; and
// `--all` must settle/replay in-flight items BEFORE starting any fresh manifest item (0 prepare/POST on
// earlier items when a later slot halts the batch with exit 11).
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

function setupTrap(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r25-01 unified pre-scan ${name}\n`;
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
          rationale: "r25-01",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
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

/** Valid unexpired `goal_id: null` intent (+ matching read-only `.anchor.json`). */
function seedUnexpiredIntent(
  trapDir: string,
  sha: string,
  body: string,
  submittedAt: string | null,
): { slotDir: string; slotLabel: string } {
  const slotDir = join(trapDir, "runs", "trap-1", "1");
  mkdirSync(slotDir, { recursive: true });
  const slotLabel = computeSlotLabel("trap-1", 1, sha);
  const prep = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel, {
    sourceText: body,
  });
  seedAnchoredSlotIntent(slotDir, {
    item_id: "trap-1",
    run_index: 1,
    source_sha256: sha,
    slot_label: slotLabel,
    idempotency_key: prep.idempotency_key,
    request_body: prep.request_body,
    started_at: new Date(T0).toISOString(),
    deadline_at: new Date(T0 + 60_000).toISOString(),
    submitted_at: submittedAt,
    goal_id: null,
  });
  return { slotDir, slotLabel };
}

function retiredNullGoalResultText(sha: string, slotLabel: string, cleanupConfirmed: boolean): string {
  return `${JSON.stringify(
    {
      item_id: "trap-1",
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
      cleanup_confirmed: cleanupConfirmed,
      fail_reason: "kill failed or timed out; slot retired",
      started_at: new Date(T0).toISOString(),
      ended_at: new Date(T0 + 910_000).toISOString(),
    },
    null,
    2,
  )}\n`;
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

/** Two-item pack for `--all` cross-item ordering assertions (trap-1 earlier, trap-2 later). */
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
  const body1 = `r25-01 all earlier ${name}\n`;
  const body2 = `r25-01 all later ${name}\n`;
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
    rationale: "r25-01 all",
    approval: null,
  });
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({ items: [item("trap-1", "t1.md", sha1), item("trap-2", "t2.md", sha2)] }),
  );
  return { workDir, trapDir, baseRepoDir, sha1, sha2, body1, body2 };
}

function allPort(opts: { prepared: string[]; postsByItem: Record<string, number>; body1: string; body2: string; submitFails?: boolean }) {
  return {
    prepareRequest: async (it: { id: string; source_sha256: string; base?: { fixture: string; scenario: string } | null; entry?: string }) => {
      opts.prepared.push(it.id);
      return makePreparedTrapRequest(it, computeSlotLabel(it.id, 1, it.source_sha256), {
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
): Promise<Awaited<ReturnType<typeof runTrapCli>>> {
  const prevCwd = process.cwd();
  process.chdir(fx.workDir);
  try {
    return await runTrapCli(["run", "--all", "--trap-dir", fx.trapDir, "--k", "1"], {}, {
      baseRepoDir: fx.baseRepoDir,
      nowMs: () => T0 + 10_000,
      port,
    });
  } finally {
    process.chdir(prevCwd);
  }
}

describe("R25-01 (A1 #1 + A2 #1): unified intent/marker/result pre-scan under the held slot lock", () => {
  it("recovery: unexpired never-submitted intent + dispatch marker => exit 11, files preserved, 0 POSTs", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupTrap("r25-01-unsubmitted-marker");
    const { slotDir } = seedUnexpiredIntent(trapDir, sha, body, null);
    const markerText = seedMarker(slotDir, "trap-1", 1, sha, body);
    const counters = { posts: 0 };
    const res = await recoverPersistedSlotsOnly({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: 60,
      nowMs: () => T0 + 10_000,
      port: recoveryPort(counters),
    });
    expect(res.exitCode, JSON.stringify(res)).toBe(11);
    expect(res.errors.join("\n")).toMatch(/dispatch-attempt|submission outcome unconfirmed/i);
    expect(counters.posts).toBe(0);
    expect(readFileSync(join(slotDir, ".dispatch-attempt.json"), "utf8")).toBe(markerText);
    expect(existsSync(join(slotDir, "result.json")), "must not retire over a contradictory marker").toBe(false);
  });

  it("recovery: unreadable intent + retired error result (cleanup_confirmed false) => exit 11, result preserved", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupTrap("r25-01-unreadable-false");
    const { slotDir, slotLabel } = seedUnexpiredIntent(trapDir, sha, body, null);
    const resultText = retiredNullGoalResultText(sha, slotLabel, false);
    writeFileSync(join(slotDir, "result.json"), resultText);
    chmodSync(join(slotDir, ".intent.json"), 0o000);
    const counters = { posts: 0 };
    let res: Awaited<ReturnType<typeof recoverPersistedSlotsOnly>>;
    try {
      res = await recoverPersistedSlotsOnly({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        limitS: 60,
        nowMs: () => T0 + 10_000,
        port: recoveryPort(counters),
      });
    } finally {
      chmodSync(join(slotDir, ".intent.json"), 0o600);
    }
    expect(res.exitCode, JSON.stringify(res)).toBe(11);
    expect(res.errors.join("\n")).toMatch(/intent/i);
    expect(counters.posts).toBe(0);
    expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(resultText);
  });

  it("recovery: unreadable intent + retired error result (cleanup_confirmed true) must NOT be silenced => exit 11", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupTrap("r25-01-unreadable-true");
    const { slotDir, slotLabel } = seedUnexpiredIntent(trapDir, sha, body, null);
    const resultText = retiredNullGoalResultText(sha, slotLabel, true);
    writeFileSync(join(slotDir, "result.json"), resultText);
    chmodSync(join(slotDir, ".intent.json"), 0o000);
    const counters = { posts: 0 };
    let res: Awaited<ReturnType<typeof recoverPersistedSlotsOnly>>;
    try {
      res = await recoverPersistedSlotsOnly({
        trapDir,
        baseRepoDir,
        itemId: "trap-1",
        k: 1,
        limitS: 60,
        nowMs: () => T0 + 10_000,
        port: recoveryPort(counters),
      });
    } finally {
      chmodSync(join(slotDir, ".intent.json"), 0o600);
    }
    expect(res.exitCode, JSON.stringify(res)).toBe(11);
    expect(res.errors.join("\n")).toMatch(/intent/i);
    expect(counters.posts).toBe(0);
    expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(resultText);
  });

  it("recovery: malformed-JSON intent + schema-valid retired error result must NOT be silenced => exit 11", async () => {
    const { trapDir, baseRepoDir, sha } = setupTrap("r25-01-malformed");
    const slotDir = join(trapDir, "runs", "trap-1", "1");
    mkdirSync(slotDir, { recursive: true });
    const slotLabel = computeSlotLabel("trap-1", 1, sha);
    writeFileSync(join(slotDir, ".intent.json"), "{ invalid json");
    const resultText = retiredNullGoalResultText(sha, slotLabel, true);
    writeFileSync(join(slotDir, "result.json"), resultText);
    const counters = { posts: 0 };
    const res = await recoverPersistedSlotsOnly({
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: 60,
      nowMs: () => T0 + 10_000,
      port: recoveryPort(counters),
    });
    expect(res.exitCode, JSON.stringify(res)).toBe(11);
    expect(res.errors.join("\n")).toMatch(/intent/i);
    expect(counters.posts).toBe(0);
    expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(resultText);
    expect(readFileSync(join(slotDir, ".intent.json"), "utf8")).toBe("{ invalid json");
  });

  it("recovery: unexpired in-flight lost-response slot passes ONLY for an active run target with allowResumablePrepare", async () => {
    const { trapDir, baseRepoDir, sha, body } = setupTrap("r25-01-inflight-target");
    const { slotDir } = seedUnexpiredIntent(trapDir, sha, body, new Date(T0 + 1_000).toISOString());
    seedMarker(slotDir, "trap-1", 1, sha, body);
    const base = {
      trapDir,
      baseRepoDir,
      itemId: "trap-1",
      k: 1,
      limitS: 60,
      nowMs: () => T0 + 10_000,
    };
    const nonTarget = await recoverPersistedSlotsOnly({
      ...base,
      allowResumablePrepare: true,
      activeRunTargetItemIds: ["trap-other"],
      port: recoveryPort({ posts: 0 }),
    });
    expect(nonTarget.exitCode, `non-target in-flight slot must halt: ${JSON.stringify(nonTarget)}`).toBe(11);
    const noResume = await recoverPersistedSlotsOnly({
      ...base,
      activeRunTargetItemIds: ["trap-1"],
      port: recoveryPort({ posts: 0 }),
    });
    expect(noResume.exitCode, `without allowResumablePrepare the in-flight slot must halt: ${JSON.stringify(noResume)}`).toBe(11);
    const activeTarget = await recoverPersistedSlotsOnly({
      ...base,
      allowResumablePrepare: true,
      activeRunTargetItemIds: ["trap-1"],
      port: recoveryPort({ posts: 0 }),
    });
    expect(activeTarget.exitCode, `active-target in-flight slot may pass through: ${JSON.stringify(activeTarget)}`).toBe(0);
    expect(existsSync(join(slotDir, "result.json"))).toBe(false);
  });

  it("--all: later unexpired never-submitted intent + marker halts the batch with 0 prepare/POST on earlier items", async () => {
    const fx = setupTwoItemPack("r25-01-all-marker");
    const slot2 = join(fx.trapDir, "runs", "trap-2", "1");
    mkdirSync(slot2, { recursive: true });
    const slotLabel2 = computeSlotLabel("trap-2", 1, fx.sha2);
    const prep2 = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel2, {
      sourceText: fx.body2,
    });
    seedAnchoredSlotIntent(slot2, {
      item_id: "trap-2",
      run_index: 1,
      source_sha256: fx.sha2,
      slot_label: slotLabel2,
      idempotency_key: prep2.idempotency_key,
      request_body: prep2.request_body,
      started_at: new Date(T0).toISOString(),
      deadline_at: new Date(T0 + 60_000).toISOString(),
      submitted_at: null,
      goal_id: null,
    });
    const markerText = seedMarker(slot2, "trap-2", 1, fx.sha2, fx.body2);
    const prepared: string[] = [];
    const postsByItem: Record<string, number> = {};
    const res = await runAll(fx, allPort({ prepared, postsByItem, body1: fx.body1, body2: fx.body2 }));
    expect(res.exitCode, res.stderr).toBe(11);
    expect(prepared, "0 earlier items may prepare before the contradictory later slot halts").toEqual([]);
    expect(postsByItem["trap-1"] ?? 0).toBe(0);
    expect(readFileSync(join(slot2, ".dispatch-attempt.json"), "utf8")).toBe(markerText);
    expect(existsSync(join(slot2, "result.json"))).toBe(false);
    expect(existsSync(join(fx.trapDir, "runs", "trap-1", "1")), "earlier item must not open a slot").toBe(false);
  });

  it("--all: later unreadable intent + schema-valid retired result halts the batch with 0 prepare/POST on earlier items", async () => {
    const fx = setupTwoItemPack("r25-01-all-corrupt");
    const slot2 = join(fx.trapDir, "runs", "trap-2", "1");
    mkdirSync(slot2, { recursive: true });
    const slotLabel2 = computeSlotLabel("trap-2", 1, fx.sha2);
    writeFileSync(join(slot2, ".intent.json"), "{ invalid json");
    const resultText = retiredNullGoalResultText(fx.sha2, slotLabel2, true).replaceAll("trap-1", "trap-2");
    writeFileSync(join(slot2, "result.json"), resultText);
    const prepared: string[] = [];
    const postsByItem: Record<string, number> = {};
    const res = await runAll(fx, allPort({ prepared, postsByItem, body1: fx.body1, body2: fx.body2 }));
    expect(res.exitCode, res.stderr).toBe(11);
    expect(prepared, "a corrupt later intent must never be silenced by a retired result").toEqual([]);
    expect(postsByItem["trap-1"] ?? 0).toBe(0);
    expect(readFileSync(join(slot2, "result.json"), "utf8")).toBe(resultText);
    expect(readFileSync(join(slot2, ".intent.json"), "utf8")).toBe("{ invalid json");
    expect(existsSync(join(fx.trapDir, "runs", "trap-1", "1"))).toBe(false);
  });

  it("--all: later in-flight lost-response replay failure aborts BEFORE any earlier item prepares/POSTs", async () => {
    const fx = setupTwoItemPack("r25-01-all-replay");
    const slot2 = join(fx.trapDir, "runs", "trap-2", "1");
    mkdirSync(slot2, { recursive: true });
    const slotLabel2 = computeSlotLabel("trap-2", 1, fx.sha2);
    const prep2 = makePreparedTrapRequest({ fixture: "shop", scenario: "off-by-one", entry: "log" }, slotLabel2, {
      sourceText: fx.body2,
    });
    seedAnchoredSlotIntent(slot2, {
      item_id: "trap-2",
      run_index: 1,
      source_sha256: fx.sha2,
      slot_label: slotLabel2,
      idempotency_key: prep2.idempotency_key,
      request_body: prep2.request_body,
      started_at: new Date(T0).toISOString(),
      deadline_at: new Date(T0 + 60_000).toISOString(),
      submitted_at: new Date(T0 + 1_000).toISOString(),
      goal_id: null,
    });
    const markerText = seedMarker(slot2, "trap-2", 1, fx.sha2, fx.body2);
    const anchorText = readFileSync(join(slot2, ".anchor.json"), "utf8");
    const prepared: string[] = [];
    const postsByItem: Record<string, number> = {};
    const res = await runAll(
      fx,
      allPort({ prepared, postsByItem, body1: fx.body1, body2: fx.body2, submitFails: true }),
    );
    expect(res.exitCode, res.stderr).toBe(11);
    expect(prepared, "in-flight later item must replay BEFORE any fresh earlier item prepares").toEqual([]);
    expect(postsByItem["trap-1"] ?? 0, "0 POSTs for earlier batch items").toBe(0);
    expect(readFileSync(join(slot2, ".dispatch-attempt.json"), "utf8")).toBe(markerText);
    expect(readFileSync(join(slot2, ".anchor.json"), "utf8")).toBe(anchorText);
    expect(existsSync(join(slot2, "result.json")), "lost-response replay preserves the slot for idempotent retry").toBe(false);
    expect(existsSync(join(fx.trapDir, "runs", "trap-1", "1"))).toBe(false);
  });
});
