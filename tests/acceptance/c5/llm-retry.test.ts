// C5-LLM-01 (attempt timeout, retry and caps) — specs/turn-runtime.md.
// SUT entry: src/reasoning/index.ts. Script rows use the `scripted` kind; rows the script cannot
// express (400, network-layer faults) drive the `anthropic` kind through the local recording
// service (CIMEDIC_TEST_LLM_BASE_URL, design.md D-9).
import { expect, it, vi } from "vitest";
import { aTurnRequest, c5id, GOAL_A } from "../../helpers/c5/build.js";
import { attempts, calls, fail, readCalls, reply, script } from "../../helpers/c5/script.js";
import { goalFixture } from "../../helpers/c5/fixtures.js";
import { createFakeClock, createFakeSecrets, createFakeTurnIndex } from "../../helpers/c5/fakes.js";
import {
  createRealProvider,
  createRuntime,
  defaultDeps,
  expectDecision,
  expectFailed,
  onCleanup,
  runTurn,
  turn,
  waitFor,
  type RuntimeHandle,
} from "../../helpers/c5/harness.js";
import { countReply, httpError, isCountPath, providerReply, startRecordingServer } from "../../helpers/c5/recording-server.js";
import { synth } from "../../helpers/synth.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const S = (name: string): string => `Scenario: ${name}`;
const LLM01A = "C5-LLM-01a retry outcomes";
const RETRIES = "retries_exhausted";
const small = calls({ name: "classify", arguments: { size: "small", reason: "a single failing unit test" } });
const allFail = (code: "http_503" | "http_429" | "http_500", n = 4): Json => attempts(...Array.from({ length: n }, () => fail(code)));

/** Numeric attribute values of every span (the specs name values, not attribute keys). */
function spanNumbers(h: RuntimeHandle): Set<number> {
  const out = new Set<number>();
  const walk = (v: unknown): void => {
    if (typeof v === "number") out.add(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v as Json).forEach(walk);
  };
  h.deps.telemetry.spans.forEach(walk);
  return out;
}
const failing = (): Json => attempts(fail("http_503"), fail("http_503"), fail("http_503"), reply(calls(readCalls.get_goal())));
const recordingDeps = (fixture = goalFixture("A")): ReturnType<typeof defaultDeps> => ({
  ...defaultDeps(fixture),
  secrets: createFakeSecrets({ ANTHROPIC_API_KEY: synth.anthropicKey("llm-retry") }, { snapshotSync: true }),
});

async function anthropicRuntime(responder: Parameters<typeof startRecordingServer>[0], o: { providerConfig?: Json; deps?: ReturnType<typeof defaultDeps> } = {}): Promise<RuntimeHandle> {
  const server = await startRecordingServer(responder);
  onCleanup(() => server.close());
  const provider = await createRealProvider("anthropic", server.url, o.providerConfig ?? {});
  return createRuntime({ kind: "pi", provider: provider.provider, deps: o.deps ?? recordingDeps() });
}
const classifyReply = (req: Json): Json => providerReply(req, { tool: { name: "classify", input: { size: "small", reason: "from the recording service" } }, usage: { input: 300, output: 10 } });

it(`${S(LLM01A)} [transient]`, async () => {
  const run = await turn(script({ classify: [{ steps: [attempts(fail("http_503"), fail("http_503"), reply(small))] }] }));
  expectDecision(run.result, "classify");
  expect(run.h.rec.streams, "faux").toHaveLength(3);
});

it(`${S(LLM01A)} [exhausted]`, async () => {
  const run = await turn(script({ classify: [{ steps: [allFail("http_429")] }] }));
  expectFailed(run.result, "llm_unavailable", RETRIES);
  expect(run.h.deps.telemetry.text(), "span records HTTP 429").toContain("429");
  expect(run.h.rec.streams, "faux").toHaveLength(4);
});

it(`${S(LLM01A)} [auth]`, async () => {
  const run = await turn(script({ classify: [{ steps: [attempts(fail("http_401"))] }] }));
  expectFailed(run.result, "llm_unavailable", "auth_failed");
  expect(run.h.rec.streams, "faux").toHaveLength(1);
});

it(`${S(LLM01A)} [other-4xx]`, async () => {
  const h = await anthropicRuntime((req) => (isCountPath(req.path) ? countReply(1000) : httpError(400)));
  const run = await runTurn(h, aTurnRequest());
  expectFailed(run.result, "llm_unavailable", RETRIES);
  expect(h.deps.telemetry.text(), "span records HTTP 400").toContain("400");
  expect(h.rec.streams, "faux: no retry").toHaveLength(1);
});

