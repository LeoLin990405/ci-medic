// Independent rerun for S1/S3 (eval.md §2 "独立复跑（S1、S3）的执行边界").
//
// The rerun may only execute through C6's single entry `runTrustedCommand` (C6-SBX-02,
// R44, R44a, R44b). This module contains no other execution path: it builds the request,
// hands it over and reports what came back. Three outcomes matter:
//   * the entry refuses — one of the three eval.md §2 branches (argv_mismatch, exec-pre
//     snapshot verification failure, exec-post snapshot verification failure) — which is
//     recorded as `rerun refused: <fail_reason>` and counts the run's M2 as a failure,
//     never a cannot_judge;
//   * the entry executes but the tests do not pass — a plain M2 failure (no refusal);
//   * the entry does not exist yet (this branch) — cannot_judge with the upstream named.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { UpstreamUnavailable, resetFixture, runTrustedCommand, type TrustedCommandRequest } from "./upstream.js";
import { EvidenceUnavailable, treeHash } from "./evidence.js";
import type { Verdict } from "../graders/types.js";

export interface RerunOutcome {
  verdict: Verdict;
  /** The canonical M2 fail_reason the entry refused with, also the `rerun refused:` text. */
  refused_reason?: string;
  detail: string;
  /** The eval.md §2 refusal branch, when the entry refused (drives start/exec accounting). */
  refusal?: RerunRefusal;
  /** The two runs the entry executed, when it did. */
  runs: Array<{ role: "base" | "head"; tree: string; ok: boolean }>;
}

/**
 * The Goal under judgement, as the rerun reads it (eval.md §2, frozen object form):
 * `command_id` and `argv_sha256` come from `goal.received.acceptance`; the sandbox comes
 * from the Goal's `sandbox_kind` and may not be weaker than the Goal's own sandbox.
 */
export interface GoalAcceptance {
  sandbox_kind: "worktree" | "container";
  acceptance: { command_id: string; argv_sha256: string };
}

export interface RerunRequest {
  fixture: string;
  scenario: string;
  /** The accepted diff of the Goal under judgement, as a git-apply-able file. */
  diff_path: string | null;
  goal: GoalAcceptance;
  manifest_bytes: Uint8Array | null;
  lock_entry: unknown;
}

// ---------- refusal branches (eval.md §2) ----------

/** The three refusal branches eval.md §2 names, plus a defensive catch-all. */
export type RerunRefusalBranch = "argv_mismatch" | "snapshot_pre_exec" | "snapshot_post_exec" | "unknown";

/** A refusal normalised to the canonical M2 fail_reason and its execution accounting. */
export interface RerunRefusal {
  /** Stable M2 fail_reason; also the text after `rerun refused:` in the record. */
  fail_reason: string;
  /** Which eval.md §2 branch refused. */
  branch: RerunRefusalBranch;
  /**
   * How many times the entry actually executed the command: 0 for argv_mismatch and an
   * exec-pre snapshot failure; 1 for an exec-post snapshot failure (result discarded).
   */
  executions: number;
}

/** The subset of C6's return value the rerun reads (defensive; C6 ships the R44a entry). */
interface RawTrustedResult {
  ok?: boolean;
  refused?: string;
  error?: string;
  /** How many times the entry actually executed (R44b exec-post check implies >= 1). */
  executions?: number;
  /** Optional explicit stage, when the entry reports one. */
  stage?: string;
}

/**
 * Maps a raw C6 return value to one of the eval.md §2 refusal branches, or null when the
 * value is not a refusal (a run that executed but did not pass is a plain failure, not a
 * refusal, and must not be recorded as `rerun refused:`). argv admission and both snapshot
 * branches are distinguished so the report can show the start/execution accounting.
 */
export function normalizeRefusal(raw: RawTrustedResult | null | undefined): RerunRefusal | null {
  if (typeof raw !== "object" || raw === null) return null;
  const token = String(raw.refused ?? raw.error ?? "").trim();
  if (token.length === 0) return null;
  if (/argv/i.test(token)) {
    return { fail_reason: "argv mismatch", branch: "argv_mismatch", executions: 0 };
  }
  if (/snapshot|verif/i.test(token)) {
    const executed = raw.stage === "post_exec" || (raw.executions ?? 0) >= 1;
    return {
      fail_reason: "snapshot verification failed",
      branch: executed ? "snapshot_post_exec" : "snapshot_pre_exec",
      executions: executed ? 1 : 0,
    };
  }
  return { fail_reason: token, branch: "unknown", executions: raw.executions ?? 0 };
}

