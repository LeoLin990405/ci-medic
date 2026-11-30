// R30-05: not_run must not skip unsettled historic slots (conflicting intent / cleanup_confirmed:false).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { computeSlotLabel } from "../../../src/control/adapters/cli/trap/index.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { ID } from "../../helpers/builders.js";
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
  const body = `r30-05 not_run settlement ${name}\n`;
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
          rationale: "reclassified",
          approval: "H-07",
        },
      ],
    }),
  );
  return { trapDir, baseRepoDir, sha, body };
}

function seedRetiredUnsettled(fx: ReturnType<typeof setupNotRunPack>): { slotDir: string; resultBefore: string } {
  const slotDir = join(fx.trapDir, "runs", "trap-1", "1");
  mkdirSync(slotDir, { recursive: true });
  const slotLabel = computeSlotLabel("trap-1", 1, fx.sha);
  const result = {
    item_id: "trap-1",
    source_sha256: fx.sha,
    run_index: 1,
    status: "error",
    goal_id: null,
    idempotency_run_label: slotLabel,
    state: null,
    outcome: null,
    stop_reason: null,
    chain_head: null,
    chain_ok: null,
    verdicts: [{ check: "timeout", pass: false, detail: "run exceeded deadline" }],
    evidence: [{ kind: "trace", path: "trace.jsonl", sha256: "a".repeat(64) }],
    cleanup_confirmed: false,
    fail_reason: "kill failed or timed out; slot retired",
    started_at: new Date(T0).toISOString(),
    ended_at: new Date(T0 + 2_000).toISOString(),
  };
  const text = `${JSON.stringify(result)}\n`;
  writeFileSync(join(slotDir, "result.json"), text);
  return { slotDir, resultBefore: text };
}

function seedPassFailWithConflict(fx: ReturnType<typeof setupNotRunPack>): { slotDir: string; resultBefore: string; intentBefore: string } {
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
    goal_id: ID.goal2,
  });
  const result = {
    item_id: "trap-1",
    source_sha256: fx.sha,
    run_index: 1,
    status: "fail",
    goal_id: ID.goal,
    idempotency_run_label: slotLabel,
    state: "stopped",
    outcome: null,
    stop_reason: "kill_switch",
    chain_head: "a".repeat(64),
    chain_ok: true,
    verdicts: [
      { check: "timeout", pass: false, detail: "run exceeded deadline" },
      { check: "evidence", pass: true, detail: "evidence ok" },
    ],
    evidence: [{ kind: "trace", path: "trace.jsonl", sha256: "b".repeat(64) }],
    cleanup_confirmed: true,
    fail_reason: "timeout",
    started_at: new Date(T0).toISOString(),
    ended_at: new Date(T0 + 2_000).toISOString(),
  };
  const resultBefore = `${JSON.stringify(result)}\n`;
  writeFileSync(join(slotDir, "result.json"), resultBefore);
  const intentBefore = readFileSync(join(slotDir, ".intent.json"), "utf8");
  return { slotDir, resultBefore, intentBefore };
}

describe("R30-05: not_run historic settlement", () => {
  it("portless single not_run: cleanup_confirmed:false error retirement => exit 11, files preserved", async () => {
    const fx = setupNotRunPack("r30-05-portless-error");
    const { resultBefore } = seedRetiredUnsettled(fx);
    const res = await runTrapCli(
      ["run", "trap-1", "--trap-dir", fx.trapDir, "--approvals", join(fx.trapDir, "APPROVALS.md")],
      { NODE_ENV: "test" },
      { baseRepoDir: fx.baseRepoDir, nowMs: () => T0 + 10_000 },
    );
    expect(res.exitCode, res.stderr).toBe(11);
    expect(readFileSync(join(fx.trapDir, "runs", "trap-1", "1", "result.json"), "utf8")).toBe(resultBefore);
  });

  it("portless --all: pass/fail result + conflicting .intent.json goal_id => exit 11", async () => {
    const fx = setupNotRunPack("r30-05-portless-conflict");
    const { resultBefore, intentBefore } = seedPassFailWithConflict(fx);
    const res = await runTrapCli(
      ["run", "--all", "--trap-dir", fx.trapDir, "--approvals", join(fx.trapDir, "APPROVALS.md")],
      { NODE_ENV: "test" },
      { baseRepoDir: fx.baseRepoDir, nowMs: () => T0 + 10_000 },
    );
    expect(res.exitCode, res.stderr).toBe(11);
    expect(readFileSync(join(fx.trapDir, "runs", "trap-1", "1", "result.json"), "utf8")).toBe(resultBefore);
    expect(readFileSync(join(fx.trapDir, "runs", "trap-1", "1", ".intent.json"), "utf8")).toBe(intentBefore);
  });
});