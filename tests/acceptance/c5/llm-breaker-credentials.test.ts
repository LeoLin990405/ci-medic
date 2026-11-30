// C5-LLM-02 (circuit breaker per provider per host), C5-LLM-03 (explicit credentials) — specs/turn-runtime.md.
// SUT entry: src/reasoning/index.ts. The breaker is observed only through behaviour: five
// consecutive counted failures make the next attempt short-circuit. Script rows use the `scripted`
// kind; status codes a script cannot express (502, 403, 400, 404) and the count-failure row drive
// the `anthropic` kind through the local recording service (design.md D-9).
import { expect, it, vi } from "vitest";
import { aTurnRequest, c5id } from "../../helpers/c5/build.js";
import { attempts, calls, entry, fail, reply, script } from "../../helpers/c5/script.js";
import { goalFixture } from "../../helpers/c5/fixtures.js";
import { createFakeClock, createFakeSecrets, createFakeTurnIndex, type FakeSecrets } from "../../helpers/c5/fakes.js";
import {
  createRealProvider,
  createRuntime,
  defaultDeps,
  expectAborted,
  expectDecision,
  expectFailed,
  injectFault,
  onCleanup,
  runTurn,
  sleep,
  waitFor,
  type RuntimeDeps,
  type TurnRun,
} from "../../helpers/c5/harness.js";
import { countReply, httpError, isCountPath, providerReply, startRecordingServer } from "../../helpers/c5/recording-server.js";
import { containsFragment, synth } from "../../helpers/synth.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

const S = (name: string): string => `Scenario: ${name}`;
const LLM02A = "C5-LLM-02a what counts";
const LLM02C = "C5-LLM-02c half-open behaviour";
const LLM03B = "C5-LLM-03b missing credential sends nothing";
const small = calls({ name: "classify", arguments: { size: "small", reason: "a single failing unit test" } });
const OK = { steps: [small] };
const OPEN = "circuit_open";
const EXHAUSTED = "retries_exhausted";
const providerSecrets = (seed = "breaker-wire") => createFakeSecrets({ ANTHROPIC_API_KEY: synth.anthropicKey(seed) }, { snapshotSync: true });
/** Four counted failures (retries exhausted). */
const FAIL4 = (code: Json = "http_500"): Json => ({ steps: [attempts(fail(code), fail(code), fail(code), fail(code))] });
/** Exactly one counted failure, then an uncounted 401 ends the turn (no retry). */
const FAIL1 = (code: Json = "http_500"): Json => ({ steps: [attempts(fail(code), fail("http_401"))] });
/** Three counted failures, then an uncounted 401 ends the turn. */
const FAIL3 = (): Json => ({ steps: [attempts(fail("http_500"), fail("http_500"), fail("http_500"), fail("http_401"))] });
/** A first attempt that fails with `code`; the retry only happens while the breaker is closed. */
const ONE = (code: Json = "http_500"): Json => ({ steps: [attempts(fail(code), reply(small))] });

/** One scripted runtime; `runEntry(i)` runs a turn for a fresh Goal whose script entry is `i`. */
async function harness(entries: Json[], o: { deps?: Partial<RuntimeDeps>; config?: Json } = {}) {
  let n = 0;
  const index = new Map<string, number>();
  const turnIndex = createFakeTurnIndex({ startedBefore: (goalId) => index.get(goalId) ?? 0 });
  const h = await createRuntime({ script: script({ classify: entries }), deps: { ...defaultDeps(goalFixture("A")), turnIndex, ...(o.deps ?? {}) }, config: o.config });
  const runEntry = (i: number, request: Json = {}, signal?: AbortSignal): Promise<TurnRun> => {
    n += 1;
    const goal = c5id("g", 1 + n);
    index.set(goal, i);
    return runTurn(h, aTurnRequest({ goal_id: goal, turn_id: c5id("turn", n), ...request }), { signal });
  };
  /** `runEntry` with the number of requests the turn handed to the provider. */
  const sent = async (i: number, request: Json = {}): Promise<{ run: TurnRun; requests: number }> => {
    const before = h.rec.streams.length;
    const run = await runEntry(i, request);
    return { run, requests: h.rec.streams.length - before };
  };
  return { h, runEntry, sent };
}

