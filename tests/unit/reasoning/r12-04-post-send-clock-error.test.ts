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
const SCRIPTED_BREAKER_KEY = { providerId: "scripted", hostKey: "scripted" } as const;
const tempDirs: string[] = [];

function writeScriptFile(doc: ScriptDocument, name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "c5-r12-04-"));
  tempDirs.push(dir);
  const filePath = join(dir, `${name}.json`);
  writeFileSync(filePath, JSON.stringify(doc, null, 2), "utf8");
  return filePath;
}

function turnId(n: number): string {
  return `turn_01ARZ3NDEKTSV4RRFFQ69GV${String(n).padStart(2, "0")}`;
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

function makeTelemetry(onSpanStart?: (name: string) => void): { telemetry: Telemetry; spans: RecordedSpan[] } {
  const spans: RecordedSpan[] = [];
  const telemetry: Telemetry = {
    startSpan(name, attrs) {
      onSpanStart?.(name);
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
    deadline_ms: 15_000,
    signal: new AbortController().signal,
    onEvent: async () => {},
    ...overrides,
  };
}

describe("R12-04: Pre-send vs post-send clock_error request count & conservative usage accounting (C5-SCR-04 / C5-TURN-05)", () => {
  it("rolls back to 0 requests and 0 usage when clock fails (NaN or throw) BEFORE crossing the scripted send gate", async () => {
    const scriptPath = writeScriptFile(
      {
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                {
                  attempts: [
                    { delay_ms: 25, error: "connection" },
                  ],
                },
              ],
            },
          ],
        },
      },
      "presend-conn-clock-err",
    );

    for (const [idx, mode] of (["nan", "throw"] as const).entries()) {
      let faultClock = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clock = {
        now(): number {
          if (faultClock) {
            if (mode === "nan") return Number.NaN;
            throw new Error("pre_send_clock_boom");
          }
          return 100_000;
        },
      };
      const tel = makeTelemetry((spanName) => {
        if (spanName === "reasoning.attempt") {
          timer = setTimeout(() => {
            faultClock = true;
          }, 8);
        }
      });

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
      const res = await rt.runtime.runTurn(makeTurnReq(1 + idx));
      if (timer) clearTimeout(timer);
      await rt.dispose();

      expect(res.kind, mode).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure, mode).toBe("llm_unavailable");
        expect(res.detail, mode).toBe("adapter_internal_error");
      }
      expect(res.usage, mode).toEqual({ input_tokens: 0, output_tokens: 0 });
      const turnSpan = tel.spans.find((s) => s.name === "reasoning.turn");
      expect(turnSpan?.attrs["request_attempts"], mode).toBe(0);
      expect(turnSpan?.attrs["logical_steps"], mode).toBe(0);
    }
  });

  it("preserves request_attempts=1 and conservative pre-charge usage on post-send clock_error (NaN or throw) and releases half-open probe slot cleanly", async () => {
    const delayedSendPath = writeScriptFile(
      {
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                {
                  attempts: [
                    {
                      delay_ms: 30,
                      tool_calls: [{ name: "classify", arguments: { size: "small", reason: "sent before clock fault" } }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
      "postsend-clock-err",
    );

    for (const [idx, mode] of (["nan", "throw"] as const).entries()) {
      let now = 100_000;
      let faultClock = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clock = {
        now(): number {
          if (faultClock) {
            if (mode === "nan") return Number.NaN;
            throw new Error("post_send_clock_boom");
          }
          return now;
        },
      };
      // Open breaker and advance past cooldown so the post-send clock_error also exercises half-open probe settlement
      const breakers = new BreakerRegistry(clock);
      for (let i = 0; i < 5; i += 1) {
        const slot = breakers.tryClaimSendSlot(SCRIPTED_BREAKER_KEY, now + i);
        expect(slot.ok).toBe(true);
        if (slot.ok) breakers.recordFailure(SCRIPTED_BREAKER_KEY, slot, "http_5xx", now + i);
      }
      expect(breakers.getState(SCRIPTED_BREAKER_KEY)).toBe("open");
      now += 30_005;

      let faultArmed = false;
      const tel = makeTelemetry((spanName) => {
        if (spanName === "reasoning.attempt" && !faultArmed) {
          faultArmed = true;
          // Flip clock fault AFTER authorizeWrite() has run synchronously inside scripted.ts,
          // while waitInterruptible(30) is in flight, so scripted.ts:521 observes the post-send clock_error.
          timer = setTimeout(() => {
            faultClock = true;
          }, 10);
        }
      });

      const rt = AgentRuntimeFactory.create("scripted", {
        script_path: delayedSendPath,
        goalView: makeGoalView(),
        turnIndex: makeTurnIndex(),
        breakers,
        clock,
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        telemetry: tel.telemetry,
      });
      await rt.start();

      const res = await rt.runtime.runTurn(makeTurnReq(10 + idx));
      if (timer) clearTimeout(timer);

      expect(res.kind, mode).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure, mode).toBe("llm_unavailable");
        expect(res.detail, mode).toBe("adapter_internal_error");
      }
      // Post-send clock failure MUST keep conservative pre-charge usage and request_attempts=1
      expect(res.usage.input_tokens, `${mode}: input_tokens`).toBeGreaterThan(0);
      expect(res.usage.output_tokens, `${mode}: output_tokens`).toBe(2048);
      const turnSpan = tel.spans.find((s) => s.name === "reasoning.turn");
      expect(turnSpan?.attrs["request_attempts"], `${mode}: request_attempts`).toBe(1);
      expect(turnSpan?.attrs["logical_steps"], `${mode}: logical_steps`).toBe(1);

      // Verify half-open probe slot was NOT wedged: recovering clock allows next turn to probe & succeed
      faultClock = false;
      const recoveryRes = await rt.runtime.runTurn(makeTurnReq(20 + idx));
      expect(recoveryRes.kind, `${mode}: recovery`).toBe("decision");
      expect(breakers.getState(SCRIPTED_BREAKER_KEY), `${mode}: breaker closed`).toBe("closed");

      await rt.dispose();
    }
  });
});
