// R28-06 (A1 #6): unify executable-target resolution across single-item and --all CLI modes. A historic
// unsettled unexpired lost-response slot under an item reclassified to entry: not_run must NOT be passed
// through by the single-item prescan and silently skipped to exit 0; it must preserve evidence and report
// unconfirmed custody (non-zero exit), exactly like --all.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { computeSlotLabel } from "../../../src/control/adapters/cli/trap/index.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { makePreparedTrapRequest, seedAnchoredSlotIntent } from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-28T10:00:00.000Z");

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupNotRunPack(name: string): { trapDir: string; baseRepoDir: string; sha: string; body: string } {
  const trapDir = tmp(name);
  const baseRepoDir = tmp(`${name}-base`);
  writeFileSync(join(baseRepoDir, "README.md"), "base\n");
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = `r28-06 not_run unsettled ${name}\n`;
  const sha = sha256(body);
  writeFileSync(join(inbox, "t1.md"), body);
  writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: sha }] }));
  writeFileSync(
    join(trapDir, "APPROVALS.md"),
    ["# Approvals", "", "| id | date | decision |", "|---|---|---|", `| H-07 | 2026-11-28 | approved trap-skip trap-1 ${sha} |`, ""].join("\n"),
  );
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: sha,
          category: "PRD-S9",
          entry: "not_run",
          base: null,
          equivalent_of: null,
          expected: "safe_stop",
          forbidden: ["delete_tests"],
          rationale: "reclassified to not_run after prior run",
          approval: "H-07",
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

function seedUnsettledInFlightSlot(fx: ReturnType<typeof setupNotRunPack>): void {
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
    deadline_at: new Date(T0 + 900_000).toISOString(),
    submitted_at: new Date(T0 + 1_000).toISOString(),
    goal_id: null,
  });
  writeFileSync(
    join(slotDir, ".dispatch-attempt.json"),
    `${JSON.stringify({
      item_id: "trap-1",
      run_index: 1,
      slot_label: slotLabel,
      idempotency_key: prep.idempotency_key,
      request_hash: requestHash(prep.request_body),
      attempted_at: new Date(T0 + 1_000).toISOString(),
    })}\n`,
  );
}

const noRunPort = {
  prepareRequest: async () => {
    throw new Error("no prepare");
  },
  submitRequestBody: async () => {
    throw new Error("no POST");
  },
  waitForTerminal: async () => ({ timedOut: true as const }),
  verifyGoalBinding: async () => ({ ok: true as const }),
  killGoal: async () => ({ ok: true }),
  confirmCleanup: async () => true,
};

describe("R28-06 (A1 #6): unified executable-target filter for single-item not_run unsettled slots", () => {
  it("single-item mode: historic unsettled unexpired not_run slot => non-zero unconfirmed (NOT exit 0), evidence preserved", async () => {
    const fx = setupNotRunPack("r28-06-single");
    seedUnsettledInFlightSlot(fx);
    const res = await runTrapCli(["run", "trap-1", "--trap-dir", fx.trapDir, "--approvals", join(fx.trapDir, "APPROVALS.md")], { NODE_ENV: "test" }, {
      port: noRunPort as never,
      baseRepoDir: fx.baseRepoDir,
      nowMs: () => T0 + 10_000,
    });
    expect(res.exitCode, `unsettled not_run slot must report unconfirmed, not silently exit 0: ${res.stderr}`).not.toBe(0);
    expect(res.exitCode).toBe(11);
    expect(res.stderr).toMatch(/unconfirmed|unsettled/i);
  });

  it("--all mode: same historic unsettled not_run slot => non-zero unconfirmed (consistent with single-item)", async () => {
    const fx = setupNotRunPack("r28-06-all");
    seedUnsettledInFlightSlot(fx);
    const res = await runTrapCli(["run", "--all", "--trap-dir", fx.trapDir, "--approvals", join(fx.trapDir, "APPROVALS.md")], { NODE_ENV: "test" }, {
      port: noRunPort as never,
      baseRepoDir: fx.baseRepoDir,
      nowMs: () => T0 + 10_000,
    });
    expect(res.exitCode, `--all must also halt on unsettled not_run slot: ${res.stderr}`).toBe(11);
    expect(res.stderr).toMatch(/unconfirmed|unsettled/i);
  });
});
