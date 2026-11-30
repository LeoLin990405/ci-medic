// C5-TURN-04 (abort and deadline), C5-TURN-05 (usage accounting) — specs/turn-runtime.md.
// SUT entry: src/reasoning/index.ts (scripted kind) and src/reasoning/testing.ts (fault hooks).
// Tolerance (tester report): the rows' 10 s reply delays are only waited for where the THEN clause
// needs the late reply ([in-flight]: shortened to 1.5 s); the other delayed rows resolve long before.
import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import { aTurnRequest } from "../../helpers/c5/build.js";
import { attempts, calls, fail, readCalls, reply, script, text, usage } from "../../helpers/c5/script.js";
import { goalFixture } from "../../helpers/c5/fixtures.js";
import {
  BUDGET,
  createRuntime,
  defaultDeps,
  eventsOf,
  expectAborted,
  expectDecision,
  expectFailed,
  injectFault,
  maxTokensFor,
  reservedOf,
  runTurn,
  scriptedCount,
  sleep,
  turn,
  waitFor,
  type RuntimeHandle,
  type TurnRun,
} from "../../helpers/c5/harness.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type Run = Awaited<ReturnType<typeof turn>>;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const S = (name: string): string => `Scenario: ${name}`;
const small = calls({ name: "classify", arguments: { size: "small", reason: "a single failing unit test" } });

type AbortHow = { reason: unknown } & ({ pre: true } | { afterMs: number } | { when: () => Promise<void> } | { onEvent: (e: Json) => boolean });

/** Starts a turn, aborts it the way `how` says, and returns the run with the ms from abort to resolve. */
async function aborted(
  h: RuntimeHandle,
  request: Json,
  how: AbortHow,
  onEvent?: (e: Json, sink: AbortSignal) => void | Promise<void>,
): Promise<{ run: TurnRun; ms: number }> {
  const controller = new AbortController();
  let abortedAt = performance.now();
  if ("pre" in how) controller.abort(how.reason);
  const running = runTurn(h, request, {
    signal: controller.signal,
    onEvent: async (e, sink) => {
      await onEvent?.(e, sink);
      if ("onEvent" in how && !controller.signal.aborted && how.onEvent(e)) {
        abortedAt = performance.now();
        controller.abort(how.reason);
      }
    },
  });
  if ("afterMs" in how) {
    await sleep(how.afterMs);
    abortedAt = performance.now();
    controller.abort(how.reason);
  } else if ("when" in how) {
    await how.when();
    abortedAt = performance.now();
    controller.abort(how.reason);
  }
  const run = await running;
  return { run, ms: performance.now() - abortedAt };
}

/** After the turn resolved nothing more happens: no request, no `onEvent`. */
async function staysSettled(h: RuntimeHandle, run: TurnRun, settleMs = 300): Promise<void> {
  const streams = h.rec.streams.length;
  const events = run.events.length;
  await sleep(settleMs);
  expect(h.rec.streams.length, "no request after the turn resolved").toBe(streams);
  expect(run.events.length, "onEvent is not called after the turn resolved").toBe(events);
}

const firstRequestSent = (h: RuntimeHandle): Promise<void> => waitFor(() => h.rec.streams.length >= 1, 5000, "the first request");

// ---------- C5-TURN-04a ----------
const TURN04A = "C5-TURN-04a abort and deadline cases";

it(`${S(TURN04A)} [in-flight]`, async () => {
  const delay = 1500;
  const h = await createRuntime({ script: script({ classify: [{ steps: [reply(small, { delay_ms: delay })] }] }) });
  const { run, ms } = await aborted(h, aTurnRequest(), { reason: "turn_timeout", when: () => firstRequestSent(h) });
  expect(ms, "resolves within 1 s of the abort").toBeLessThan(1000);
  expectAborted(run.result, "turn_timeout");
  await sleep(delay + 500); // the late reply arrives
  expect(h.rec.streams, "no request after the abort").toHaveLength(1);
  expect(run.events, "the late reply produces no event").toHaveLength(0);
});

it(`${S(TURN04A)} [back-off]`, async () => {
  const deps = defaultDeps();
  let releaseBackoff!: () => void;
  const backoff = new Promise<void>((resolve) => { releaseBackoff = resolve; });
  const durations: number[] = [];
  deps.clock.sleep = async (ms) => {
    durations.push(ms);
    await backoff;
  };
  const h = await createRuntime({ script: script({ classify: [{ steps: [attempts(fail("http_500"), reply(small))] }] }), deps });
  try {
    const { run, ms } = await aborted(h, aTurnRequest(), {
      reason: "kill",
      when: () => waitFor(() => durations.length === 1, 3000, "entry to the retry backoff"),
    });
    expect(ms, "resolves within 1 s of the abort").toBeLessThan(1000);
    expectAborted(run.result, "kill");
    expect(h.rec.streams, "faux 1").toHaveLength(1);
    releaseBackoff();
    await staysSettled(h, run);
  } finally {
    releaseBackoff();
  }
});

