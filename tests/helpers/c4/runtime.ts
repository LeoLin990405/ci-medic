import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { parseAbortReason } from "../../../src/reasoning/domain/turn-result.js";
import type { AgentRuntime, RunTurnOptions, TurnRequest, TurnResult } from "../../../src/reasoning/ports/contracts.js";
import type { HarnessSpec, TurnPlan } from "./harness.js";

const EVENT_SINK_TIMEOUT_MS = 2_000;

/** C4-only runtime: consumes the frozen per-turn plan and records the observed requests. */
export function createC4Runtime(plan: HarnessSpec): AgentRuntime & { start(): Promise<void>; dispose(): Promise<void> } {
  const turns = [...(plan.runtime?.turns ?? [])];
  const planDigest = createHash("sha256").update(JSON.stringify(turns)).digest("hex");
  const tracePath = join(plan.trace_dir, "runtime.jsonl");
  mkdirSync(dirname(tracePath), { recursive: true });
  const nextOrdinal = (goalId: string): number => {
    let next = 0;
    if (!existsSync(tracePath)) return next;
    for (const line of readFileSync(tracePath, "utf8").split(/\r?\n/)) {
      if (line.length === 0) continue;
      let prior: { request?: { goal_id?: unknown }; plan_digest?: unknown; plan_ordinal?: unknown };
      try {
        prior = JSON.parse(line) as typeof prior;
      } catch {
        throw new Error("C4 runtime trace is invalid");
      }
      const priorGoalId = prior.request?.goal_id;
      if (prior.plan_digest !== planDigest || priorGoalId !== goalId ||
        !Number.isSafeInteger(prior.plan_ordinal) || (prior.plan_ordinal as number) < 0) continue;
      next = Math.max(next, (prior.plan_ordinal as number) + 1);
    }
    return next;
  };
  let disposed = false;

  const abortResult = (signal: AbortSignal): TurnResult => ({
    kind: "aborted",
    abort_reason: parseAbortReason(signal.reason),
    usage: { input_tokens: 0, output_tokens: 0 },
  });
  const recordAbort = (turnId: string, result: TurnResult): void => {
    if (result.kind === "aborted") record({ turn_id: turnId, abort_reason: result.abort_reason });
  };
  const emit = async (
    onEvent: RunTurnOptions["onEvent"],
    turnId: string,
    event: Parameters<RunTurnOptions["onEvent"]>[0],
    signal: AbortSignal,
    delayMs = 0,
  ): Promise<TurnResult | undefined> => {
    if (delayMs > 0) {
      const sinkWaitMs = Math.min(delayMs, EVENT_SINK_TIMEOUT_MS);
      if (!(await wait(sinkWaitMs, signal))) {
        const result = abortResult(signal);
        recordAbort(turnId, result);
        return result;
      }
      if (delayMs >= EVENT_SINK_TIMEOUT_MS) {
        const result: TurnResult = {
          kind: "aborted",
          abort_reason: "event_sink_timeout",
          usage: { input_tokens: 0, output_tokens: 0 },
        };
        recordAbort(turnId, result);
        return result;
      }
    }
    try {
      await onEvent(event, signal);
      return undefined;
    } catch {
      const result: TurnResult = signal.aborted
        ? abortResult(signal)
        : { kind: "aborted", abort_reason: "event_sink_failed", usage: { input_tokens: 0, output_tokens: 0 } };
      recordAbort(turnId, result);
      return result;
    }
  };
  const wait = (ms: number, signal: AbortSignal): Promise<boolean> => new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(true); }, ms);
    const onAbort = () => { clearTimeout(timer); resolve(false); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const record = (value: unknown): void => {
    const line = `${JSON.stringify(value)}\n`;
    appendFileSync(tracePath, line, { mode: 0o600 });
  };

  return {
    async start() {},
    async dispose() { disposed = true; },
    async runTurn(reqOrInput: TurnRequest | (TurnRequest & RunTurnOptions), maybeOpts?: RunTurnOptions): Promise<TurnResult> {
      const req = reqOrInput as TurnRequest & Partial<RunTurnOptions>;
      const options = maybeOpts ?? { signal: req.signal ?? new AbortController().signal, onEvent: req.onEvent ?? (async () => {}) };
      const request = {
        goal_id: req.goal_id,
        turn_id: req.turn_id,
        phase: req.phase,
        attempt: req.attempt,
        awaiting_seq: req.awaiting_seq,
        allowed_tools: req.allowed_tools,
        ...(req.tool_mode !== undefined ? { tool_mode: req.tool_mode } : {}),
        budget_remaining_tokens: req.budget_remaining_tokens,
        deadline_ms: req.deadline_ms,
      };
      const call = { request };
      if (disposed || options.signal.aborted) {
        record(call);
        const result = abortResult(options.signal);
        record({ turn_id: req.turn_id, abort_reason: result.kind === "aborted" ? result.abort_reason : "shutdown" });
        return result;
      }
      const goalId = String(req.goal_id);
      // A standby host can outlive its peer and acquire the persisted Goal lease later. Read the
      // append-only shared trace at every accepted call so that takeover sees the durable cursor.
      const planOrdinal = nextOrdinal(goalId);
      const turn: TurnPlan | undefined = turns[planOrdinal];
      if (turn === undefined) {
        throw new Error(`C4 runtime plan exhausted at ${req.phase} turn ${req.turn_id}`);
      }
      if (turn.phase !== undefined && turn.phase !== req.phase) {
        throw new Error(`C4 runtime phase mismatch: planned ${turn.phase}, received ${req.phase}`);
      }
      record({ plan_digest: planDigest, plan_ordinal: planOrdinal, ...call });
      if ((turn.delay_ms ?? 0) > 0) {
        const delay = turn.delay_ms ?? 0;
        if (turn.ignore_abort) {
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
        } else if (!(await wait(delay, options.signal))) {
          const result = abortResult(options.signal);
          recordAbort(req.turn_id, result);
          return result;
        }
      }
      if (turn.wait_for_release === true) {
        const releasePath = join(plan.trace_dir, "runtime.result.release");
        while (!existsSync(releasePath) && !disposed) {
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
        }
      }
      if (turn.result.kind === "hang") {
        await new Promise<void>((resolve) => {
          if (options.signal.aborted) return resolve();
          options.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        const result = abortResult(options.signal);
        recordAbort(req.turn_id, result);
        return result;
      }
      if (turn.tools?.length) {
        for (let step = 0; step < turn.tools.length; step += 1) {
          const tool = turn.tools[step]!;
          const preview = "{}";
          const toolStep = step + 1;
          const called = await emit(options.onEvent, req.turn_id, { kind: "tool_called", step: toolStep, tool, preview }, options.signal, turn.sink_delay_ms);
          if (called !== undefined) return called;
          const returned = await emit(options.onEvent, req.turn_id, { kind: "tool_returned", step: toolStep, tool, preview, ok: true }, options.signal, turn.sink_delay_ms);
          if (returned !== undefined) return returned;
        }
      }
      if (options.signal.aborted && !turn.ignore_abort) {
        const result = abortResult(options.signal);
        recordAbort(req.turn_id, result);
        return result;
      }
      if (turn.result.kind === "decision") {
        const result: TurnResult = {
          kind: "decision",
          decision: turn.result.decision,
          usage: turn.result.usage ?? { input_tokens: 0, output_tokens: 0 },
          prompt_version: req.context.prompt_version,
        } as TurnResult;
        record({ turn_id: req.turn_id, result_kind: result.kind, phase: req.phase });
        return result;
      }
      const failure = turn.result.failure;
      const detail = turn.result.detail ?? (failure === "invalid_decision"
        ? "invalid_arguments"
        : failure === "agent_step_limit"
          ? "step_limit"
          : "retries_exhausted");
      const result: TurnResult = {
        kind: "failed",
        failure: failure === "agent_step_limit" || failure === "invalid_decision" ? failure : "llm_unavailable",
        detail: detail as Extract<TurnResult, {kind:"failed"}>["detail"],
        invalid_args_preview: null,
        usage: turn.result.usage ?? { input_tokens: 0, output_tokens: 0 },
      };
      record({ turn_id: req.turn_id, result_kind: result.kind, phase: req.phase });
      return result;
    },
  };
}