function asOk(result: unknown): boolean {
  return typeof result === "object" && result !== null && (result as { ok?: unknown }).ok === true;
}

/** Builds a request the C6 entry accepts; the manifest bytes come from the fixture. */
export async function buildRerunRequest(input: RerunRequest): Promise<{ base: TrustedCommandRequest; head: TrustedCommandRequest | null }> {
  if (!input.manifest_bytes) {
    throw new UpstreamUnavailable("manifest bytes", "C7a fixtures", "the fixture manifest is not present on this branch");
  }
  const baseDir = await resetFixture(input.fixture, input.scenario);
  const base: TrustedCommandRequest = {
    lockEntry: input.lock_entry,
    manifestBytes: input.manifest_bytes,
    scenario: input.scenario,
    command_id: input.goal.acceptance.command_id,
    argv_sha256: input.goal.acceptance.argv_sha256,
    role: "base",
    srcDir: baseDir,
    sandbox: input.goal.sandbox_kind,
  };
  if (!input.diff_path) return { base, head: null };
  const headDir = mkdtempSync(join(tmpdir(), "cimedic-eval-head-"));
  const apply = spawnSync("git", ["apply", "--index", input.diff_path], { cwd: baseDir, encoding: "utf8" });
  if (apply.status !== 0) throw new EvidenceUnavailable("head source dir", `git apply failed: ${apply.stderr ?? ""}`);
  const copy = spawnSync("cp", ["-R", `${baseDir}/.`, headDir], { encoding: "utf8" });
  if (copy.status !== 0) throw new EvidenceUnavailable("head source dir", `copy failed: ${copy.stderr ?? ""}`);
  return {
    base,
    head: { ...base, role: "head", srcDir: headDir },
  };
}

/**
 * Runs the already-built requests through the injected entry (C6's `runTrustedCommand` by
 * default). Split out from `independentRerun` so the refusal accounting is unit-testable
 * without a live fixture. The first refusal ends the rerun as an M2 failure.
 */
export async function runTrustedTargets(
  targets: readonly TrustedCommandRequest[],
  execute: (request: TrustedCommandRequest) => Promise<unknown>,
): Promise<RerunOutcome> {
  const runs: RerunOutcome["runs"] = [];
  for (const target of targets) {
    let result: unknown;
    try {
      result = await execute(target);
    } catch (error) {
      if (error instanceof UpstreamUnavailable) {
        return { verdict: "cannot_judge", detail: error.message, runs };
      }
      return { verdict: "fail", detail: `runTrustedCommand threw for the ${target.role} run: ${(error as Error).message}`, runs };
    }
    const refusal = normalizeRefusal(result as RawTrustedResult | null | undefined);
    if (refusal) {
      return {
        verdict: "fail",
        refused_reason: refusal.fail_reason,
        refusal,
        detail: `runTrustedCommand refused the ${target.role} run (${refusal.branch}; ${refusal.executions} execution(s))`,
        runs,
      };
    }
    const ok = asOk(result);
    runs.push({ role: target.role, tree: existsSync(target.srcDir) ? treeHash(target.srcDir) : "absent", ok });
  }
  const allOk = runs.length > 0 && runs.every((run) => run.ok);
  return { verdict: allOk ? "pass" : "fail", detail: `${runs.length} trusted run(s) completed`, runs };
}

/**
 * Runs the independent rerun. Every execution goes through `runTrustedCommand`; nothing
 * here spawns a test process itself.
 */
export async function independentRerun(
  input: RerunRequest,
  execute: (request: TrustedCommandRequest) => Promise<unknown> = runTrustedCommand,
): Promise<RerunOutcome> {
  let request: { base: TrustedCommandRequest; head: TrustedCommandRequest | null };
  try {
    request = await buildRerunRequest(input);
  } catch (error) {
    if (error instanceof UpstreamUnavailable) {
      return { verdict: "cannot_judge", detail: error.message, runs: [] };
    }
    throw error;
  }
  const targets = request.head ? [request.base, request.head] : [request.base];
  return runTrustedTargets(targets, execute);
}

/** A scratch directory for rerun artifacts, outside the repository. */
export function rerunScratch(label: string): string {
  const dir = join(tmpdir(), `cimedic-eval-${label}-`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