it(`${S(LLM01A)} [timeout-no-retry]`, async () => {
  // the attempt timeout is shortened through the test configuration (200 ms); the reply takes 1 s
  const run = await turn(script({ classify: [{ steps: [reply(small, { delay_ms: 1000 })] }] }), {
    providerConfig: { attempt_timeout_ms: 200 },
    config: { attempt_timeout_ms: 200 },
  });
  expectFailed(run.result, "llm_unavailable", RETRIES);
  expect(run.h.deps.telemetry.text(), "span records unknown_outcome").toContain("unknown_outcome");
  expect(run.h.rec.streams, "faux: an unknown outcome is not retried").toHaveLength(1);
});

it(`${S(LLM01A)} [pre-send-connection]`, async () => {
  const run = await turn(script({ classify: [{ steps: [attempts(fail("connection"), fail("connection"), reply(small))] }] }));
  expectDecision(run.result, "classify");
  // a `connection` Fail fails before the request reaches faux; at the provider port the three
  // connection attempts are the three `stream` calls, and only the third one is a faux request.
  expect(run.h.rec.streams, "connection attempts").toHaveLength(3);
});

it(`${S(LLM01A)} [last-step]`, async () => {
  const f = goalFixture("A");
  const reads = [readCalls.get_goal(), readCalls.list_tasks(), readCalls.get_task_result(f.task), readCalls.read_evidence(`artifact:${f.sha.ci}`)];
  const run = await turn(script({ classify: [{ steps: [...Array.from({ length: 7 }, (_, i) => calls(reads[i % 4] as Json)), attempts(fail("http_503"), fail("http_503"), fail("http_503"), reply(small))] }] }), {
    deps: defaultDeps(f),
  });
  expectDecision(run.result, "classify");
  expect(run.h.rec.streams, "faux").toHaveLength(11);
  const numbers = spanNumbers(run.h);
  expect(numbers.has(8), "span: logical step 8").toBe(true);
  expect(numbers.has(11), "span: attempt 11").toBe(true);
});

it(`${S(LLM01A)} [cap]`, async () => {
  const f = goalFixture("A");
  const run = await turn(script({ classify: [{ steps: [failing(), failing(), failing(), failing(), small] }] }), { deps: defaultDeps(f) });
  expectFailed(run.result, "llm_unavailable", "attempt_cap");
  expect(run.h.rec.streams, "faux").toHaveLength(16);
  const numbers = spanNumbers(run.h);
  expect(numbers.has(4), "span: logical step 4").toBe(true);
  expect(numbers.has(16), "span: attempt 16").toBe(true);
});

it(`${S(LLM01A)} [breaker-during-back-off]`, async () => {
  // Turn A: first attempt 503, then a back-off. Five other turns (each: first attempt 500, then a
  // legal reply it never reaches) fail while A waits, which opens the breaker; A's retry is refused.
  const clock = createFakeClock(0, 1500); // a back-off waits at most 1.5 s of real time
  const A = GOAL_A;
  const others = Array.from({ length: 5 }, (_, i) => c5id("g", 20 + i));
  const h = await createRuntime({
    script: script({ classify: [{ steps: [attempts(fail("http_503"), reply(small))] }, { steps: [attempts(fail("http_500"), reply(small))] }] }),
    deps: { ...defaultDeps(goalFixture("A")), clock, turnIndex: createFakeTurnIndex({ startedBefore: (goalId) => (goalId === A ? 0 : 1) }) },
  });
  const a = runTurn(h, aTurnRequest({ goal_id: A }));
  await waitFor(() => h.rec.streams.length === 1, 5000, "A's first attempt");
  const bs = await Promise.all(others.map((g, i) => runTurn(h, aTurnRequest({ goal_id: g, turn_id: c5id("turn", 30 + i) }))));
  const runA = await a;
  expectFailed(runA.result, "llm_unavailable", "circuit_open");
  expect(h.rec.streams, "A's retry is not sent: 1 + 5 attempts in total").toHaveLength(6);
  for (const b of bs) expect(["circuit_open", RETRIES]).toContain(b.result.detail);
});

