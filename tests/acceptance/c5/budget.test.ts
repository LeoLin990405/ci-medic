// C5-BUD-01 (hard token budget before every attempt) — specs/turn-runtime.md, design.md D-10.
// SUT entry: src/reasoning/index.ts; the `anthropic` rows go through the local recording service
// (design.md D-9) and src/reasoning/testing.ts supplies the payload-identity fault.
import { expect, it, vi } from "vitest";
import { aTurnRequest } from "../../helpers/c5/build.js";
import { attempts, calls, fail, readCalls, reply, script, usage } from "../../helpers/c5/script.js";
import { goalFixture } from "../../helpers/c5/fixtures.js";
import {
  BUDGET,
  createRealProvider,
  createRuntime,
  defaultDeps,
  expectDecision,
  expectFailed,
  injectFault,
  maxTokensFor,
  onCleanup,
  reservedOf,
  runTurn,
  scriptedCount,
  toolNames,
  type RuntimeHandle,
  type TurnRun,
} from "../../helpers/c5/harness.js";
import { countReply, httpError, isCountPath, providerReply, startRecordingServer, type Responder } from "../../helpers/c5/recording-server.js";
import { createFakeSecrets } from "../../helpers/c5/fakes.js";
import { synth } from "../../helpers/synth.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const S = (name: string): string => `Scenario: ${name}`;
const BUD01A = "C5-BUD-01a budget cases";
const INSUFFICIENT = "budget_insufficient";
const small = calls({ name: "classify", arguments: { size: "small", reason: "a single failing unit test" } });
const fx = (): ReturnType<typeof goalFixture> => goalFixture("A");
const recordingDeps = (): ReturnType<typeof defaultDeps> => ({
  ...defaultDeps(fx()),
  secrets: createFakeSecrets({ ANTHROPIC_API_KEY: synth.anthropicKey("budget") }, { snapshotSync: true }),
});

/**
 * The counted payloads of `steps` under a generous budget. A step's payload does not depend on the
 * budget unless its `maxTokens` shrinks below 2048, so the budgets below are chosen to keep it at
 * 2048 wherever a calibration value is reused, and each case re-checks that the real run counted
 * exactly what the calibration counted.
 */
async function calibrate(steps: Json[]): Promise<Json[]> {
  const h = await createRuntime({ script: script({ classify: [{ steps }] }), deps: defaultDeps(fx()) });
  const run = await runTurn(h, aTurnRequest({ budget_remaining_tokens: 2_000_000 }));
  await h.dispose();
  return run.h.rec.counts;
}
const reserved = (payload: Json): number => reservedOf(scriptedCount(payload));
/** The real runtime: one `classify` entry with `steps`. */
const runtimeFor = (steps: Json[], fault?: string): Promise<RuntimeHandle> =>
  (async () => {
    const h = await createRuntime({ script: script({ classify: [{ steps }] }), deps: defaultDeps(fx()) });
    if (fault) await injectFault(h.runtime, fault);
    return h;
  })();
const realTurn = (h: RuntimeHandle, budget: number): Promise<TurnRun> => runTurn(h, aTurnRequest({ budget_remaining_tokens: budget }));
function expectCounted(h: RuntimeHandle, run: TurnRun, calibration: Json[], n: number): void {
  expect(h.rec.counts, "count requests").toHaveLength(n);
  for (let i = 0; i < n; i += 1) expect(scriptedCount(h.rec.counts[i]), `count payload ${i + 1} equals the calibration's`).toBe(scriptedCount(calibration[i]));
}

it(`${S(BUD01A)} [exact-fit]`, async () => {
  const calibration = await calibrate([small]);
  const r1 = reserved(calibration[0]);
  const budget = BUDGET.guard + r1 + BUDGET.maxOutput;
  expect(maxTokensFor(budget - BUDGET.guard, 0, r1), "fixture: the first attempt's maxTokens").toBe(BUDGET.maxOutput);
  const h = await runtimeFor([reply(small, { usage: usage(r1, BUDGET.maxOutput) })]);
  const run = await realTurn(h, budget);
  expectCounted(h, run, calibration, 1);
  expectDecision(run.result, "classify");
  expect(h.rec.streams, "completion").toHaveLength(1);
  expect(run.result.usage, "the reply reports exactly its reservation").toEqual({ input_tokens: r1, output_tokens: BUDGET.maxOutput });
  expect(run.result.usage.input_tokens + run.result.usage.output_tokens).toBeLessThanOrEqual(budget);
});

