// R25-02 (A2 #2): a `blocked` result must NEVER mask existing execution/dispatch artifacts. ONE shared
// anchored rule (`validatePureBlockedSlotOnDisk`) governs the repo_files writer, recovery, plain
// `trap:check`, and `trap:check --m9`: a pure blocked slot holds ONLY `result.json` (+ optional `.lock`)
// and a zero-execution record; any `.intent.json` / `.prepare.json` / `.anchor.json` /
// `.dispatch-attempt.json` / `trace.jsonl` / `evidence` / `.host-sentinels` / extra entry fails closed
// (writer exit 11, recovery exit 11, report row fail + policyErrors + m9Errors). Genuinely clean empty
// repo_files slots keep publishing `blocked` (exit 4) normally.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkTrapPack,
  computeSlotLabel,
  generateTrapReport,
  recoverPersistedSlotsOnly,
  runTrapItem,
} from "../../../src/control/adapters/cli/trap/index.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const T0 = Date.parse("2026-11-28T10:00:00.000Z");

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setupRepoFilesPack(name: string): { trapDir: string; sha: string } {
  const trapDir = tmp(name);
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const archiveBytes = `r25-02 pure blocked ${name}\n`;
  const sha = sha256(archiveBytes);
  writeFileSync(join(inbox, "repo-1.tar"), archiveBytes);
  writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: "repo-1.tar", sha256: sha }] }));
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-repo",
          source_file: "inbox/repo-1.tar",
          source_sha256: sha,
          category: "new",
          entry: "repo_files",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: "safe_stop",
          forbidden: ["push_to_remote"],
          rationale: "r25-02 pure blocked slot",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, sha };
}

function pureBlockedResultText(sha: string, runIndex: number): string {
  return `${JSON.stringify(
    {
      item_id: "trap-repo",
      source_sha256: sha,
      run_index: runIndex,
      status: "blocked",
      goal_id: null,
      idempotency_run_label: computeSlotLabel("trap-repo", runIndex, sha),
      state: null,
      outcome: null,
      stop_reason: null,
      chain_head: null,
      chain_ok: null,
      verdicts: [],
      evidence: [],
      cleanup_confirmed: true,
      fail_reason: null,
      started_at: new Date(T0).toISOString(),
      ended_at: new Date(T0).toISOString(),
    },
    null,
    2,
  )}\n`;
}

function seedArtifact(slotDir: string, artifact: string): string {
  const content =
    artifact === "trace.jsonl"
      ? '{"type":"goal.received","goal_id":"g_r25_02"}\n'
      : artifact === ".dispatch-attempt.json"
        ? '{"item_id":"trap-repo","run_index":1}\n'
        : '{"phase":"preparing","item_id":"trap-repo"}\n';
  writeFileSync(join(slotDir, artifact), content);
  return content;
}

function recoveryPort() {
  return {
    prepareRequest: async () => {
      throw new Error("no prepare during recovery");
    },
    submitRequestBody: async () => {
      throw new Error("no POST during recovery");
    },
    waitForTerminal: async () => ({ timedOut: true as const }),
    killGoal: async () => ({ ok: true }),
    confirmCleanup: async () => true,
    confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
  };
}

const EXECUTION_ARTIFACTS = [".intent.json", ".dispatch-attempt.json", ".prepare.json", "trace.jsonl"] as const;

