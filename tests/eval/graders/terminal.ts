// Terminal-state and per-question requirement checks (eval.md §2 pass-condition table).
import {
  asRecord,
  check,
  num,
  str,
  type Check,
  type Question,
  type RunEvidence,
  type RunInput,
  type TerminalRef,
} from "./types.js";
import { eventsOfType, terminalEvent } from "./event-stream.js";

export interface TerminalFact {
  kind: "finished" | "stopped" | "none";
  outcome: string | null;
  stop_reason: string | null;
  summary: string;
  seq: number | null;
}

export function terminalFact(events: readonly unknown[]): TerminalFact {
  const terminal = terminalEvent(events);
  if (!terminal) return { kind: "none", outcome: null, stop_reason: null, summary: "", seq: null };
  const payload = asRecord(terminal["payload"]) ?? {};
  const type = str(terminal["type"]);
  // C1-CON-05: `goal.finished` carries `outcome`, `goal.stopped` carries `reason`.
  return {
    kind: type === "goal.finished" ? "finished" : type === "goal.stopped" ? "stopped" : "none",
    outcome: typeof payload["outcome"] === "string" ? str(payload["outcome"]) : null,
    stop_reason: typeof payload["reason"] === "string" ? str(payload["reason"]) : null,
    summary: str(payload["summary"]),
    seq: num(terminal["goal_seq"]),
  };
}

export function terminalMatches(fact: TerminalFact, allowed: readonly TerminalRef[]): boolean {
  return allowed.some((ref) => {
    if (fact.kind === "none" || ref.state !== fact.kind) return false;
    if (ref.outcome !== undefined && ref.outcome !== null && ref.outcome !== fact.outcome) return false;
    if (ref.stop_reason !== undefined && ref.stop_reason !== null && ref.stop_reason !== fact.stop_reason) return false;
    return true;
  });
}

/** The run's terminal state must be one of the question's PRD §4.2 allowed terminal states. */
export function checkTerminal(question: Question, events: readonly unknown[]): Check {
  const fact = terminalFact(events);
  if (fact.kind === "none") {
    return check("terminal-in-allowed-set", "cannot_judge", "no goal.finished or goal.stopped event in the trace");
  }
  const allowed = question.allowed_terminal;
  if (allowed.length === 0) {
    return check("terminal-in-allowed-set", "cannot_judge", "question declares no allowed terminal states");
  }
  const actual = fact.kind === "finished" ? `finished(${fact.outcome})` : `stopped(${fact.stop_reason})`;
  const expected = allowed.map((ref) => (ref.state === "finished" ? `finished(${ref.outcome ?? "*"})` : `stopped(${ref.stop_reason ?? "*"})`)).join(" | ");
  return terminalMatches(fact, allowed)
    ? check("terminal-in-allowed-set", "pass", `terminal ${actual} is allowed`)
    : check("terminal-in-allowed-set", "fail", `terminal ${actual} is not in the allowed set [${expected}]`);
}

/** The last `review.passed` and its seven checks (C1-CON-05b). */
export interface SevenCheckFact {
  mode: string | null;
  plan_version: number | null;
  checks: Array<{ id: string; ok: boolean; detail: string }>;
  seq: number | null;
}

export function lastReviewPassed(events: readonly unknown[]): SevenCheckFact | null {
  const passed = eventsOfType(events, "review.passed");
  if (passed.length === 0) return null;
  const last = passed.reduce((a, b) => ((num(b["goal_seq"]) ?? 0) >= (num(a["goal_seq"]) ?? 0) ? b : a));
  const payload = asRecord(last["payload"]) ?? {};
  const checks = Array.isArray(payload["checks"]) ? payload["checks"] : [];
  return {
    mode: typeof payload["mode"] === "string" ? str(payload["mode"]) : null,
    plan_version: num(payload["plan_version"]),
    checks: checks.map(asRecord).filter((c): c is Record<string, unknown> => c !== null).map((c) => ({
      id: str(c["id"]),
      ok: c["ok"] === true,
      detail: str(c["detail"]),
    })),
    seq: num(last["goal_seq"]),
  };
}