it(`${S(BUD01A)} [mid-turn]`, async () => {
  const calibration = await calibrate([calls(readCalls.get_goal()), small]);
  const r1 = reserved(calibration[0]);
  const r2 = reserved(calibration[1]);
  // the band (budget minus the guard) holds two reservations exactly; each reply then reports exactly its reservation
  const band = r1 + BUDGET.maxOutput + r2 + BUDGET.maxOutput;
  expect(maxTokensFor(band, 0, r1), "fixture: maxTokens of step 1").toBe(BUDGET.maxOutput);
  expect(maxTokensFor(band, r1 + BUDGET.maxOutput, r2), "fixture: maxTokens of step 2").toBe(BUDGET.maxOutput);
  const h = await runtimeFor([
    reply(calls(readCalls.get_goal()), { usage: usage(r1, BUDGET.maxOutput) }),
    reply(calls(readCalls.get_goal()), { usage: usage(r2, BUDGET.maxOutput) }),
    calls(readCalls.get_goal()),
  ]);
  const run = await realTurn(h, BUDGET.guard + band);
  expect(h.rec.counts, "three logical steps are counted before the budget refusal").toHaveLength(3);
  for (let i = 0; i < calibration.length; i += 1) {
    expect(scriptedCount(h.rec.counts[i]), `count payload ${i + 1} equals the calibration's`).toBe(scriptedCount(calibration[i]));
  }
  expectFailed(run.result, "llm_unavailable", INSUFFICIENT);
  expect(h.rec.streams, "completion").toHaveLength(2);
});

it(`${S(BUD01A)} [first-too-big]`, async () => {
  const h = await runtimeFor([small]);
  const run = await realTurn(h, 10);
  expectFailed(run.result, "llm_unavailable", INSUFFICIENT);
  expect(run.result.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
  expect(h.rec.counts, "count").toHaveLength(1);
  expect(h.rec.streams, "completion").toHaveLength(0);
});

it(`${S(BUD01A)} [retry-too-big]`, async () => {
  const calibration = await calibrate([small]);
  const r1 = reserved(calibration[0]);
  // the band admits the first reservation with 255 tokens to spare: the retry's maxTokens would be 255 (< 256)
  const band = 2 * r1 + 255;
  expect(maxTokensFor(band, 0, r1), "fixture: the first attempt is sent").toBe(BUDGET.maxOutput);
  const h = await runtimeFor([attempts(fail("http_503"), reply(small))]);
  const run = await realTurn(h, BUDGET.guard + band);
  expectCounted(h, run, calibration, 1);
  expectFailed(run.result, "llm_unavailable", INSUFFICIENT);
  expect(h.rec.streams, "completion").toHaveLength(1);
});

it(`${S(BUD01A)} [small-output]`, async () => {
  const calibration = await calibrate([small]);
  const h = await runtimeFor([small]);
  const run = await realTurn(h, BUDGET.guard + reserved(calibration[0]) + 255);
  expectCounted(h, run, calibration, 1);
  expectFailed(run.result, "llm_unavailable", INSUFFICIENT);
  expect(h.rec.streams, "completion").toHaveLength(0);
});

it(`${S(BUD01A)} [count-unavailable]`, async () => {
  const server = await startRecordingServer((req) =>
    isCountPath(req.path) ? httpError(503) : providerReply(req, { tool: { name: "classify", input: { size: "small", reason: "x" } }, usage: { input: 100, output: 5 } }),
  );
  onCleanup(() => server.close());
  const provider = await createRealProvider("anthropic", server.url);
  const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: recordingDeps() });
  const run = await runTurn(h, aTurnRequest());
  expectFailed(run.result, "llm_unavailable", "retries_exhausted");
  expect(h.deps.telemetry.text(), "span records count_failed").toContain("count_failed");
  expect(server.counts, "count requests / completions").toEqual({ count: 3, completion: 0 });
});

it(`${S(BUD01A)} [tools-change]`, async () => {
  const f = fx();
  const reads = [readCalls.get_goal(), readCalls.list_tasks(), readCalls.get_task_result(f.task), readCalls.read_evidence(`artifact:${f.sha.ci}`)];
  const h = await createRuntime({ script: script({ classify: [{ steps: [...Array.from({ length: 7 }, (_, i) => calls(reads[i % 4] as Json)), small] }] }), deps: defaultDeps(f) });
  const run = await runTurn(h, aTurnRequest());
  expectDecision(run.result, "classify");
  expect(h.rec.counts, "count").toHaveLength(8);
  expect(h.rec.streams, "completion").toHaveLength(8);
  expect(toolNames(h.rec.counts[7]), "the 8th count request carries only the decision tools").toEqual(["classify", "stop"]);
  expect(h.rec.streams[7].tools, "the 8th completion request has the same tools as its count request").toEqual(h.rec.counts[7].tools);
});

