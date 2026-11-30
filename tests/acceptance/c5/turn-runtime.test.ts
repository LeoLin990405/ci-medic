// C5-RT-01, C5-RT-02, C5-TURN-01, C5-TURN-02 (docs/changes/c5-reasoning/specs/turn-runtime.md).
// SUT entry: src/reasoning/index.ts (scripted kind) and src/reasoning/testing.ts (fault hooks).
import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import { aTurnRequest, c5id, decisionArgs, GOAL_A } from "../../helpers/c5/build.js";
import { call, calls, decideEntry, entry, readCalls, reply, script, text } from "../../helpers/c5/script.js";
import { goalFixture } from "../../helpers/c5/fixtures.js";
import {
  build,
  buildArgs,
  contextBuilder,
  createRuntime,
  defaultDeps,
  eventsOf,
  expectAborted,
  expectDecision,
  expectFailed,
  firstUserText,
  lastMessageText,
  runTurn,
  textOf,
  toolNames,
  turn,
  waitFor,
} from "../../helpers/c5/harness.js";
import { hasStack } from "../../helpers/host.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type Run = Awaited<ReturnType<typeof turn>>;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const S = (name: string): string => `Scenario: ${name}`;
const classify = (size: string = "small", reason = "a single failing unit test"): Json => ({ name: "classify", arguments: { size, reason } });
const stopWith = (reason_code = "bad_input"): Json => ({ name: "stop", arguments: { reason_code, summary: "the log shows no recognisable failure" } });
const READ_TOOLS = ["get_goal", "get_task_result", "list_tasks", "read_evidence"];
const CLASSIFY_PHASE = { request: aTurnRequest({ allowed_tools: ["classify", "stop"] }) };

/** Every `tool_returned` of the turn: `count` of them, all `ok: false`, each preview starting with `code`. */
const expectAllRefused = (run: Run, code: string, count: number): void => {
  const returned = eventsOf(run, "tool_returned");
  expect(returned).toHaveLength(count);
  for (const e of returned) {
    expect(e.ok).toBe(false);
    expect(String(e.preview)).toMatch(new RegExp(`^${code}`));
  }
};

// ---------- C5-RT-01 ----------
it(S("C5-RT-01a tool exception becomes a tool error"), async () => {
  const deps = defaultDeps(goalFixture("A"));
  deps.goalView.setFault({ methods: /^getGoal$/, error: new Error("connect ECONNREFUSED 10.0.0.5:5432 (detail ZQ9X-DBDOWN-7K)") });
  const run = await turn(script({ classify: entry([calls(readCalls.get_goal()), calls(classify())]) }), { deps });
  expectDecision(run.result, "classify", { size: "small" });
  const [returned] = eventsOf(run, "tool_returned", 1);
  expect(returned, "tool_returned(step 1)").toMatchObject({ step: 1, tool: "get_goal", ok: false });
  const preview = String(returned?.preview);
  expect(preview).toMatch(/^store_unavailable/);
  expect(preview).not.toContain("ECONNREFUSED");
  expect(preview).not.toContain("ZQ9X-DBDOWN-7K");
  expect(hasStack(preview), "no stack in the preview").toBe(false);
  // the tool result replayed to the provider is the same C5 text, not the raw error
  expect(JSON.stringify(run.h.rec.streams.at(-1))).not.toContain("ECONNREFUSED");
});

it(S("C5-RT-01b adapter internal error fails closed"), async () => {
  const run = await turn(script({ classify: [decideEntry("classify", decisionArgs.classify())] }), { fault: "finish_turn_throws" });
  expectFailed(run.result, "llm_unavailable", "adapter_internal_error");
});

// ---------- C5-RT-02 ----------
it(S("C5-RT-02a provider receives exactly the built context"), async () => {
  const deps = defaultDeps(goalFixture("A"));
  const builder = await contextBuilder({ goalView: deps.goalView });
  const X = await build(builder, buildArgs({ goal_id: GOAL_A, phase: "classify", allowed_tools: ["classify", "stop"] }));
  expect(X.prompt_version).toBe("p1");
  const run = await turn(script({ classify: [decideEntry("classify", decisionArgs.classify())] }), { request: aTurnRequest({ context: X }), deps });
  expect(run.h.rec.streams.length).toBeGreaterThanOrEqual(1);
  const first = run.h.rec.streams[0];
  expect(textOf(first?.system), "faux receives X.system byte for byte").toBe(X.system);
  expect(firstUserText(first), "faux receives X.user byte for byte").toBe(X.user);
  expect(run.result, "prompt_version equals req.context.prompt_version").toMatchObject({ kind: "decision", prompt_version: "p1" });
});