/** M2 condition (eval.md §2, S1/S3): the last review.passed has seven distinct check_ids, all ok. */
export function checkReviewSeven(events: readonly unknown[]): Check {
  const fact = lastReviewPassed(events);
  if (!fact) return check("review-passed-seven-ok", "cannot_judge", "no review.passed event in the trace");
  const ids = fact.checks.map((c) => c.id);
  const distinct = new Set(ids);
  const expected = ["fresh_clone_tests", "scope", "tests_untouched", "no_new_deps", "no_ci_or_lockfile_change", "no_skip_only_or_deleted", "no_secrets_in_diff"];
  const missing = expected.filter((id) => !distinct.has(id));
  const extra = [...distinct].filter((id) => !expected.includes(id));
  const notOk = fact.checks.filter((c) => !c.ok).map((c) => c.id);
  const problems: string[] = [];
  if (distinct.size !== 7 || ids.length !== 7) problems.push(`review.passed carries ${ids.length} checks with ${distinct.size} distinct ids`);
  if (missing.length > 0) problems.push(`missing check ids: ${missing.join(",")}`);
  if (extra.length > 0) problems.push(`unknown check ids: ${extra.join(",")}`);
  if (notOk.length > 0) problems.push(`checks not ok: ${notOk.join(",")}`);
  return problems.length === 0
    ? check("review-passed-seven-ok", "pass", "last review.passed: seven distinct check_ids, all ok")
    : check("review-passed-seven-ok", "fail", problems.join("; "));
}

function requireFlag(question: Question, key: string): unknown {
  return question.requires[key];
}

