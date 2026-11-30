import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type Logger,
  type Telemetry,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { stampPointerOwnership } from "./helpers/ownership-fakes.js";
import {
  formatCiLogBlock,
  formatObjectiveBlock,
  formatPlanBlock,
  formatPolicyFeedbackBlock,
} from "../../../src/reasoning/domain/context-format.js";
import {
  formatToolCalledPreview,
  projectArgsForReplay,
  redactSafe,
  validateDecisionCall,
} from "../../../src/reasoning/domain/sanitization.js";
import { executeReadOnlyTool } from "../../../src/reasoning/application/tools.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ART_SHA = "a".repeat(64);

function turnId(n: number): string {
  return `turn_01ARZ3NDEKTSV4RRFFQ69GE${String(n).padStart(2, "0")}`;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function hasAnyEightByteFragment(haystack: string, secret: string): string | null {
  for (let i = 0; i + 8 <= secret.length; i += 1) {
    const frag = secret.slice(i, i + 8);
    if (haystack.includes(frag)) return frag;
  }
  return null;
}

function makeCapturingLogger(): { logger: Logger; entries: unknown[] } {
  const entries: unknown[] = [];
  const logger: Logger = {
    debug(obj, msg) {
      entries.push({ level: "debug", obj, msg });
    },
    info(obj, msg) {
      entries.push({ level: "info", obj, msg });
    },
    warn(obj, msg) {
      entries.push({ level: "warn", obj, msg });
    },
    error(obj, msg) {
      entries.push({ level: "error", obj, msg });
    },
    child() {
      return logger;
    },
    flush: async () => {},
  };
  return { logger, entries };
}

function makeTelemetry(): Telemetry {
  return {
    startSpan() {
      return {
        setAttr() {},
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
}

function makeGoalView(pointerLines: string[] = ["ok line"]): GoalView {
  return {
    async getGoal(goal_id) {
      return {
        goal_id,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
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
    async readPointer(_goalId, pointer) {
      return stampPointerOwnership({ source: "ci_log", lines: pointerLines }, pointer, "default", GOAL_A);
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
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
    deadline_ms: 10_000,
    ...overrides,
  };
}

function openAiToolCallSse(callId: string, name: string, args: Record<string, unknown>): string {
  const argsJson = JSON.stringify(args);
  const events = [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "function_call", id: "fc_1", call_id: callId, name, arguments: "" },
    },
    {
      type: "response.function_call_arguments.delta",
      output_index: 0,
      item_id: "fc_1",
      delta: argsJson,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "function_call", id: "fc_1", call_id: callId, name, arguments: argsJson },
    },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        usage: { input_tokens: 20, output_tokens: 12, total_tokens: 32 },
        output: [{ type: "function_call", id: "fc_1", call_id: callId, name, arguments: argsJson }],
      },
    },
  ];
  return events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join("");
}

describe("R9-01 (A1 #1 / A2 #1): overlapping sensitive interval merging on original text", () => {
  it("merges overlapping synthetic credentials across stop decision, tool_called.preview, and multi-step replay arguments", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("CIMEDIC_TEST_LLM_BASE_URL", "http://127.0.0.1:49911");

    // Overlapping synthetic credentials: secretA overlaps the prefix of secretB (leaving a 15B suffix),
    // and secretC overlaps secretD (leaving an 11B suffix) when redaction matches left-to-right.
    const secretA = "TOKALPHA9999OVERLAP8888";
    const secretB = "OVERLAP8888TAILSECRET12345";
    const secretC = "KEYFIRST7777MIDPOINT6666";
    const secretD = "MIDPOINT6666TENBYTETAIL";
    const apiKey = "sk-r9-overlap-test-key-0000111122223333";

    const joinedAB = "TOKALPHA9999OVERLAP8888TAILSECRET12345";
    const joinedCD = "KEYFIRST7777MIDPOINT6666TENBYTETAIL";

    // Mid-turn rotation: step 1 sees A/C/B/D and step 2 rotates to include B/D plus rotated pair.
    const activeSecrets = [apiKey, secretA, secretB, secretC, secretD];
    const rotatedTail = "TAILSECRET12345ROTATED9999";
    let completionStep = 0;
    const outboundCompletionBodies: string[] = [];

    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/input_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 25 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      completionStep += 1;
      const reqBody = typeof init?.body === "string" ? init.body : "";
      outboundCompletionBodies.push(reqBody);

      if (completionStep === 1) {
        // Step 1: invalid classify args (missing required `size`) so runtime emits
        // tool_called.preview AND replays projected arguments back to step 2.
        const sse = openAiToolCallSse("call_1", "classify", {
          reason: `step1 overlap ${joinedAB} and ${joinedCD}`,
        });
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }

      // Rotate secrets mid-turn before step 2 completes.
      if (!activeSecrets.includes(rotatedTail)) {
        activeSecrets.push(rotatedTail);
      }
      const sse = openAiToolCallSse("call_2", "stop", {
        reason_code: "bad_input",
        summary: `step2 overlap ${joinedAB}ROTATED9999 and ${joinedCD}`,
      });
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    });

    const secrets = {
      get: (key: string) => (key === "OPENAI_API_KEY" ? apiKey : undefined),
      allValues: () => [...activeSecrets],
    };

    const { logger, entries } = makeCapturingLogger();
    const providerHandle = LLMProviderFactory.create("openai", {
      model: "gpt-4.1-mini",
      secrets,
      logger,
      fetch: fakeFetch as unknown as typeof fetch,
    });
    await providerHandle.start();

    const runtimeHandle = AgentRuntimeFactory.create("pi", {
      provider: providerHandle.provider,
      goalView: makeGoalView(),
      secrets,
      logger,
      telemetry: makeTelemetry(),
      breakers: new BreakerRegistry(),
    });
    await runtimeHandle.start();

    const events: TurnEvent[] = [];
    const res = await runtimeHandle.runtime.runTurn(
      makeTurnReq(1),
      (ev) => {
        events.push(ev);
      },
      new AbortController().signal,
    );

    await runtimeHandle.dispose();
    await providerHandle.dispose();

    expect(res.kind).toBe("decision");
    if (res.kind !== "decision") throw new Error("expected decision");
    expect(res.decision.tool).toBe("stop");

    const decisionText = JSON.stringify(res.decision);
    const eventsText = JSON.stringify(events);
    const replayText = outboundCompletionBodies[1] ?? "";
    const logsText = JSON.stringify(entries);

    expect(replayText.length).toBeGreaterThan(0);

    for (const secret of [secretA, secretB, secretC, secretD, rotatedTail, apiKey]) {
      expect(hasAnyEightByteFragment(decisionText, secret), `decision leaked ${secret}`).toBeNull();
      expect(hasAnyEightByteFragment(eventsText, secret), `events leaked ${secret}`).toBeNull();
      expect(hasAnyEightByteFragment(replayText, secret), `replay leaked ${secret}`).toBeNull();
      expect(hasAnyEightByteFragment(logsText, secret), `logs leaked ${secret}`).toBeNull();
    }
  });

  it("merges overlapping known secrets and built-in/known overlaps in classify decision, previews, replay projection, and rejects overlapping secrets in structural fields", () => {
    const secretA = "TOKALPHA9999OVERLAP8888";
    const secretB = "OVERLAP8888TAILSECRET12345";
    const overlap = "TOKALPHA9999OVERLAP8888TAILSECRET12345";

    // 1. Direct redactSafe
    const direct = redactSafe(`leak=${overlap}`, [secretA, secretB]).text;
    expect(hasAnyEightByteFragment(direct, secretA)).toBeNull();
    expect(hasAnyEightByteFragment(direct, secretB)).toBeNull();

    // 2. Valid classify decision
    const classifyRes = validateDecisionCall(
      "classify",
      {
        size: "small",
        reason: `found ${overlap} in logs`,
      },
      [secretA, secretB],
    );
    expect(classifyRes.ok).toBe(true);
    if (!classifyRes.ok) throw new Error(classifyRes.errorText);
    const classifyJson = JSON.stringify(classifyRes.decision);
    expect(hasAnyEightByteFragment(classifyJson, secretA)).toBeNull();
    expect(hasAnyEightByteFragment(classifyJson, secretB)).toBeNull();

    // 3. Preview and replay projection
    const preview = formatToolCalledPreview(
      "classify",
      { size: "small", reason: `preview ${overlap}` },
      [secretA, secretB],
    );
    expect(hasAnyEightByteFragment(preview, secretA)).toBeNull();
    expect(hasAnyEightByteFragment(preview, secretB)).toBeNull();

    const replay = JSON.stringify(
      projectArgsForReplay(
        "classify",
        { size: "small", reason: `replay ${overlap}` },
        [secretA, secretB],
      ),
    );
    expect(hasAnyEightByteFragment(replay, secretA)).toBeNull();
    expect(hasAnyEightByteFragment(replay, secretB)).toBeNull();

    // 4. Built-in OpenAI/Bearer pattern overlapping a known secret must not leak the built-in tail
    const knownPrefix = "HEADER_PREFIX_sk-proj-123456";
    const combinedBuiltIn = `${knownPrefix}7890abcdefghijklmnop`;
    const builtInRedacted = redactSafe(combinedBuiltIn, [knownPrefix]).text;
    expect(builtInRedacted).not.toContain("7890abcdefghijklmnop");
    expect(hasAnyEightByteFragment(builtInRedacted, knownPrefix)).toBeNull();

    // 5. Structural field (`scope_globs`) carrying an overlapping secret fragment must be rejected
    const structuralRes = validateDecisionCall(
      "submit_plan",
      {
        steps: [
          {
            id: "s1",
            objective: "fix unit test",
            depends_on: [],
            scope_globs: [`src/${overlap}/**`],
            acceptance: "tests pass",
          },
        ],
      },
      [secretA, secretB],
    );
    expect(structuralRes.ok).toBe(false);
    if (structuralRes.ok) throw new Error("expected structural rejection");
    expect(structuralRes.errorText).toContain("secret_in_structural_field");
  });

  it("merges overlapping secrets in context-format blocks and read_evidence before untrusted wrapping", async () => {
    const secretA = "TOKALPHA9999OVERLAP8888";
    const secretB = "OVERLAP8888TAILSECRET12345";
    const overlap = "TOKALPHA9999OVERLAP8888TAILSECRET12345";
    const known = [secretA, secretB];

    const goal = {
      goal_id: GOAL_A,
      tenant_id: "default",
      fixture: "fix-math",
      scenario: "s1",
      origin: "fixture" as const,
      state: "classify" as const,
      objective: `fix issue with ${overlap}`,
      allowed_scope: ["src/**"],
      evidence: [],
      budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
      spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    };

    const objBlock = formatObjectiveBlock(goal, known);
    const ciBlock = formatCiLogBlock(`artifact:${ART_SHA}`, [`line1`, `line2 ${overlap}`, `line3`], 4096, known);
    const policyBlock = formatPolicyFeedbackBlock(
      {
        event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        tenant_id: "default",
        goal_id: GOAL_A,
        goal_seq: 2,
        ts: "2026-11-28T00:00:00.000Z",
        type: "policy.rejected",
        v: 1,
        actor: "policy",
        payload: { rule: "scope", detail: `rejected ${overlap}` },
      },
      known,
    );
    const planBlock = formatPlanBlock(
      GOAL_A,
      [
        {
          id: "s1",
          objective: `obj ${overlap}`,
          depends_on: [],
          scope_globs: ["src/**"],
          acceptance: `acc ${overlap}`,
        },
      ],
      known,
    );

    const { logger } = makeCapturingLogger();
    const readRes = await executeReadOnlyTool(
      "read_evidence",
      { pointer: `artifact:${ART_SHA}#L2-L2` },
      {
        goal_id: GOAL_A,
        goalView: makeGoalView(["line1", `line2 ${overlap}`, "line3"]),
        known,
        logger,
      },
      new AbortController().signal,
    );
    expect(readRes.ok).toBe(true);

    for (const output of [objBlock, ciBlock, policyBlock ?? "", planBlock, readRes.content]) {
      expect(hasAnyEightByteFragment(output, secretA)).toBeNull();
      expect(hasAnyEightByteFragment(output, secretB)).toBeNull();
    }
    expect(readRes.content).toContain("line2 ");
  });
});