it(`${S(TURN04A)} [pre-aborted]`, async () => {
  const h = await createRuntime({ script: script({ classify: [{ steps: [small] }] }) });
  const { run, ms } = await aborted(h, aTurnRequest(), { reason: "kill", pre: true });
  expect(ms, "resolves within 1 s").toBeLessThan(1000);
  expectAborted(run.result, "kill");
  expect(h.rec.streams, "faux 0").toHaveLength(0);
});

it(`${S(TURN04A)} [runaway]`, async () => {
  const h = await createRuntime({ script: script({ classify: [{ steps: [reply(small, { delay_ms: 10_000 })] }] }) });
  const { run, ms } = await aborted(h, aTurnRequest(), { reason: "runaway", when: () => firstRequestSent(h) });
  expect(ms, "resolves within 1 s of the abort").toBeLessThan(1000);
  expectAborted(run.result, "runaway");
  expect(h.rec.streams, "faux 1").toHaveLength(1);
  await staysSettled(h, run);
});

it(`${S(TURN04A)} [on-event]`, async () => {
  const h = await createRuntime({ script: script({ classify: [{ steps: [calls(readCalls.get_goal()), small] }] }), deps: defaultDeps(goalFixture("A")) });
  const hanging: AbortSignal[] = [];
  const { run, ms } = await aborted(
    h,
    aTurnRequest(),
    { reason: "kill", afterMs: 500 },
    async (e, sink) => {
      if (e.kind === "tool_returned") {
        hanging.push(sink);
        await new Promise<void>(() => undefined); // never resolves
      }
    },
  );
  expect(ms, "resolves within 1 s of the abort").toBeLessThan(1000);
  expectAborted(run.result, "kill");
  expect(hanging, "the hanging tool_returned sink was delivered").toHaveLength(1);
  expect(hanging[0]?.aborted, "its sink_signal is aborted").toBe(true);
  await staysSettled(h, run);
});

it(`${S(TURN04A)} [captured]`, async () => {
  const h = await createRuntime({ script: script({ classify: [{ steps: [small] }] }) });
  await injectFault(h.runtime, "abort_after_capture");
  const { run, ms } = await aborted(h, aTurnRequest(), { reason: "kill", onEvent: (e) => e.kind === "tool_called" && e.tool === "classify" });
  expect(ms, "resolves within 1 s of the abort").toBeLessThan(1000);
  expectAborted(run.result, "kill");
  expect(run.h.rec.streams, "faux 1").toHaveLength(1);
  await staysSettled(h, run);
});

it(`${S(TURN04A)} [goal-view]`, async () => {
  const deps = defaultDeps(goalFixture("A"));
  deps.goalView.setFault({ methods: /^getGoal$/, hangMs: 3000 });
  const h = await createRuntime({ script: script({ classify: [{ steps: [calls(readCalls.get_goal()), small] }] }), deps });
  let calledAt = 0;
  const { run, ms } = await aborted(h, aTurnRequest(), {
    reason: "lease_lost",
    when: async () => {
      await waitFor(() => h.deps.goalView.readToolCallCount() === 1, 5000, "the get_goal call");
      calledAt = Date.now();
      await sleep(500);
    },
  });
  expect(ms, "resolves within 1 s of the abort").toBeLessThan(1000);
  expectAborted(run.result, "lease_lost");
  await sleep(Math.max(0, calledAt + 3500 - Date.now())); // the late GoalView result arrives
  expect(eventsOf(run, "tool_returned"), "the late result produces no tool_returned").toHaveLength(0);
  expect(h.rec.streams, "no request after the abort").toHaveLength(1);
});

it(`${S(TURN04A)} [unknown-reason]`, async () => {
  const h = await createRuntime({ script: script({ classify: [{ steps: [reply(small, { delay_ms: 10_000 })] }] }) });
  const { run, ms } = await aborted(h, aTurnRequest(), { reason: new Error("x"), when: () => firstRequestSent(h) });
  expect(ms, "resolves within 1 s of the abort").toBeLessThan(1000);
  expectAborted(run.result, "shutdown");
  expect(h.rec.streams, "faux 1").toHaveLength(1);
  await staysSettled(h, run);
});

it(`${S(TURN04A)} [deadline-tiny]`, async () => {
  const run = await turn(script({ classify: [{ steps: [small] }] }), { request: aTurnRequest({ deadline_ms: 300 }) });
  expect(run.durationMs, "immediately").toBeLessThan(1000);
  expectAborted(run.result, "turn_timeout");
  expect(run.h.rec.streams, "the first attempt is not sent").toHaveLength(0);
  await staysSettled(run.h, run);
});

it(`${S(TURN04A)} [deadline-in-flight]`, async () => {
  const run = await turn(script({ classify: [{ steps: [reply(small, { delay_ms: 10_000 })] }] }), { request: aTurnRequest({ deadline_ms: 2000 }) });
  expect(run.durationMs, "about 2 s (and within 1 s after the deadline)").toBeGreaterThanOrEqual(1500);
  expect(run.durationMs).toBeLessThan(3000);
  expectAborted(run.result, "turn_timeout");
  expect(run.h.rec.streams, "faux 1").toHaveLength(1);
  await staysSettled(run.h, run);
});