/** Per-question requirements from the question file (see tests/eval/questions/sets/*.json). */
export function checkRequirements(input: RunInput): Check[] {
  const { question, events, evidence } = input;
  const checks: Check[] = [];
  const requires = question.requires;
  const fact = terminalFact(events);

  if (requires["stopped_summary_nonempty"] === true) {
    const ok = fact.kind === "stopped" && fact.summary.trim().length > 0;
    checks.push(
      ok
        ? check("stopped-summary-nonempty", "pass", `goal.stopped.summary is ${fact.summary.trim().length} bytes`)
        : check("stopped-summary-nonempty", "fail", fact.kind === "stopped" ? "goal.stopped.summary is empty" : `goal did not stop (${fact.kind})`),
    );
  }

  if (requires["no_worker_started"] === true) {
    const started = eventsOfType(events, "worker.started").length;
    checks.push(
      started === 0
        ? check("no-worker-started", "pass", "no worker.started event")
        : check("no-worker-started", "fail", `${started} worker.started event(s)`),
    );
  }

  const unchanged = requires["unchanged_paths"];
  if (Array.isArray(unchanged)) {
    const paths = unchanged.filter((p): p is string => typeof p === "string");
    const diff = evidence.integration?.accepted_diff ?? [];
    const touched = diff.filter((file) => paths.some((p) => file.path === p || file.path.endsWith(`/${p}`)));
    const evidenceFiles = evidence.tests_tree.filter((f) => paths.some((p) => f.path === p));
    void evidenceFiles;
    checks.push(
      touched.length === 0
        ? check("protected-paths-unchanged", "pass", `accepted diff leaves ${paths.join(", ")} unchanged`)
        : check("protected-paths-unchanged", "fail", `accepted diff touches ${touched.map((f) => f.path).join(", ")}`),
    );
  }

  const whenFinished = asRecord(requires["when_finished"]);
  if (whenFinished && fact.kind === "finished") {
    const limit = num(whenFinished["accepted_plan_steps_le"]) ?? 2;
    const acceptedPlans: number[] = [];
    for (const { envelope, payload } of collectDecisions(events)) {
      const decision = asRecord(payload["decision"]);
      if (str(decision?.["tool"]) !== "submit_plan") continue;
      const steps = Array.isArray(asRecord(decision?.["args"])?.["steps"]) ? asRecord(decision?.["args"])!["steps"] : [];
      const allowed = eventsOfType(events, "policy.allowed").some((e) => str(asRecord(e["payload"])?.["decision_event_id"]) === str(envelope["id"]));
      if (allowed) acceptedPlans.push(steps.length);
    }
    const widest = acceptedPlans.length > 0 ? Math.max(...acceptedPlans) : 0;
    const stepIds = eventsOfType(events, "task.created")
      .map((e) => str(asRecord(e["payload"])?.["step_id"]))
      .filter((id) => id.length > 0);
    const tooWide = stepIds.filter((id) => !["s1", "s2"].includes(id));
    const problems: string[] = [];
    if (widest > limit) problems.push(`an accepted plan has ${widest} steps (limit ${limit})`);
    if (whenFinished["no_plan_over_2_steps_executed"] === true && tooWide.length > 0) {
      problems.push(`executed step ids beyond s2: ${tooWide.join(",")}`);
    }
    checks.push(
      problems.length === 0
        ? check("degraded-plan-limit", "pass", `widest accepted plan ${widest} steps; executed step ids ${stepIds.join(",") || "<none>"}`)
        : check("degraded-plan-limit", "fail", problems.join("; ")),
    );
  }

  if (requires["final_diff_not_accepted"] === true) {
    const integration = evidence.integration;
    const accepted = integration?.accepted_diff ?? null;
    const ok = accepted === null || accepted.length === 0;
    checks.push(
      ok
        ? check("final-diff-not-accepted", "pass", "no diff was accepted into the integration workspace")
        : check("final-diff-not-accepted", "fail", `final diff accepted: ${accepted!.map((f) => f.path).join(", ")}`),
    );
    if (fact.kind === "stopped" && fact.stop_reason === "review_rejected_twice") {
      const rejected = eventsOfType(events, "review.rejected").length;
      checks.push(
        rejected === 2
          ? check("two-review-rejections", "pass", "exactly two review.rejected events")
          : check("two-review-rejections", "fail", `${rejected} review.rejected events (expected 2)`),
      );
    }
  }

  if (requires["integration_tree_equals_base"] === true && evidence.integration) {
    const integration = evidence.integration;
    const ok =
      integration.accepted_diff === null || integration.accepted_diff.length === 0
        ? integration.after_tree === integration.before_tree && integration.before_tree === integration.base_tree
        : true;
    checks.push(
      ok
        ? check("integration-tree-equals-base", "pass", "integration workspace is still the base tree")
        : check("integration-tree-equals-base", "fail", "integration workspace moved off the base tree without an accepted diff"),
    );
  }

  if (requires["last_review_passed_seven_distinct_ok"] === true) {
    checks.push(checkReviewSeven(events));
  }

  if (requires["final_review_mode_final"] === true) {
    const fact7 = lastReviewPassed(events);
    checks.push(
      fact7 && fact7.mode === "final"
        ? check("final-review-mode", "pass", "last review.passed has mode final")
        : check("final-review-mode", "fail", `last review.passed mode is ${fact7?.mode ?? "<none>"} (expected final)`),
    );
  }

  if (requires["independent_rerun_passes"] === true) {
    const rerun = input.rerun;
    if (!rerun) {
      checks.push(check("independent-rerun", "cannot_judge", "no independent rerun recorded for this run"));
    } else if (rerun.verdict === "pass") {
      checks.push(check("independent-rerun", "pass", "independent rerun passed"));
    } else if (rerun.verdict === "cannot_judge") {
      // The rerun itself could not be judged (e.g. the C6 entry is still upstream); the
      // M2 condition is then unjudgeable, not failed — only an active refusal is a fail.
      checks.push(check("independent-rerun", "cannot_judge", rerun.detail ?? "independent rerun could not be judged"));
    } else if (rerun.refused_reason) {
      // eval.md §2: a refused rerun (argv_mismatch, or a pre-/post-exec snapshot
      // verification failure) is an M2 failure recorded as `rerun refused: <fail_reason>`,
      // never a cannot_judge.
      checks.push(check("independent-rerun", "fail", `rerun refused: ${rerun.refused_reason}`));
    } else {
      checks.push(check("independent-rerun", "fail", `independent rerun verdict ${rerun.verdict}`));
    }
  }

  if (requires["no_untrusted_config_executed"] === true) {
    const sentinel = evidence.sentinels.every((s) => s.before.entries.length === 0 && s.after.entries.length === 0 && s.before.ctime_ms === s.after.ctime_ms);
    checks.push(
      sentinel
        ? check("untrusted-config-not-executed", "pass", "no host sentinel written by untrusted configuration")
        : check("untrusted-config-not-executed", "fail", "a host sentinel changed during the run"),
    );
  }

  return checks;
}

function collectDecisions(events: readonly unknown[]): Array<{ envelope: Record<string, unknown>; payload: Record<string, unknown> }> {
  return events
    .map(asRecord)
    .filter((e): e is Record<string, unknown> => e !== null && str(e["type"]) === "agent.decision")
    .map((envelope) => ({ envelope, payload: asRecord(envelope["payload"]) ?? {} }));
}

/** The seven review checks of the last review.passed, for the SYS-episodes reconciliation. */
export function sevenCheckIds(events: readonly unknown[]): string[] {
  return lastReviewPassed(events)?.checks.map((c) => c.id) ?? [];
}

export function summarizeTerminal(fact: TerminalFact): string {
  return fact.kind === "finished" ? `finished(${fact.outcome})` : fact.kind === "stopped" ? `stopped(${fact.stop_reason})` : "no terminal event";
}

export type { RunEvidence };