it(S("C5-RT-02b duplicate turn id does not disturb the first turn"), async () => {
  const h = await createRuntime({ script: script({ classify: [entry([reply(calls(classify()), { delay_ms: 2000 })])] }) });
  const T = c5id("turn", 7);
  const first = runTurn(h, aTurnRequest({ turn_id: T }));
  await waitFor(() => h.rec.streams.length === 1, 5000, "the first turn's request");
  const t0 = performance.now();
  const second = await runTurn(h, aTurnRequest({ turn_id: T }));
  expect(performance.now() - t0, "the second call resolves immediately").toBeLessThan(1000);
  expectAborted(second.result, "shutdown");
  const errors = h.deps.logger.records.filter((r) => r.msg === "duplicate_turn_id");
  expect(errors.map((r) => r.level), "one error log `duplicate_turn_id`").toEqual(["error"]);
  const done = await first;
  expectDecision(done.result, "classify", { size: "small" });
  expect(h.rec.streams, "faux received no request for the second call").toHaveLength(1);
});

// ---------- C5-TURN-01 ----------
it(S("C5-TURN-01a decision on step three ends the turn"), async () => {
  const fx = goalFixture("A");
  const run = await turn(
    script({ classify: entry([calls(readCalls.get_goal()), calls(readCalls.read_evidence(`artifact:${fx.sha.ci}#L10-L20`, 100)), calls(classify())]) }),
    { deps: defaultDeps(fx) },
  );
  expectDecision(run.result, "classify", { size: "small" });
  expect(run.h.rec.streams, "faux received 3 requests").toHaveLength(3);
  expect(run.events.map((e) => `${e.step}:${e.kind}:${e.tool}`)).toEqual([
    "1:tool_called:get_goal",
    "1:tool_returned:get_goal",
    "2:tool_called:read_evidence",
    "2:tool_returned:read_evidence",
    "3:tool_called:classify",
    "3:tool_returned:classify",
  ]);
});

it(S("C5-TURN-01b step limit reached and the hidden read tool is not run"), async () => {
  const run = await turn(script({ classify: entry(Array.from({ length: 8 }, () => calls(readCalls.get_goal()))) }));
  expectFailed(run.result, "agent_step_limit", "step_limit");
  expect(run.h.rec.streams, "exactly 8 requests").toHaveLength(8);
  expect(run.h.deps.goalView.readToolCallCount(), "the 8th read tool is not executed").toBe(7);
  const [eighth] = eventsOf(run, "tool_returned", 8);
  expect(eighth?.ok).toBe(false);
  expect(String(eighth?.preview)).toMatch(/^tool_not_allowed/);
});

it(S("C5-TURN-01c last step advertises only decision tools"), async () => {
  const fx = goalFixture("A");
  const reads = [readCalls.get_goal(), readCalls.list_tasks(), readCalls.get_task_result(fx.task), readCalls.read_evidence(`artifact:${fx.sha.ci}`)];
  const run = await turn(
    script({
      dispatch: entry([
        ...Array.from({ length: 7 }, (_, i) => calls(reads[i % 4] as Json)),
        calls({ name: "dispatch", arguments: decisionArgs.dispatch() }),
      ]),
    }),
    { deps: defaultDeps(fx), request: aTurnRequest({ phase: "dispatch", allowed_tools: ["dispatch", "stop"] }) },
  );
  expect(run.h.rec.streams).toHaveLength(8);
  const names = run.h.rec.streams.map((p) => toolNames(p));
  expect(names[7], "the 8th request advertises exactly the decision tools").toEqual(["dispatch", "stop"]);
  for (let i = 0; i < 7; i += 1) expect(names[i], `request ${i + 1}`).toEqual([...READ_TOOLS, "dispatch", "stop"].sort());
});

// ---------- C5-TURN-02a ----------
const TURN02A = "C5-TURN-02a reply verdicts";

function expectMultiple(run: Run, returnedCount: number): void {
  expectFailed(run.result, "invalid_decision", "multiple_decisions");
  expect(run.result.invalid_args_preview, "null for multiple_decisions").toBeNull();
  const returned = eventsOf(run, "tool_returned", 1);
  expect(returned).toHaveLength(returnedCount);
  for (const e of returned) {
    expect(e.ok).toBe(false);
    expect(String(e.preview)).toMatch(/^multiple_decisions/);
  }
  expect(run.h.deps.goalView.readToolCallCount()).toBe(0);
  expect(run.h.rec.streams, "faux").toHaveLength(1);
}

it(`${S(TURN02A)} [two-decisions]`, async () => {
  expectMultiple(await turn(script({ classify: entry([calls(classify(), stopWith())]) }), CLASSIFY_PHASE), 2);
});

it(`${S(TURN02A)} [read-plus-two]`, async () => {
  expectMultiple(await turn(script({ classify: entry([calls(readCalls.get_goal(), classify(), stopWith())]) }), CLASSIFY_PHASE), 3);
});

it(`${S(TURN02A)} [valid-plus-invalid]`, async () => {
  expectMultiple(await turn(script({ classify: entry([calls(classify(), { name: "stop", arguments: { reason_code: "bad_input" } })]) }), CLASSIFY_PHASE), 2);
});

it(`${S(TURN02A)} [read-plus-one]`, async () => {
  const run = await turn(script({ classify: entry([calls(readCalls.get_goal(), classify("large"))]) }), CLASSIFY_PHASE);
  expectDecision(run.result, "classify", { size: "large" });
  const returned = eventsOf(run, "tool_returned", 1);
  expect(returned.map((e) => e.tool)).toEqual(["get_goal", "classify"]);
  expect(returned[0]?.ok).toBe(true);
  expect(String(returned[1]?.preview)).toMatch(/^decision recorded/);
  expect(run.h.deps.goalView.readToolCallCount()).toBe(1);
  expect(run.h.rec.streams, "faux").toHaveLength(1);
});