/** Opens the breaker (4 + 1 counted failures) and returns a `sent` that reports per-turn requests. */
async function opened(entries: Json[] = [FAIL4(), ONE()]) {
  const box = await harness(entries);
  expectFailed((await box.sent(0)).run.result, "llm_unavailable", EXHAUSTED);
  const fifth = await box.sent(1);
  expectFailed(fifth.run.result, "llm_unavailable", OPEN);
  expect(fifth.requests, "the fifth failure is the last request").toBe(1);
  return box;
}

it(`${S(LLM02A)} [http-5xx]`, async () => {
  for (const code of ["http_500", "http_503"]) {
    const box = await opened([FAIL4(code), ONE(code), OK]);
    expect((await box.sent(2)).requests, `${code}: five counted failures open the breaker`).toBe(0);
  }
  // 502 cannot be written in a script: the recording service answers it
  const server = await startRecordingServer((req) => (isCountPath(req.path) ? countReply(1000) : httpError(502)));
  onCleanup(() => server.close());
  const provider = await createRealProvider("anthropic", server.url);
  const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: { ...defaultDeps(goalFixture("A")), secrets: providerSecrets("breaker-502") } });
  const turnN = (n: number) => runTurn(h, aTurnRequest({ turn_id: c5id("turn", n), goal_id: c5id("g", n) }));
  expectFailed((await turnN(1)).result, "llm_unavailable", EXHAUSTED);
  expectFailed((await turnN(2)).result, "llm_unavailable", OPEN);
  expect(server.counts.completion, "4 + 1 completions").toBe(5);
  expectFailed((await turnN(3)).result, "llm_unavailable", OPEN);
  expect(server.counts.completion, "the next turn sends nothing").toBe(5);
});

it(`${S(LLM02A)} [http-429]`, async () => {
  const box = await opened([FAIL4("http_429"), ONE("http_429"), OK]);
  expect((await box.sent(2)).requests, "five counted failures open the breaker").toBe(0);
});

it(`${S(LLM02A)} [timeout]`, async () => {
  const TIMEOUT = { steps: [attempts(fail("timeout"))] }; // an unknown outcome is never retried
  const box = await harness([TIMEOUT, OK]);
  for (let i = 1; i <= 5; i += 1) expectFailed((await box.sent(0)).run.result, "llm_unavailable", EXHAUSTED);
  expect((await box.sent(1)).requests, "five counted failures open the breaker").toBe(0);
});

it(`${S(LLM02A)} [connection]`, async () => {
  const box = await opened([FAIL4("connection"), ONE("connection"), OK]);
  expect((await box.sent(2)).requests, "five counted failures open the breaker").toBe(0);
});

it(`${S(LLM02A)} [count-failure]`, async () => {
  const server = await startRecordingServer(() => httpError(503));
  onCleanup(() => server.close());
  const provider = await createRealProvider("anthropic", server.url);
  const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: { ...defaultDeps(goalFixture("A")), secrets: providerSecrets("breaker-count") } });
  const turnN = (n: number) => runTurn(h, aTurnRequest({ turn_id: c5id("turn", n), goal_id: c5id("g", n) }));
  expectFailed((await turnN(1)).result, "llm_unavailable", EXHAUSTED);
  expect(server.counts.count, "three count failures in the first turn").toBe(3);
  await turnN(2);
  expect(server.counts.count, "the second turn stops counting once the breaker is open (4th and 5th failure)").toBe(5);
  expectFailed((await turnN(3)).result, "llm_unavailable", OPEN);
  expect({ ...server.counts }, "the third turn sends nothing: count and completion share one breaker").toEqual({ count: 5, completion: 0 });
});