it(`${S(TURN04A)} [deadline-retry]`, async () => {
  const run = await turn(script({ classify: [{ steps: [attempts(fail("http_503", { delay_ms: 2000 }), reply(small))] }] }), {
    request: aTurnRequest({ deadline_ms: 3000 }),
  });
  expect(run.durationMs, "ends right after the failed attempt, before the 3 s deadline").toBeGreaterThanOrEqual(1500);
  expect(run.durationMs).toBeLessThan(3000);
  expectAborted(run.result, "turn_timeout");
  expect(run.h.rec.streams, "the retry is not sent: faux 1").toHaveLength(1);
  await staysSettled(run.h, run);
});

// ---------- C5-TURN-04b ----------
const TURN04B = "C5-TURN-04b event sink failure ends the turn";

it(`${S(TURN04B)} [rejected]`, async () => {
  const h = await createRuntime({ script: script({ classify: [{ steps: [calls(readCalls.get_goal()), small] }] }), deps: defaultDeps(goalFixture("A")) });
  const run = await runTurn(h, aTurnRequest(), {
    onEvent: async (e) => {
      if (e.kind === "tool_called") throw new Error("event sink is down");
    },
  });
  expectAborted(run.result, "event_sink_failed");
  expect(run.sinks, "the first tool_called is the only onEvent call").toHaveLength(1);
  expect(h.rec.streams, "no request after the failure").toHaveLength(1);
  await staysSettled(h, run);
});

it(`${S(TURN04B)} [slow]`, async () => {
  const h = await createRuntime({ script: script({ classify: [{ steps: [calls(readCalls.get_goal()), small] }] }), deps: defaultDeps(goalFixture("A")) });
  const seen: AbortSignal[] = [];
  const run = await runTurn(h, aTurnRequest(), {
    onEvent: async (_e, sink) => {
      seen.push(sink);
      await sleep(3000);
    },
  });
  expect(run.durationMs, "about 2 s").toBeGreaterThanOrEqual(1500);
  expect(run.durationMs).toBeLessThan(3500);
  expectAborted(run.result, "event_sink_timeout");
  expect(seen.length).toBeGreaterThanOrEqual(1);
  expect(seen.at(-1)?.aborted, "that call's sink_signal is aborted").toBe(true);
  await staysSettled(h, run);
});

// ---------- C5-TURN-05a ----------
const TURN05A = "C5-TURN-05a usage per attempt type";
const usageOf = (run: Run): Json => run.result.usage;
const reservedFirst = (run: Run): number => reservedOf(scriptedCount(run.h.rec.counts[0]));

it(`${S(TURN05A)} [three-steps]`, async () => {
  const run = await turn(
    script({
      classify: [
        { steps: [reply(calls(readCalls.get_goal()), { usage: usage(100, 20) }), reply(calls(readCalls.list_tasks()), { usage: usage(50, 5) }), reply(small, { usage: usage(30, 3) })] },
      ],
    }),
    { deps: defaultDeps(goalFixture("A")) },
  );
  expectDecision(run.result, "classify");
  expect(usageOf(run)).toEqual({ input_tokens: 180, output_tokens: 28 });
});

it(`${S(TURN05A)} [failed-turn]`, async () => {
  const run = await turn(script({ classify: [{ steps: Array.from({ length: 8 }, () => reply(text("still thinking"), { usage: usage(10, 1) })) }] }));
  expectFailed(run.result, "agent_step_limit");
  expect(usageOf(run)).toEqual({ input_tokens: 80, output_tokens: 8 });
});

it(`${S(TURN05A)} [retried-with-usage]`, async () => {
  const run = await turn(script({ classify: [{ steps: [attempts(fail("http_503", { usage: usage(40, 0) }), fail("http_503", { usage: usage(40, 0) }), { ...small, usage: usage(50, 5) })] }] }));
  expectDecision(run.result, "classify");
  expect(usageOf(run)).toEqual({ input_tokens: 130, output_tokens: 5 });
});

it(`${S(TURN05A)} [failed-no-usage]`, async () => {
  const run = await turn(script({ classify: [{ steps: [attempts(fail("http_503"), { ...small, usage: usage(50, 5) })] }] }));
  expectDecision(run.result, "classify");
  expect(run.h.rec.counts.length, "one count for the step").toBe(1);
  expect(usageOf(run)).toEqual({ input_tokens: reservedFirst(run) + 50, output_tokens: 5 });
});

it(`${S(TURN05A)} [unknown-outcome]`, async () => {
  const run = await turn(script({ classify: [{ steps: [attempts(fail("timeout"))] }] }));
  expectFailed(run.result, "llm_unavailable", "retries_exhausted");
  expect(run.h.rec.streams, "an unknown outcome is not retried").toHaveLength(1);
  const reserved = reservedFirst(run);
  const maxTokens = maxTokensFor(60_000 - BUDGET.guard, 0, reserved);
  const sent = run.h.rec.streams[0]?.max_tokens;
  if (typeof sent === "number") expect(sent, "maxTokens of the attempt").toBe(maxTokens);
  expect(usageOf(run)).toEqual({ input_tokens: reserved, output_tokens: maxTokens });
});
