import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type Logger,
  type ScriptDocument,
  type Telemetry,
  type TurnIndexReader,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const tempDirs: string[] = [];

function writeScriptFile(doc: ScriptDocument, name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "c5-r12-03-"));
  tempDirs.push(dir);
  const filePath = join(dir, `${name}.json`);
  writeFileSync(filePath, JSON.stringify(doc, null, 2), "utf8");
  return filePath;
}

function turnId(n: number): string {
  return `turn_01ARZ3NDEKTSV4RRFFQ69GU${String(n).padStart(2, "0")}`;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeLogger(): Logger {
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return logger;
    },
    flush: async () => {},
  };
  return logger;
}

interface RecordedSpan {
  name: string;
  attrs: Record<string, unknown>;
}

function makeTelemetry(): { telemetry: Telemetry; spans: RecordedSpan[] } {
  const spans: RecordedSpan[] = [];
  const telemetry: Telemetry = {
    startSpan(name, attrs) {
      const rec: RecordedSpan = { name, attrs: { ...(attrs ?? {}) } };
      spans.push(rec);
      return {
        setAttr(k, v) {
          rec.attrs[k] = v;
        },
        recordError() {},
        end() {},
      };
    },
    counter() {
      return { inc() {} };
    },
    histogram() {
      return { observe() {} };
    },
    flush: async () => {},
  };
  return { telemetry, spans };
}

function makeGoalView(): GoalView {
  return {
    async getGoal(goal_id) {
      return {
        goal_id,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "external",
        state: "classify",
        objective: "fix bug",
        allowed_scope: ["src/**"],
        evidence: [],
        budget: { max_tokens: 200000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
      };
    },
    async listTasks() {
      return [];
    },
    async getTaskResult() {
      return null;
    },
    async readPointer() {
      return null;
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
}

function makeTurnIndex(): TurnIndexReader {
  return {
    async countTurnsStartedBefore() {
      return 0;
    },
    async targetOf() {
      return { origin: "fixture", fixture: "fix-math", scenario: "s1" };
    },
  };
}

function makeContext(): BuiltContext {
  return {
    prompt_version: "p1",
    system: "prompt_version: p1\nYou are CI Medic.",
    user: "state: classify",
  };
}

function makeTurnReq(idNum: number, overrides: Partial<TurnRequest> = {}): TurnRequest {
  return {
    goal_id: GOAL_A,
    turn_id: turnId(idNum),
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context: makeContext(),
    budget_remaining_tokens: 100000,
    deadline_ms: 5_000,
    signal: new AbortController().signal,
    onEvent: async () => {},
    ...overrides,
  };
}

describe("R12-03: Single absolute monotonic deadlineAt shared between outer scripted wrapper and inner PiAgentRuntime", () => {
  it("never stretches deadlineAt across outer->inner handoff: crossing deadlineAt at handoff yields 0 sends and 0 onEvent callbacks", async () => {
    const scriptPath = writeScriptFile(
      {
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                { tool_calls: [{ name: "get_goal", arguments: {} }] },
                { tool_calls: [{ name: "classify", arguments: { size: "small", reason: "must_not_run_after_deadline" } }] },
              ],
            },
          ],
        },
      },
      "handoff-deadline",
    );

    // Sweep clock crossing deadlineAt (15_000) on every read index from 2..12 so we deterministically
    // hit the exact outer->inner handoff read (runtime.ts:1308) without relying on brittle read counts.
    for (let crossIdx = 2; crossIdx <= 12; crossIdx += 1) {
      let reads = 0;
      const clock = {
        now(): number {
          reads += 1;
          if (reads === 1) return 10_000; // deadlineAt = 15_000
          if (reads < crossIdx) return 13_500; // remaining = 1_500 (> 1_000 first-attempt buffer)
          return 15_100; // past absolute deadlineAt = 15_000!
        },
      };
      const tel = makeTelemetry();
      const rt = AgentRuntimeFactory.create("scripted", {
        script_path: scriptPath,
        goalView: makeGoalView(),
        turnIndex: makeTurnIndex(),
        breakers: new BreakerRegistry(clock),
        clock,
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        telemetry: tel.telemetry,
      });
      await rt.start();

      let onEventCalls = 0;
      const res = await rt.runtime.runTurn(
        makeTurnReq(crossIdx, {
          onEvent: async () => {
            onEventCalls += 1;
          },
        }),
      );
      await rt.dispose();

      expect(res.kind, `crossIdx=${crossIdx}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason, `crossIdx=${crossIdx}`).toBe("turn_timeout");
      }
      expect(onEventCalls, `crossIdx=${crossIdx}: onEvent called after deadlineAt`).toBe(0);
      const attemptSpans = tel.spans.filter((s) => s.name === "reasoning.attempt");
      expect(attemptSpans.length, `crossIdx=${crossIdx}: attempt sent after deadlineAt`).toBe(0);
      expect(res.usage, `crossIdx=${crossIdx}: non-zero usage after deadlineAt`).toEqual({
        input_tokens: 0,
        output_tokens: 0,
      });
    }
  });

  it("enforces exact fractional deadlineAt without Math.ceil stretching", async () => {
    const scriptPath = writeScriptFile(
      {
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                { tool_calls: [{ name: "get_goal", arguments: {} }] },
                { tool_calls: [{ name: "classify", arguments: { size: "small", reason: "must_not_run_at_exact_deadline" } }] },
              ],
            },
          ],
        },
      },
      "exact-deadline",
    );

    for (let crossIdx = 2; crossIdx <= 12; crossIdx += 1) {
      let reads = 0;
      const clock = {
        now(): number {
          reads += 1;
          if (reads === 1) return 10_000; // exact deadlineAt = 15_000
          if (reads < crossIdx) return 13_500.2; // fractional remaining = 1_499.8 (Math.ceil would stretch by +0.2)
          return 15_000.0; // exact deadlineAt
        },
      };
      const tel = makeTelemetry();
      const rt = AgentRuntimeFactory.create("scripted", {
        script_path: scriptPath,
        goalView: makeGoalView(),
        turnIndex: makeTurnIndex(),
        breakers: new BreakerRegistry(clock),
        clock,
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        telemetry: tel.telemetry,
      });
      await rt.start();

      let onEventCalls = 0;
      const res = await rt.runtime.runTurn(
        makeTurnReq(30 + crossIdx, {
          onEvent: async () => {
            onEventCalls += 1;
          },
        }),
      );
      await rt.dispose();

      expect(res.kind, `crossIdx=${crossIdx}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason, `crossIdx=${crossIdx}`).toBe("turn_timeout");
      }
      expect(onEventCalls, `crossIdx=${crossIdx}`).toBe(0);
      const attemptSpans = tel.spans.filter((s) => s.name === "reasoning.attempt");
      expect(attemptSpans.length, `crossIdx=${crossIdx}`).toBe(0);
      expect(res.usage, `crossIdx=${crossIdx}`).toEqual({ input_tokens: 0, output_tokens: 0 });
    }
  });
});