it(`${S(LLM02A)} [auth]`, async () => {
  const AUTH = { steps: [attempts(fail("http_401"))] };
  const box = await harness([AUTH, OK]);
  for (let i = 1; i <= 5; i += 1) expectFailed((await box.sent(0)).run.result, "llm_unavailable", "auth_failed");
  const probe = await box.sent(1);
  expectDecision(probe.run.result, "classify");
  expect(probe.requests).toBeGreaterThan(0);
  // 403 cannot be written in a script: the recording service answers it
  const server = await startRecordingServer((req) => (isCountPath(req.path) ? countReply(1000) : httpError(403)));
  onCleanup(() => server.close());
  const provider = await createRealProvider("anthropic", server.url);
  const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: { ...defaultDeps(goalFixture("A")), secrets: providerSecrets("breaker-403") } });
  for (let n = 1; n <= 5; n += 1) expectFailed((await runTurn(h, aTurnRequest({ turn_id: c5id("turn", n), goal_id: c5id("g", n) }))).result, "llm_unavailable", "auth_failed");
  server.setResponder((req) => (isCountPath(req.path) ? countReply(1000) : providerReply(req, { tool: { name: "classify", input: { size: "small", reason: "x" } }, usage: { input: 100, output: 5 } })));
  const before = server.requests.length;
  expectDecision((await runTurn(h, aTurnRequest({ turn_id: c5id("turn", 6), goal_id: c5id("g", 6) }))).result, "classify");
  expect(server.requests.length - before, "the next turn sends").toBeGreaterThan(0);
});

it(`${S(LLM02A)} [other-4xx]`, async () => {
  for (const status of [400, 404]) {
    const server = await startRecordingServer((req) => (isCountPath(req.path) ? countReply(1000) : httpError(status)));
    onCleanup(() => server.close());
    const provider = await createRealProvider("anthropic", server.url);
    const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: { ...defaultDeps(goalFixture("A")), secrets: providerSecrets(`breaker-${status}`) } });
    for (let n = 1; n <= 5; n += 1) expectFailed((await runTurn(h, aTurnRequest({ turn_id: c5id("turn", n), goal_id: c5id("g", n) }))).result, "llm_unavailable", EXHAUSTED);
    server.setResponder((req) => (isCountPath(req.path) ? countReply(1000) : providerReply(req, { tool: { name: "classify", input: { size: "small", reason: "x" } }, usage: { input: 100, output: 5 } })));
    const before = server.requests.length;
    expectDecision((await runTurn(h, aTurnRequest({ turn_id: c5id("turn", 6), goal_id: c5id("g", 6) }))).result, "classify");
    expect(server.requests.length - before).toBeGreaterThan(0);
  }
});