it(`${S(BUD01A)} [payload-identity]`, async () => {
  const h = await runtimeFor([small], "payload_mismatch");
  const run = await realTurn(h, 60_000);
  expectFailed(run.result, "llm_unavailable", "adapter_internal_error");
  expect(h.deps.telemetry.text(), "span records payload_mismatch").toContain("payload_mismatch");
  expect(h.rec.counts, "count").toHaveLength(1);
  expect(h.rec.streams, "completion").toHaveLength(0);
});

it(`${S(BUD01A)} [retry-reuses-count]`, async () => {
  const h = await runtimeFor([attempts(fail("http_503"), reply(small))]);
  const run = await realTurn(h, 60_000);
  expectDecision(run.result, "classify");
  expect(h.rec.counts, "count: the second attempt has no new count request").toHaveLength(1);
  expect(h.rec.streams, "completion").toHaveLength(2);
});

const COUNT = 1000; // what the recording service answers to the token count
const RESERVED = reservedOf(COUNT);

async function anthropicTurn(responder: Responder, budget: number): Promise<{ run: TurnRun; h: RuntimeHandle; server: Awaited<ReturnType<typeof startRecordingServer>> }> {
  const server = await startRecordingServer(responder);
  onCleanup(() => server.close());
  const provider = await createRealProvider("anthropic", server.url);
  const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: recordingDeps() });
  const run = await runTurn(h, aTurnRequest({ budget_remaining_tokens: budget }));
  return { run, h, server };
}
/** Count ok; the first completion is a `get_goal` call reporting `inputTokens`; a second one would decide. */
const recordedStep =
  (inputTokens: number, outputTokens = 20): Responder =>
  (req) =>
    isCountPath(req.path)
      ? countReply(COUNT)
      : req.nth.completion === 1
        ? providerReply(req, { tool: { name: "get_goal", input: {} }, usage: { input: inputTokens, output: outputTokens } })
        : providerReply(req, { tool: { name: "classify", input: { size: "small", reason: "second step" } }, usage: { input: 300, output: 10 } });

it(`${S(BUD01A)} [over-count-within-guard]`, async () => {
  const { run, h, server } = await anthropicTurn(recordedStep(RESERVED + 100), 60_000);
  expectFailed(run.result, "llm_unavailable", "adapter_internal_error");
  expect(h.deps.telemetry.text(), "span records bound_violated").toContain("bound_violated");
  expect(server.counts, "count requests / completions: step 2 is not sent").toEqual({ count: 1, completion: 1 });
  expect(run.result.usage, "usage is the actual value").toEqual({ input_tokens: RESERVED + 100, output_tokens: 20 });
  expect(run.result.usage.input_tokens + run.result.usage.output_tokens).toBeLessThanOrEqual(60_000);
});

it(`${S(BUD01A)} [over-count-beyond-guard]`, async () => {
  const budget = 4000;
  expect(maxTokensFor(budget - BUDGET.guard, 0, RESERVED), "fixture: the first attempt is sent").toBeGreaterThanOrEqual(BUDGET.minMaxTokens);
  const { run, h, server } = await anthropicTurn(recordedStep(RESERVED + BUDGET.guard + 1000), budget);
  expectFailed(run.result, "llm_unavailable", "adapter_internal_error");
  expect(h.deps.telemetry.text(), "span records bound_violated").toContain("bound_violated");
  expect(server.counts, "count requests / completions").toEqual({ count: 1, completion: 1 });
  expect(run.result.usage, "usage reports the actual value").toEqual({ input_tokens: RESERVED + BUDGET.guard + 1000, output_tokens: 20 });
  expect(run.result.usage.input_tokens + run.result.usage.output_tokens, "…which here exceeds budget_remaining_tokens").toBeGreaterThan(budget);
});

it(`${S(BUD01A)} [over-output-grant]`, async () => {
  const budget = 60_000;
  const outputGrant = maxTokensFor(budget - BUDGET.guard, 0, RESERVED);
  const { run, h, server } = await anthropicTurn(recordedStep(RESERVED, outputGrant + 1), budget);
  expectFailed(run.result, "llm_unavailable", "adapter_internal_error");
  expect(h.deps.telemetry.text(), "span records bound_violated").toContain("bound_violated");
  expect(server.counts, "no later completion is sent").toEqual({ count: 1, completion: 1 });
  expect(run.result.usage, "actual input and output are settled").toEqual({ input_tokens: RESERVED, output_tokens: outputGrant + 1 });
});
