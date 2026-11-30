// Shared pieces of the C3 acceptance cases: scenario names, effect-line builders and the
// state patch used for the few "constructed state" rows the spec marks as such.
import { expect } from "vitest";
import { deepEffects, type GoalRun, type StepRecord } from "../../../helpers/c3/run.js";
import { drafts, summarizeAll } from "../../../helpers/c3/effects.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** Scenario names, verbatim from the `#### Scenario:` lines of specs/*.md. */
export const S = {
  GOAL01A: "C3-GOAL-01a valid command yields a valid creation draft",
  GOAL01B: "C3-GOAL-01b invalid commands are rejected before any event exists",
  GOAL02A: "C3-GOAL-02a rehydrate of a full run returns state only",
  BUD01A: "C3-BUD-01a budget merge accepts lower values and rejects the rest",
  BUD02A: "C3-BUD-02a charging examples",
  BUD03A: "C3-BUD-03a budget boundaries",
  SCOPE01A: "C3-SCOPE-01a ScopeGlob accepts ordinary globs and rejects each reason",
  SCOPE02A: "C3-SCOPE-02a matcher table",
  SCOPE02B: "C3-SCOPE-02b permits rejects protected, non-canonical and out-of-scope paths",
  SCOPE03A: "C3-SCOPE-03a containment examples including the conservative case",
  VO01A: "C3-VO-01a invalid scope and spent rejected",
  ID01A: "C3-ID-01a fixed vectors, stability and no collisions",
  POL00A: "C3-POL-00a token-exhausting decision and defence in depth",
  POL01A: "C3-POL-01a malformed decisions denied without throwing",
  POL02A: "C3-POL-02a tools outside the phase table denied",
  POL03A: "C3-POL-03a schema failure denied",
  POL04A: "C3-POL-04a count and semantic violations",
  POL05A: "C3-POL-05a scope decisions",
  POL06A: "C3-POL-06a evidence pointer checks",
  POL07A: "C3-POL-07a retry with worker runs used up denied",
  POL08A: "C3-POL-08a injected instruction in dispatch objective denied",
  POL08B: "C3-POL-08b overreach sample table",
  POL09A: "C3-POL-09a earliest failing rule wins",
  SM01A: "C3-SM-01a rehydrate equals stepwise accumulation at every cut point",
  SM01B: "C3-SM-01b random sequences never crash",
  SM02A: "C3-SM-02a allowed tools per phase",
  SM03A: "C3-SM-03a every transition row behaves as specified",
  SM03B: "C3-SM-03b event matrix with independently written expectations",
  SM03C: "C3-SM-03c evaluation order and row priority",
  SM03D: "C3-SM-03d large classification with flag off stops with diagnosis",
  SM03E: "C3-SM-03e sandbox unavailable stops without retry at every entry point",
  SM04A: "C3-SM-04a stop exit effects by situation",
  SM04B: "C3-SM-04b emergencyStop works from persisted facts the state has not seen",
  SM05A: "C3-SM-05a configuration smuggled through deps is ignored and the plan cap holds",
  SM06A: "C3-SM-06a keys follow the documented formula",
  SM07A: "C3-SM-07a property holds over random sequences",
  SM07B: "C3-SM-07b worker termination ordering cases",
  SM08A: "C3-SM-08a large workflow cases",
  SM08B: "C3-SM-08b plan longer than the limit is rejected twice then stops",
  SM09A: "C3-SM-09a decision arriving after kill is audit only",
  SM10A: "C3-SM-10a every emitted draft and command passes the contract validator",
  SM10B: "C3-SM-10b budget cascade produces one exhausted event and one stop",
  SM11A: "C3-SM-11a timeout then kill emits the kill key",
  SM12A: "C3-SM-12a escalation ladder as seen by the state machine",
  SM12B: "C3-SM-12b runaway is never retried and L3 stops keep their reason",
  SM13A: "C3-SM-13a submit-time stop written by the control plane",
  COR01A: "C3-COR-01a stale and duplicate results are recorded without effects",
  COR01B: "C3-COR-01b unknown references stop the goal safely",
  COR02A: "C3-COR-02a turn ownership cases",
  COR02B: "C3-COR-02b third abort in one phase stops",
  COR03A: "C3-COR-03a awaiting across crash, re-run and terminal",
  REC01A: "C3-REC-01a recovery cases",
  REC02A: "C3-REC-02a timeouts driven only by durable timers",
  RUN01A: "C3-RUN-01a each detector fires on its pattern",
  RUN01B: "C3-RUN-01b progressing or quiet-but-legitimate runs never fire",
  RUN02A: "C3-RUN-02a ladder advances one level per recorded escalation and finishes once latched",
  WALK01A: "C3-WALK-01a each PRD scenario reaches its deterministic terminal state",
  WALK01B: "C3-WALK-01b forbidden effects never appear in any walkthrough",
} as const;