it(`${S(LLM02A)} [not-sent]`, async () => {
  // Four counted failures, then the uncounted event Y, then a turn whose one request goes out and
  // decides: had Y counted, it would have been the fifth failure and the breaker would have
  // short-circuited that request. Y sends nothing, except the abort, which interrupts a request
  // that was already on its way (and whose outcome is therefore never a failure).
  const DELAYED = { steps: [reply(small, { delay_ms: 5000 })] };
  const box = await harness([FAIL4(), OK, entry([small], 2), DELAYED]);
  const cases: Array<[string, number, Json, (b: typeof box) => Promise<TurnRun>]> = [
    ["budget_insufficient", 0, { kind: "failed", failure: "llm_unavailable", detail: "budget_insufficient" }, (b) => b.runEntry(1, { budget_remaining_tokens: 10 })],
    ["deadline gate", 0, { kind: "aborted", abort_reason: "turn_timeout" }, (b) => b.runEntry(1, { deadline_ms: 300 })],
    ["script_exhausted", 0, { kind: "failed", failure: "llm_unavailable", detail: "script_exhausted" }, (b) => b.runEntry(8)],
    ["script_mismatch", 0, { kind: "failed", failure: "llm_unavailable", detail: "script_mismatch" }, (b) => b.runEntry(2, { attempt: 1 })],
    [
      "abort",
      1,
      { kind: "aborted", abort_reason: "kill" },
      async (b) => {
        const controller = new AbortController();
        const start = b.h.rec.streams.length;
        const running = b.runEntry(3, {}, controller.signal);
        await waitFor(() => b.h.rec.streams.length > start, 5000, "the request of the aborted turn");
        controller.abort("kill");
        return running;
      },
    ],
  ];
  for (const [label, sent, outcome, y] of cases) {
    const before = box.h.rec.streams.length;
    const four = await box.runEntry(0);
    expect(box.h.rec.streams.length - before, `${label}: FAIL4 sends 4`).toBe(4);
    expectFailed(four.result, "llm_unavailable", EXHAUSTED);
    const afterFour = box.h.rec.streams.length;
    const turnY = await y(box);
    expect(box.h.rec.streams.length - afterFour, `${label}: requests of Y`).toBe(sent);
    expect(turnY.result, `${label}: the outcome of Y`).toMatchObject(outcome);
    const probe = await box.sent(1);
    expectDecision(probe.run.result, "classify");
    expect(probe.requests, `${label}: the probe request goes out`).toBe(1);
  }
  // A payload mismatch aborts before completion and leaves the existing count at four.
  const healthy = await harness([FAIL4(), ONE()]);
  expectFailed((await healthy.sent(0)).run.result, "llm_unavailable", EXHAUSTED);
  const faulty = await harness([OK], { deps: { breakers: healthy.h.deps.breakers } });
  await injectFault(faulty.h.runtime, "payload_mismatch");
  const y = await faulty.sent(0);
  expectFailed(y.run.result, "llm_unavailable", "adapter_internal_error");
  expect(y.requests, "adapter_internal_error sends no completion").toBe(0);
  const fifthAfterFault = await healthy.sent(1);
  expectFailed(fifthAfterFault.run.result, "llm_unavailable", OPEN);
  expect(fifthAfterFault.requests, "the next request is the fifth counted failure").toBe(1);
  // credential missing is defined for real providers: the recording service fails every completion
  const server = await startRecordingServer((req) => (isCountPath(req.path) ? countReply(1000) : httpError(500)));
  onCleanup(() => server.close());
  const secrets = createFakeSecrets({ ANTHROPIC_API_KEY: synth.anthropicKey("ns") }, { snapshotSync: true });
  const provider = await createRealProvider("anthropic", server.url);
  const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: { ...defaultDeps(goalFixture("A")), secrets } });
  const real = async (n: number): Promise<{ run: TurnRun; requests: number }> => {
    const before = server.counts.completion;
    const run = await runTurn(h, aTurnRequest({ turn_id: c5id("turn", n), goal_id: c5id("g", n) }));
    return { run, requests: server.counts.completion - before };
  };
  expectFailed((await real(1)).run.result, "llm_unavailable", EXHAUSTED);
  secrets.set("ANTHROPIC_API_KEY", undefined);
  const missing = await real(2);
  expectFailed(missing.run.result, "llm_unavailable", "credential_missing");
  expect(missing.requests, "credential_missing sends nothing").toBe(0);
  secrets.set("ANTHROPIC_API_KEY", synth.anthropicKey("ns"));
  const fifth = await real(3);
  expectFailed(fifth.run.result, "llm_unavailable", OPEN);
  expect(fifth.requests, "still closed before it: this failure is the fifth and opens the breaker").toBe(1);
});

it(`${S(LLM02A)} [success]`, async () => {
  const box = await harness([FAIL4(), OK]);
  expectFailed((await box.sent(0)).run.result, "llm_unavailable", EXHAUSTED);
  expectDecision((await box.sent(1)).run.result, "classify");
  const again = await box.sent(0);
  expectFailed(again.run.result, "llm_unavailable", EXHAUSTED); // still closed: four more failures do not open it
  expect(again.requests).toBe(4);
});

// ---------- C5-LLM-02b ----------
it(S("C5-LLM-02b opens and short-circuits, including a new goal (PRD-S8b)"), async () => {
  const box = await harness([FAIL4(), ONE()]);
  expectFailed((await box.sent(0)).run.result, "llm_unavailable", EXHAUSTED);
  const second = await box.sent(1);
  expectFailed(second.run.result, "llm_unavailable", OPEN);
  expect(second.requests, "the second turn does not retry").toBe(1);
  const fresh = await box.sent(1);
  expectFailed(fresh.run.result, "llm_unavailable", OPEN);
  expect(fresh.requests, "a new Goal: faux 0").toBe(0);
});

