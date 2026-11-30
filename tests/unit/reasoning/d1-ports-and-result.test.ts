import { describe, expect, it } from "vitest";
import { validator } from "../../../src/shared-kernel/index.js";
import {
  READ_ONLY_TOOL_NAMES,
  jcs,
  makeAbortedResult,
  makeDecisionResult,
  makeFailedResult,
  makeToolCalledEvent,
  makeToolReturnedEvent,
  parseAbortReason,
  type AbortReason,
  type Decision,
  type TurnFailureDetail,
  type TurnFailureKind,
} from "../../../src/reasoning/index.js";

const checkTurnResult = validator("ports/agent-runtime.v1.schema.json#/$defs/TurnResult");
const checkTurnEvent = validator("ports/agent-runtime.v1.schema.json#/$defs/TurnEvent");

const VALID_TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const VALID_SHA = "a".repeat(64);

describe("D1: ports, constants, JCS, and INV-R10 validated constructors", () => {
  it("exports READ_ONLY_TOOL_NAMES matching C5-ACL-01a / U4-27", () => {
    expect(READ_ONLY_TOOL_NAMES).toEqual([
      "get_goal",
      "list_tasks",
      "get_task_result",
      "read_evidence",
    ]);
  });

  it("constructs valid TurnResult(decision) for all 7 decision tools", () => {
    const decisions: Decision[] = [
      { tool: "classify", args: { size: "small", reason: "single failing unit test" } },
      {
        tool: "submit_plan",
        args: {
          steps: [
            {
              id: "s1",
              objective: "fix parser",
              depends_on: [],
              scope_globs: ["src/parser.ts"],
              acceptance: "unit tests pass",
            },
          ],
        },
      },
      {
        tool: "dispatch",
        args: { step_id: "s1", objective: "patch bug", scope_globs: ["src/**"] },
      },
      { tool: "retry", args: { task_id: VALID_TASK_ID, note: "address review note" } },
      { tool: "replan", args: { reason: "root cause in another module" } },
      {
        tool: "finish",
        args: {
          outcome: "fixed",
          summary: "all checks green",
          evidence: [`artifact:${VALID_SHA}#L1-L10`],
        },
      },
      {
        tool: "stop",
        args: { reason_code: "bad_input", summary: "missing fixture details" },
      },
    ];

    for (const decision of decisions) {
      const result = makeDecisionResult({
        decision,
        usage: { input_tokens: 120, output_tokens: 30 },
        prompt_version: "p1",
      });
      expect(result.kind).toBe("decision");
      expect(checkTurnResult(result)).toEqual({ ok: true, value: result });
    }
  });

  it("rejects invalid decision results (INV-R10)", () => {
    expect(() =>
      makeDecisionResult({
        decision: { tool: "classify", args: { size: "small", reason: "ok" } },
        usage: { input_tokens: 10, output_tokens: 5 },
        prompt_version: "v1",
      }),
    ).toThrow(/TurnResult/);

    expect(() =>
      makeDecisionResult({
        decision: { tool: "classify", args: { size: "small", reason: "ok" } },
        usage: { input_tokens: -1, output_tokens: 5 },
        prompt_version: "p1",
      }),
    ).toThrow(/TurnResult/);

    expect(() =>
      makeDecisionResult({
        decision: { tool: "classify", args: { size: "medium" as "small", reason: "bad" } },
        usage: { input_tokens: 10, output_tokens: 5 },
        prompt_version: "p1",
      }),
    ).toThrow(/TurnResult/);
  });

  it("constructs valid TurnResult(failed) across all failure kinds and 13 detail codes", () => {
    const cases: Array<[TurnFailureKind, TurnFailureDetail, string | null]> = [
      ["agent_step_limit", "step_limit", null],
      ["invalid_decision", "multiple_decisions", null],
      ["invalid_decision", "raw_args_unavailable", null],
      ["invalid_decision", "invalid_arguments", '{"size":"<type:number>"}'],
      ["llm_unavailable", "retries_exhausted", null],
      ["llm_unavailable", "attempt_cap", null],
      ["llm_unavailable", "auth_failed", null],
      ["llm_unavailable", "circuit_open", null],
      ["llm_unavailable", "credential_missing", null],
      ["llm_unavailable", "script_exhausted", null],
      ["llm_unavailable", "script_mismatch", null],
      ["llm_unavailable", "budget_insufficient", null],
      ["llm_unavailable", "adapter_internal_error", null],
    ];

    for (const [failure, detail, invalid_args_preview] of cases) {
      const result = makeFailedResult({
        failure,
        detail,
        invalid_args_preview,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(result.kind).toBe("failed");
      expect(checkTurnResult(result)).toEqual({ ok: true, value: result });
    }
  });

  it("rejects failed results with oversized preview or invalid enum (INV-R10)", () => {
    expect(() =>
      makeFailedResult({
        failure: "invalid_decision",
        detail: "invalid_arguments",
        invalid_args_preview: "x".repeat(2049),
        usage: { input_tokens: 0, output_tokens: 0 },
      }),
    ).toThrow(/TurnResult/);

    expect(() =>
      makeFailedResult({
        failure: "llm_unavailable",
        detail: "unknown_detail" as TurnFailureDetail,
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      }),
    ).toThrow(/TurnResult/);
  });

  it("constructs valid TurnResult(aborted) for all 7 abort_reason values", () => {
    const reasons: AbortReason[] = [
      "turn_timeout",
      "kill",
      "runaway",
      "lease_lost",
      "shutdown",
      "event_sink_failed",
      "event_sink_timeout",
    ];
    for (const abort_reason of reasons) {
      const result = makeAbortedResult({
        abort_reason,
        usage: { input_tokens: 15, output_tokens: 0 },
      });
      expect(result.kind).toBe("aborted");
      expect(checkTurnResult(result)).toEqual({ ok: true, value: result });
    }
  });

  it("rejects invalid aborted results (INV-R10)", () => {
    expect(() =>
      makeAbortedResult({
        abort_reason: "manual_cancel" as AbortReason,
        usage: { input_tokens: 0, output_tokens: 0 },
      }),
    ).toThrow(/TurnResult/);

    expect(() =>
      makeAbortedResult({
        abort_reason: "kill",
        usage: { input_tokens: 1.5, output_tokens: 0 },
      }),
    ).toThrow(/TurnResult/);
  });

  it("maps AbortSignal.reason cleanly via parseAbortReason", () => {
    expect(parseAbortReason("turn_timeout")).toBe("turn_timeout");
    expect(parseAbortReason("kill")).toBe("kill");
    expect(parseAbortReason("runaway")).toBe("runaway");
    expect(parseAbortReason("lease_lost")).toBe("lease_lost");
    expect(parseAbortReason("shutdown")).toBe("shutdown");
    expect(parseAbortReason("event_sink_failed")).toBe("event_sink_failed");
    expect(parseAbortReason("event_sink_timeout")).toBe("event_sink_timeout");
    expect(parseAbortReason(new Error("x"))).toBe("shutdown");
    expect(parseAbortReason("other")).toBe("shutdown");
    expect(parseAbortReason(undefined)).toBe("shutdown");
  });

  it("validates TurnEvent constructors and enforces preview byte caps (8 KiB / 2 KiB)", () => {
    const called = makeToolCalledEvent({
      step: 1,
      tool: "read_evidence",
      preview: "a".repeat(8192),
    });
    expect(checkTurnEvent(called)).toEqual({ ok: true, value: called });
    expect("ok" in called).toBe(false);

    const returned = makeToolReturnedEvent({
      step: 8,
      tool: "classify",
      preview: "b".repeat(2048),
      ok: true,
    });
    expect(checkTurnEvent(returned)).toEqual({ ok: true, value: returned });

    expect(() =>
      makeToolCalledEvent({ step: 1, tool: "get_goal", preview: "a".repeat(8193) }),
    ).toThrow();
    expect(() =>
      makeToolReturnedEvent({ step: 1, tool: "get_goal", preview: "b".repeat(2049), ok: false }),
    ).toThrow();
    expect(() =>
      makeToolCalledEvent({ step: 0, tool: "get_goal", preview: "{}" }),
    ).toThrow();
    expect(() =>
      makeToolCalledEvent({ step: 9, tool: "get_goal", preview: "{}" }),
    ).toThrow();
    expect(() =>
      makeToolCalledEvent({ step: 1, tool: "Bad-Tool", preview: "{}" }),
    ).toThrow();
  });

  it("canonicalizes values deterministically with RFC 8785 jcs", () => {
    expect(jcs({ b: 1, a: { d: -0, c: "hi" } })).toBe('{"a":{"c":"hi","d":0},"b":1}');
    expect(jcs({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(() => jcs(Number.NaN)).toThrow();
    expect(() => jcs(Number.POSITIVE_INFINITY)).toThrow();
  });
});