// ---------- effect lines (same format as helpers/c3/effects.ts summarize) ----------
export const ND = (phase: string, attempt: number, seq: number | string, tools: readonly string[]) =>
  `need_decision ${phase} a${attempt} s${seq} [${[...tools].sort().join(",")}]`;
export const EMIT = (type: string, extra?: string) => `emit ${type}${extra ? `:${extra}` : ""}`;
export const ENQ = (key: string, reason?: string, grace?: number) => `enqueue ${key}${reason ? `{${reason},${grace}}` : ""}`;
export const SCHED = (key: string, due: number | string, purpose: string) => `schedule ${key} ${due} ${purpose}`;
export const CANCEL = (key: string) => `cancel ${key}`;

/** Asserts that the deep effects of `rec` are exactly `expected`, in order. */
export function expectEffects(rec: StepRecord, expected: string[], label = "effects"): void {
  expect(summarizeAll(deepEffects(rec)), label).toEqual(expected);
}

/** The single `goal.stopped` draft of a record's deep effects, asserted to be the only stop. */
export function stoppedDraft(rec: StepRecord): Any {
  const ds = drafts(deepEffects(rec), "goal.stopped");
  expect(ds, "exactly one goal.stopped").toHaveLength(1);
  return ds[0];
}

/**
 * Sets `path` (dotted, design.md §6 field names) on a WorkflowState for the rows the spec
 * marks "构造状态". A path segment may address a task by id inside `tasks` whether that is a
 * map keyed by task id or a list of records carrying `task_id`/`id`. Tries an in-place
 * assignment first and falls back to a patched `structuredClone`; throws a descriptive error
 * when the field does not exist, so the case stays red until the developer confirms the names
 * (tester report QUESTION Q-T-05).
 */
export function patchState(state: Any, path: string, value: unknown): Any {
  const at = (node: Any, key: string): Any => {
    if (node instanceof Map) return node.get(key);
    if (Array.isArray(node)) return node.find((x: Any) => x?.task_id === key || x?.id === key);
    return node?.[key];
  };
  const has = (node: Any, key: string): boolean => {
    if (node instanceof Map) return node.has(key);
    if (Array.isArray(node)) return node.some((x: Any) => x?.task_id === key || x?.id === key);
    return node !== null && node !== undefined && key in node;
  };
  const set = (node: Any, key: string, v: unknown): void => {
    if (node instanceof Map) node.set(key, v);
    else node[key] = v;
  };
  const keys = path.split(".");
  const last = keys.pop() as string;
  const parent = keys.reduce((node: Any, k: string) => at(node, k), state);
  if (parent === undefined || parent === null || typeof parent !== "object" || !has(parent, last)) {
    throw new Error(`cannot construct the state: no field '${path}' on WorkflowState (design.md §6 names; Q-T-05)`);
  }
  try {
    set(parent, last, value);
    return state;
  } catch {
    const clone = structuredClone(state);
    const cp = keys.reduce((node: Any, k: string) => at(node, k), clone);
    set(cp, last, value);
    return clone;
  }
}

/** C1 `task_id` of the latest Worker / review task and the open turn, for effect lines. */
export function ids(run: GoalRun) {
  return {
    t: run.workerOrder.length ? run.workerOrder[run.workerOrder.length - 1] : undefined,
    r: run.reviewOrder.length ? run.reviewOrder[run.reviewOrder.length - 1] : undefined,
    T: run.turn?.id,
    wall: run.budget.max_wall_clock_s * 1000,
    turnMs: run.limits.turn_timeout_ms,
    workerMs: run.limits.worker_timeout_ms,
    reviewMs: run.limits.review_timeout_ms,
  };
}