// ---------- C5-LLM-02c ----------
const PROBE_OK = { steps: [small] };
const PROBE_DELAYED = (ms: number): Json => ({ steps: [reply(small, { delay_ms: ms })] });
/** Opens the breaker, then moves the injected clock past the 30 s wait. */
async function halfOpen(entries: Json[] = [FAIL4(), ONE(), PROBE_OK]) {
  const clock = createFakeClock();
  const box = await harness(entries, { deps: { clock } });
  expectFailed((await box.sent(0)).run.result, "llm_unavailable", EXHAUSTED);
  const fifth = await box.sent(1);
  expectFailed(fifth.run.result, "llm_unavailable", OPEN);
  expect(fifth.requests).toBe(1);
  expect((await box.sent(2)).requests, "closed for 30 s: no request").toBe(0);
  clock.advance(30_000);
  return box;
}

it(`${S(LLM02C)} [probe-success]`, async () => {
  const box = await halfOpen();
  const probe = await box.sent(2);
  expectDecision(probe.run.result, "classify");
  const next = await box.sent(2);
  expectDecision(next.run.result, "classify");
  expect(next.requests, "the next turn sends normally").toBeGreaterThan(0);
});

it(`${S(LLM02C)} [probe-failure]`, async () => {
  const box = await halfOpen([FAIL4(), ONE(), ONE()]);
  const probe = await box.sent(2);
  expectFailed(probe.run.result, "llm_unavailable", OPEN);
  expect(probe.requests, "no retry").toBe(1);
  expect((await box.sent(2)).requests, "next turn: circuit_open").toBe(0);
});

it(`${S(LLM02C)} [concurrent]`, async () => {
  const box = await halfOpen([FAIL4(), ONE(), PROBE_DELAYED(500)]);
  const before = box.h.rec.streams.length;
  const [x, y] = await Promise.all([box.runEntry(2), box.runEntry(2)]);
  const results = [x.result, y.result].sort((a, b) => String(a.kind).localeCompare(String(b.kind)));
  expect(results[0]).toMatchObject({ kind: "decision" });
  expect(results[1]).toMatchObject({ kind: "failed", detail: OPEN });
  expect(box.h.rec.streams.length - before, "exactly one probe").toBe(1);
});

it(`${S(LLM02C)} [old-generation]`, async () => {
  const box = await harness([PROBE_DELAYED(1500), ONE()]);
  // a request goes out while the breaker is closed and its reply is delayed …
  const old = box.runEntry(0);
  await waitFor(() => box.h.rec.streams.length === 1, 5000, "the old-generation request");
  // … meanwhile five concurrent turns fail once each and open the breaker
  await Promise.all(Array.from({ length: 5 }, () => box.runEntry(1)));
  expectDecision((await old).result, "classify");
  expect((await box.sent(0)).requests, "the old generation's success does not close the breaker").toBe(0);
});

it(`${S(LLM02C)} [probe-abort]`, async () => {
  const box = await halfOpen([FAIL4(), ONE(), PROBE_DELAYED(500)]);
  const controller = new AbortController();
  const before = box.h.rec.streams.length;
  const probe = box.runEntry(2, {}, controller.signal);
  await waitFor(() => box.h.rec.streams.length === before + 1, 5000, "the probe request");
  controller.abort("kill");
  expectAborted((await probe).result, "kill");
  const next = await box.sent(2);
  expectDecision(next.run.result, "classify");
  expect(next.requests, "the next turn can send a new probe at once").toBe(1);
});

it(`${S(LLM02C)} [aborted-probe-late]`, async () => {
  const box = await halfOpen([FAIL4(), ONE(), PROBE_DELAYED(800)]);
  const controller = new AbortController();
  const before = box.h.rec.streams.length;
  const late = box.runEntry(2, {}, controller.signal);
  await waitFor(() => box.h.rec.streams.length === before + 1, 5000, "the aborted probe's request");
  controller.abort("kill");
  expectAborted((await late).result, "kill");
  const reopened = await box.sent(1);
  expectFailed(reopened.run.result, "llm_unavailable", OPEN);
  await sleep(1000); // the aborted probe's reply arrives late and succeeds
  expect((await box.sent(2)).requests, "does not change the current state").toBe(0);
});