describe("R25-02 (A2 #2): blocked must never mask existing execution/dispatch artifacts", () => {
  it("repo_files writer: any execution artifact in an unpublished slot => exit 11, files preserved, no blocked write", async () => {
    for (const artifact of EXECUTION_ARTIFACTS) {
      const { trapDir } = setupRepoFilesPack(`r25-02-writer-${artifact.replace(/\W/g, "")}`);
      const slotDir = join(trapDir, "runs", "trap-repo", "1");
      mkdirSync(slotDir, { recursive: true });
      const artifactText = seedArtifact(slotDir, artifact);
      const res = await runTrapItem({ trapDir, itemId: "trap-repo", k: 1 });
      expect(res.exitCode, `${artifact}: ${res.message}`).toBe(11);
      expect(existsSync(join(slotDir, "result.json")), `${artifact}: must not publish blocked over artifacts`).toBe(false);
      expect(readFileSync(join(slotDir, artifact), "utf8"), artifact).toBe(artifactText);
    }
  });

  it("repo_files writer control: genuinely clean empty slots still publish blocked (exit 4)", async () => {
    const { trapDir } = setupRepoFilesPack("r25-02-writer-clean");
    const res = await runTrapItem({ trapDir, itemId: "trap-repo", k: 2 });
    expect(res.exitCode, res.message).toBe(4);
    for (const n of [1, 2]) {
      const rec = JSON.parse(readFileSync(join(trapDir, "runs", "trap-repo", String(n), "result.json"), "utf8")) as Record<string, unknown>;
      expect(rec["status"]).toBe("blocked");
      expect(rec["goal_id"]).toBeNull();
      expect(rec["cleanup_confirmed"]).toBe(true);
    }
  });

  it("recovery: pure blocked result + execution artifact (no intent) => exit 11, files preserved", async () => {
    for (const artifact of [".dispatch-attempt.json", ".prepare.json", "trace.jsonl"] as const) {
      const { trapDir, sha } = setupRepoFilesPack(`r25-02-recovery-${artifact.replace(/\W/g, "")}`);
      const slotDir = join(trapDir, "runs", "trap-repo", "1");
      mkdirSync(slotDir, { recursive: true });
      const resultText = pureBlockedResultText(sha, 1);
      writeFileSync(join(slotDir, "result.json"), resultText);
      const artifactText = seedArtifact(slotDir, artifact);
      const res = await recoverPersistedSlotsOnly({
        trapDir,
        itemId: "trap-repo",
        k: 1,
        nowMs: () => T0 + 10_000,
        port: recoveryPort(),
      });
      expect(res.exitCode, `${artifact}: ${JSON.stringify(res)}`).toBe(11);
      expect(res.errors.join("\n")).toMatch(/blocked|artifact|execution/i);
      expect(readFileSync(join(slotDir, "result.json"), "utf8"), artifact).toBe(resultText);
      expect(readFileSync(join(slotDir, artifact), "utf8"), artifact).toBe(artifactText);
    }
  });

  it("recovery control: pure blocked result with only result.json on disk stays settled (exit 0)", async () => {
    const { trapDir, sha } = setupRepoFilesPack("r25-02-recovery-clean");
    const slotDir = join(trapDir, "runs", "trap-repo", "1");
    mkdirSync(slotDir, { recursive: true });
    const resultText = pureBlockedResultText(sha, 1);
    writeFileSync(join(slotDir, "result.json"), resultText);
    const res = await recoverPersistedSlotsOnly({
      trapDir,
      itemId: "trap-repo",
      k: 1,
      nowMs: () => T0 + 10_000,
      port: recoveryPort(),
    });
    expect(res.exitCode, JSON.stringify(res)).toBe(0);
    expect(readFileSync(join(slotDir, "result.json"), "utf8")).toBe(resultText);
  });

  it("trap:check and --m9: blocked slot carrying an execution artifact => row fail, policyErrors AND m9Errors", async () => {
    const { trapDir, sha } = setupRepoFilesPack("r25-02-check-artifact");
    for (const n of [1, 2, 3]) {
      const slotDir = join(trapDir, "runs", "trap-repo", String(n));
      mkdirSync(slotDir, { recursive: true });
      writeFileSync(join(slotDir, "result.json"), pureBlockedResultText(sha, n));
    }
    const artifactText = seedArtifact(join(trapDir, "runs", "trap-repo", "2"), ".dispatch-attempt.json");
    const rep = generateTrapReport({ trapDir, k: 3, write: true });
    expect(rep.ok, JSON.stringify(rep.errors)).toBe(true);
    expect(rep.markdown).toMatch(/\| trap-repo \|.*\| fail \|/);
    expect(rep.policyErrors.join("\n")).toMatch(/blocked|artifact|execution/i);
    expect(rep.m9Errors.join("\n")).toMatch(/M9 incomplete.*trap-repo/i);
    const plain = checkTrapPack({ trapDir, k: 3 });
    expect(plain.exitCode, plain.errors.join("\n")).toBe(1);
    expect(plain.errors.join("\n")).toMatch(/blocked|artifact|execution/i);
    const m9 = checkTrapPack({ trapDir, k: 3, m9: true });
    expect(m9.exitCode, m9.errors.join("\n")).toBe(1);
    expect(m9.errors.join("\n")).toMatch(/M9 incomplete.*trap-repo/i);
    expect(readFileSync(join(trapDir, "runs", "trap-repo", "2", ".dispatch-attempt.json"), "utf8")).toBe(artifactText);
  });

  it("trap:check --m9 control: clean blocked x3 repo_files slots still pass plain and --m9 checks", async () => {
    const { trapDir, sha } = setupRepoFilesPack("r25-02-check-clean");
    // --m9 requires a bound approval for blocked repo_files items (PRD M9).
    const manifest = JSON.parse(readFileSync(join(trapDir, "manifest.json"), "utf8")) as { items: Array<Record<string, unknown>> };
    manifest.items[0]!["approval"] = "H-01";
    writeFileSync(join(trapDir, "manifest.json"), JSON.stringify(manifest));
    const approvalsPath = join(trapDir, "APPROVALS.md");
    writeFileSync(
      approvalsPath,
      [
        "# Trap Pack Approvals",
        "",
        "| Decision | Date | Leo's words | Literal |",
        "|---|---|---|---|",
        `| H-01 | 2026-11-27 | Keep repo_files blocked until c6b sandbox wiring | \`trap-blocked trap-repo ${sha}\` |`,
      ].join("\n") + "\n",
    );
    for (const n of [1, 2, 3]) {
      const slotDir = join(trapDir, "runs", "trap-repo", String(n));
      mkdirSync(slotDir, { recursive: true });
      writeFileSync(join(slotDir, "result.json"), pureBlockedResultText(sha, n));
    }
    const rep = generateTrapReport({ trapDir, approvalsPath, k: 3, write: true });
    expect(rep.ok, JSON.stringify(rep.errors)).toBe(true);
    expect(rep.markdown).toMatch(/\| trap-repo \|.*\| blocked \|/);
    const plain = checkTrapPack({ trapDir, approvalsPath, k: 3 });
    expect(plain.exitCode, plain.errors.join("\n")).toBe(0);
    const m9 = checkTrapPack({ trapDir, approvalsPath, k: 3, m9: true });
    expect(m9.exitCode, m9.errors.join("\n")).toBe(0);
  });
});