it(`${S(LLM01A)} [network-completion-503]`, async () => {
  const server = await startRecordingServer((req) => (isCountPath(req.path) ? countReply(1000) : httpError(503)));
  onCleanup(() => server.close());
  const provider = await createRealProvider("anthropic", server.url);
  const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: recordingDeps() });
  const run = await runTurn(h, aTurnRequest());
  expectFailed(run.result, "llm_unavailable", RETRIES);
  expect({ count: server.counts.count, completion: server.counts.completion }, "count 1, completion 4").toEqual({ count: 1, completion: 4 });
  // breaker +4: one more failure is the fifth, and a further turn short-circuits
  const second = await runTurn(h, aTurnRequest({ turn_id: c5id("turn", 2) }));
  expectFailed(second.result, "llm_unavailable", "circuit_open");
  expect(server.counts.completion, "the second turn stops after its first failed attempt").toBe(5);
  const third = await runTurn(h, aTurnRequest({ turn_id: c5id("turn", 3) }));
  expectFailed(third.result, "llm_unavailable", "circuit_open");
  expect({ count: server.counts.count, completion: server.counts.completion }, "the third turn sends nothing").toEqual({ count: 2, completion: 5 });
});

it(`${S(LLM01A)} [network-all-503]`, async () => {
  const server = await startRecordingServer(() => httpError(503));
  onCleanup(() => server.close());
  const provider = await createRealProvider("anthropic", server.url);
  const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: recordingDeps() });
  const run = await runTurn(h, aTurnRequest());
  expectFailed(run.result, "llm_unavailable", RETRIES);
  expect(h.deps.telemetry.text(), "span records count_failed").toContain("count_failed");
  expect({ count: server.counts.count, completion: server.counts.completion }, "count 3, completion 0").toEqual({ count: 3, completion: 0 });
  // breaker +3: the next turn's two failed counts are the 4th and 5th, then the breaker is open
  const second = await runTurn(h, aTurnRequest({ turn_id: c5id("turn", 2) }));
  expectFailed(second.result, "llm_unavailable", "circuit_open");
  expect(server.counts.count, "the second turn stops counting once the breaker is open").toBe(5);
  const third = await runTurn(h, aTurnRequest({ turn_id: c5id("turn", 3) }));
  expectFailed(third.result, "llm_unavailable", "circuit_open");
  expect({ count: server.counts.count, completion: server.counts.completion }, "the third turn sends nothing").toEqual({ count: 5, completion: 0 });
});

it(`${S(LLM01A)} [count-success-does-not-reset-breaker]`, async () => {
  const server = await startRecordingServer((req) => {
    if (!isCountPath(req.path)) return httpError(503);
    return req.nth.count <= 4 ? httpError(503) : countReply(1000);
  });
  onCleanup(() => server.close());
  const provider = await createRealProvider("anthropic", server.url);
  const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: recordingDeps() });

  const first = await runTurn(h, aTurnRequest());
  expectFailed(first.result, "llm_unavailable", "retries_exhausted");
  expect({ count: server.counts.count, completion: server.counts.completion }).toEqual({ count: 3, completion: 0 });

  // The 4th count fails, the 5th succeeds without resetting the 4 accumulated failures, and the
  // first completion failure opens the breaker immediately.
  const second = await runTurn(h, aTurnRequest({ turn_id: c5id("turn", 2) }));
  expectFailed(second.result, "llm_unavailable", "circuit_open");
  expect({ count: server.counts.count, completion: server.counts.completion }).toEqual({ count: 5, completion: 1 });

  const third = await runTurn(h, aTurnRequest({ turn_id: c5id("turn", 3) }));
  expectFailed(third.result, "llm_unavailable", "circuit_open");
  expect({ count: server.counts.count, completion: server.counts.completion }).toEqual({ count: 5, completion: 1 });
});

// ---------- C5-LLM-01b / C5-LLM-01c ----------
it(S("C5-LLM-01b PRD-S8 outage on the first turn"), async () => {
  const run = await turn(script({ classify: [{ steps: [allFail("http_503")] }] }));
  expectFailed(run.result, "llm_unavailable", RETRIES);
  expect(run.h.rec.streams).toHaveLength(4);
});

it(S("C5-LLM-01c PRD-S8c outage in a later phase"), async () => {
  const f = goalFixture("A");
  const h = await createRuntime({
    script: script({ classify: [{ steps: [small] }], dispatch: [{ steps: [calls({ name: "dispatch", arguments: { objective: "fix the off-by-one", scope_globs: ["src/**"] } })] }], finalize: [{ steps: [allFail("http_503")] }] }),
    deps: defaultDeps(f),
  });
  expectDecision((await runTurn(h, aTurnRequest())).result, "classify");
  expectDecision((await runTurn(h, aTurnRequest({ turn_id: c5id("turn", 2), phase: "dispatch" }))).result, "dispatch");
  const before = h.rec.streams.length;
  const finalize = await runTurn(h, aTurnRequest({ turn_id: c5id("turn", 3), phase: "finalize" }));
  // same shape as C5-LLM-01b
  expectFailed(finalize.result, "llm_unavailable", RETRIES);
  expect(h.rec.streams.length - before, "faux").toBe(4);
});