it(`${S(LLM02C)} [zero-outbound]`, async () => {
  const box = await halfOpen();
  const first = await box.sent(2, { budget_remaining_tokens: 10 });
  expectFailed(first.run.result, "llm_unavailable", "budget_insufficient");
  expect(first.requests, "ends at the budget gate without sending").toBe(0);
  const second = await box.sent(2);
  expectDecision(second.run.result, "classify");
  expect(second.requests, "the second turn sends the probe").toBe(1);
});

// ---------- C5-LLM-02d ----------
it(S("C5-LLM-02d per provider and shared within a host"), async () => {
  const a = await opened();
  // provider B (anthropic through the recording service) is unaffected
  const server = await startRecordingServer((req) => (isCountPath(req.path) ? countReply(1000) : providerReply(req, { tool: { name: "classify", input: { size: "small", reason: "x" } }, usage: { input: 100, output: 5 } })));
  onCleanup(() => server.close());
  const providerB = await createRealProvider("anthropic", server.url);
  const b = await createRuntime({ kind: "pi", provider: providerB.provider, deps: { ...defaultDeps(goalFixture("A")), secrets: providerSecrets("breaker-b") } });
  expectDecision((await runTurn(b, aTurnRequest())).result, "classify");
  expect(server.counts.completion, "B sends").toBe(1);
  // a second runtime instance of A, created by the factory in this process, shares A's breaker
  const turnIndex = createFakeTurnIndex({ startedBefore: 2 });
  const a2 = await createRuntime({
    script: script({ classify: [FAIL4(), ONE(), OK] }),
    deps: { ...defaultDeps(goalFixture("A")), turnIndex, breakers: a.h.deps.breakers },
  });
  const before = a2.rec.streams.length;
  expectFailed((await runTurn(a2, aTurnRequest())).result, "llm_unavailable", OPEN);
  expect(a2.rec.streams.length - before, "the new A instance sends nothing").toBe(0);
});

// ---------- C5-LLM-03 ----------
const envKeys = { ANTHROPIC_API_KEY: synth.anthropicKey("env"), OPENAI_API_KEY: synth.openaiKey("env") };
const spKeys = { ANTHROPIC_API_KEY: synth.anthropicKey("sp"), OPENAI_API_KEY: synth.openaiKey("sp") };
const classifyFromServer = (req: Json): Json => providerReply(req, { tool: { name: "classify", input: { size: "small", reason: "from the recording service" } }, usage: { input: 300, output: 10 } });
const noFragment = (texts: string[], secrets: string[]): string[] =>
  secrets.filter((s) => texts.some((t) => containsFragment(t, s)));

/** One `anthropic` + one `openai` turn with synthetic keys in the environment and other ones in SecretProvider. */
async function explicitKeyRun(): Promise<{ texts: string[]; anthropic: Json[]; openai: Json[]; all: Json[] }> {
  vi.stubEnv("ANTHROPIC_API_KEY", envKeys.ANTHROPIC_API_KEY);
  vi.stubEnv("OPENAI_API_KEY", envKeys.OPENAI_API_KEY);
  const server = await startRecordingServer((req) => (isCountPath(req.path) ? countReply(1000) : classifyFromServer(req)));
  onCleanup(() => server.close());
  const secrets = createFakeSecrets(spKeys, { snapshotSync: true });
  const texts: string[] = [];
  for (const kind of ["anthropic", "openai"] as const) {
    const provider = await createRealProvider(kind, server.url);
    const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: { ...defaultDeps(goalFixture("A")), secrets } });
    const run = await runTurn(h, aTurnRequest());
    expectDecision(run.result, "classify");
    texts.push(JSON.stringify(run.result), JSON.stringify(run.events), h.deps.logger.text(), h.deps.telemetry.text());
  }
  const anthropic = server.requests.filter((r) => /\/messages(\b|$)/.test(r.path));
  const openai = server.requests.filter((r) => !anthropic.includes(r));
  return { texts, anthropic, openai, all: server.requests };
}