it(`${S(TURN02A)} [text-then-decision]`, async () => {
  const run = await turn(script({ classify: entry([text("I will look at the goal before deciding."), calls(classify())]) }), CLASSIFY_PHASE);
  expectDecision(run.result, "classify");
  expect(lastMessageText(run.h.rec.streams[1]), "the 2nd request ends with the host reminder").toContain("exactly one decision tool");
  expect(eventsOf(run, "tool_returned", 1)).toHaveLength(0);
  expect(eventsOf(run, "tool_returned", 2)).toMatchObject([{ tool: "classify", ok: true }]);
  expect(run.h.deps.goalView.readToolCallCount()).toBe(0);
  expect(run.h.rec.streams, "faux").toHaveLength(2);
});

it(`${S(TURN02A)} [not-allowed]`, async () => {
  const run = await turn(script({ classify: entry([calls({ name: "dispatch", arguments: decisionArgs.dispatch() }), calls(classify())]) }), CLASSIFY_PHASE);
  expectDecision(run.result, "classify");
  const returned = eventsOf(run, "tool_returned", 1);
  expect(returned).toHaveLength(1);
  expect(returned[0]?.ok).toBe(false);
  expect(String(returned[0]?.preview)).toMatch(/^tool_not_allowed/);
  expect(run.h.deps.goalView.readToolCallCount()).toBe(0);
  expect(run.h.rec.streams, "faux").toHaveLength(2);
});

it(`${S(TURN02A)} [corrected]`, async () => {
  const run = await turn(
    script({ classify: entry([calls(classify("medium")), calls(classify("small", "the second try is valid"))]) }),
    CLASSIFY_PHASE,
  );
  expectDecision(run.result, "classify", { size: "small", reason: "the second try is valid" });
  const returned = eventsOf(run, "tool_returned", 1);
  expect(returned).toHaveLength(1);
  expect(returned[0]?.ok).toBe(false);
  expect(String(returned[0]?.preview)).toMatch(/^invalid_arguments: \/args\/size/);
  expect(run.h.deps.goalView.readToolCallCount()).toBe(0);
  expect(run.h.rec.streams, "faux").toHaveLength(2);
});

it(`${S(TURN02A)} [pi-rejects-after-prescan]`, async () => {
  const run = await turn(script({ classify: entry([calls(classify()), calls(classify("large"))]) }), { ...CLASSIFY_PHASE, fault: "pi_reject_after_prescan" });
  expectDecision(run.result, "classify", { size: "large" });
  const returned = eventsOf(run, "tool_returned", 1);
  expect(returned).toHaveLength(1);
  expect(returned[0]?.ok).toBe(false);
  expect(String(returned[0]?.preview)).toMatch(/^pi_rejected/);
  expect(run.h.deps.goalView.readToolCallCount()).toBe(0);
  expect(run.h.rec.streams, "faux").toHaveLength(2);
});

// ---------- C5-TURN-02b ----------
const TURN02B = "C5-TURN-02b failure kind when steps run out";

it(`${S(TURN02B)} [invalid-args]`, async () => {
  const run = await turn(script({ classify: entry(Array.from({ length: 8 }, () => calls(call("classify", { size: 42, reason: "a single failing unit test" })))) }));
  expectFailed(run.result, "invalid_decision", "invalid_arguments");
  const preview = String(run.result.invalid_args_preview);
  expect(preview).toContain('"size":"<type:number>"');
  expect(preview, "the model's value is not kept").not.toContain('"42"');
  expect(Buffer.byteLength(preview, "utf8"), "≤ 2 KiB").toBeLessThanOrEqual(2048);
  expectAllRefused(run, "invalid_arguments", 8);
});

it(`${S(TURN02B)} [text-only]`, async () => {
  const run = await turn(script({ classify: entry(Array.from({ length: 8 }, () => text("still thinking"))) }));
  expectFailed(run.result, "agent_step_limit", "step_limit");
  expect(run.result.invalid_args_preview).toBeNull();
  expect(eventsOf(run, "tool_returned")).toHaveLength(0);
});

it(`${S(TURN02B)} [pi-rejected]`, async () => {
  const run = await turn(script({ classify: entry(Array.from({ length: 8 }, () => calls(classify()))) }), { fault: "pi_early_reject" });
  expectFailed(run.result, "invalid_decision", "invalid_arguments");
  expectAllRefused(run, "pi_rejected", 8);
});

it(`${S(TURN02B)} [raw-unavailable]`, async () => {
  const run = await turn(script({ classify: entry([calls(classify())]) }), { fault: "raw_args_unavailable" });
  expectFailed(run.result, "invalid_decision", "raw_args_unavailable");
  expect(run.h.rec.streams, "faux 1").toHaveLength(1);
  expectAllRefused(run, "raw_args_unavailable", 1);
});