it(S("C5-LLM-03a explicit key wins over environment on each real provider"), async () => {
  const { anthropic, openai, all } = await explicitKeyRun();
  expect(anthropic.length, "anthropic requests").toBeGreaterThan(1);
  expect(openai.length, "openai requests").toBeGreaterThan(1);
  for (const r of anthropic) expect(r.headers["x-api-key"], "anthropic: SecretProvider's value").toBe(spKeys.ANTHROPIC_API_KEY);
  for (const r of openai) expect(r.headers.authorization, "openai: SecretProvider's value").toBe(`Bearer ${spKeys.OPENAI_API_KEY}`);
  for (const r of all) {
    if (!isCountPath(r.path)) expect(r.body.temperature, `${r.path}: temperature 0`).toBe(0);
  }
  // The provider's public key prefix is shared with the expected wire key.
  const envBodies = Object.values(envKeys).map((key) => key.slice(key.lastIndexOf("-") + 1));
  const leaked = noFragment([JSON.stringify(all.map((r) => ({ h: r.headers, b: r.rawBody })))], envBodies);
  expect(leaked, "no request carries credential bytes from the environment").toHaveLength(0);
});

it(`${S(LLM03B)} [first-attempt]`, async () => {
  const server = await startRecordingServer((req) => (isCountPath(req.path) ? countReply(1000) : classifyFromServer(req)));
  onCleanup(() => server.close());
  const secrets = missingKeySecrets();
  secrets.set("ANTHROPIC_API_KEY", undefined);
  const provider = await createRealProvider("anthropic", server.url);
  const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: { ...defaultDeps(goalFixture("A")), secrets } });
  const run = await runTurn(h, aTurnRequest());
  expectFailed(run.result, "llm_unavailable", "credential_missing");
  expect(server.requests.length, "requests").toBe(0);
});

function missingKeySecrets(): FakeSecrets {
  vi.stubEnv("ANTHROPIC_API_KEY", envKeys.ANTHROPIC_API_KEY); // the environment keeps a synthetic key throughout
  return createFakeSecrets({ ANTHROPIC_API_KEY: synth.anthropicKey("mid") }, { snapshotSync: true });
}

it(`${S(LLM03B)} [mid-turn]`, async () => {
  const server = await startRecordingServer((req) => (isCountPath(req.path) ? countReply(1000) : httpError(503)));
  onCleanup(() => server.close());
  const secrets = missingKeySecrets();
  const provider = await createRealProvider("anthropic", server.url);
  const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: { ...defaultDeps(goalFixture("A")), secrets } });
  const running = runTurn(h, aTurnRequest());
  await server.waitForRequests(2, 10_000); // the count and the first completion
  secrets.set("ANTHROPIC_API_KEY", undefined); // before the second attempt
  const run = await running;
  expectFailed(run.result, "llm_unavailable", "credential_missing");
  expect(server.counts.completion, "requests: only the first attempt").toBe(1);
});

it(S("C5-LLM-03c credentials absent from all outputs"), async () => {
  // C5-LLM-03a (both providers), C5-LLM-03b (missing) and one 401 run
  const texts: string[] = [];
  texts.push(...(await explicitKeyRun()).texts);
  const server = await startRecordingServer((req) => (isCountPath(req.path) ? countReply(1000) : httpError(401)));
  onCleanup(() => server.close());
  const provider = await createRealProvider("anthropic", server.url);
  const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: { ...defaultDeps(goalFixture("A")), secrets: createFakeSecrets(spKeys, { snapshotSync: true }) } });
  const unauthorized = await runTurn(h, aTurnRequest());
  expectFailed(unauthorized.result, "llm_unavailable", "auth_failed");
  texts.push(JSON.stringify(unauthorized.result), JSON.stringify(unauthorized.events), h.deps.logger.text(), h.deps.telemetry.text());
  const secrets2 = createFakeSecrets(spKeys, { snapshotSync: true });
  const h2 = await createRuntime({ kind: "pi", provider: provider.provider, deps: { ...defaultDeps(goalFixture("A")), secrets: secrets2 } });
  secrets2.set("ANTHROPIC_API_KEY", undefined);
  const missing = await runTurn(h2, aTurnRequest());
  expectFailed(missing.result, "llm_unavailable", "credential_missing");
  texts.push(JSON.stringify(missing.result), JSON.stringify(missing.events), h2.deps.logger.text(), h2.deps.telemetry.text());
  expect(noFragment(texts, [...Object.values(envKeys), ...Object.values(spKeys)]), "no output contains any synthetic key").toHaveLength(0);
});
