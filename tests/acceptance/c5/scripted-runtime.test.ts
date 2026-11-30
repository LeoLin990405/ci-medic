// C5-SCR-01 … C5-SCR-04 (docs/changes/c5-reasoning/specs/scripted-runtime.md).
// SUT entries: src/reasoning/index.ts (`scripted` kind) and src/main.ts (`npm start`) for the exit
// code 78 rows; [two-processes] runs the same turn in two fresh processes.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { jcs } from "../../helpers/jcs.js";
import { aTurnRequest, c5id } from "../../helpers/c5/build.js";
import { attempts, calls, decideEntry, entry, fail, reply, script, usage } from "../../helpers/c5/script.js";
import { createFakeSecrets, createFakeTurnIndex } from "../../helpers/c5/fakes.js";
import {
  createRuntime,
  defaultDeps,
  expectDecision,
  expectFailed,
  onCleanup,
  runInFreshProcess,
  runTurn,
  tmpDir,
  turn,
  waitFor,
  type TurnRun,
} from "../../helpers/c5/harness.js";
import { hasAbsoluteFilePath, hasStack, hostEnv, seedFixture, startHost, startHostIn, treeCopy, trustedLockForTree } from "../../helpers/c5/startup.js";
import { ENTRY } from "../../helpers/c5/entries.js";
import { requireFile } from "../../helpers/repo.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

const S = (name: string): string => `Scenario: ${name}`;
const SCR02A = "C5-SCR-02a broken scripts";
const SCR03A = "C5-SCR-03a selection cases";
const SCR04A = "C5-SCR-04a simulated errors";
const small = calls({ name: "classify", arguments: { size: "small", reason: "a single failing unit test" } });
const large = calls({ name: "classify", arguments: { size: "large", reason: "two modules fail" } });
const OK = { steps: [small] };

/** One scripted runtime; `runEntry(i, request)` runs a turn for a fresh Goal whose entry index is `i`. */
async function multi(entries: Json[], o: { phase?: "classify" | "dispatch"; script?: Json; startedBefore?: (goalId: string, turnId: string) => number | Promise<number>; target?: Json } = {}) {
  let n = 0;
  const index = new Map<string, number>();
  const sb = o.startedBefore;
  const turnIndex = createFakeTurnIndex({
    startedBefore: sb ? (goalId, _phase, turnId) => sb(goalId, turnId) : (goalId) => index.get(goalId) ?? 0,
    target: o.target,
  });
  const h = await createRuntime({
    script: o.script ?? script({ [o.phase ?? "classify"]: entries }),
    deps: { ...defaultDeps(), turnIndex },
  });
  const runEntry = (i: number, request: Json = {}): Promise<TurnRun> => {
    n += 1;
    const goal = c5id("g", 1 + n);
    index.set(goal, i);
    const before = h.rec.streams.length;
    return runTurn(h, aTurnRequest({ goal_id: goal, turn_id: c5id("turn", n), ...request })).then((run) => Object.assign(run, { requests: h.rec.streams.length - before }));
  };
  return { h, runEntry };
}

// ---------- C5-SCR-01a ----------
it(S("C5-SCR-01a scripted classify without any key"), async () => {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(process.env)) {
    if (/_API_KEY$/.test(k)) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  }
  onCleanup(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const secrets = createFakeSecrets(); // SecretProvider has no value for anything
  const run = await turn(script({ classify: entry([calls({ name: "classify", arguments: { size: "medium", reason: "not a valid size" } }), small]) }), { deps: { secrets } });
  expectDecision(run.result, "classify", { size: "small" });
  const first = run.events.find((e) => e.kind === "tool_returned");
  expect(first?.ok, "step 1 went through the strict validation path").toBe(false);
});

// ---------- C5-SCR-02a ----------
const JSON_PATH = /(\/|\b)phases(\/|\.|\[)/;
function expectCleanStderr(r: { stderr: string }, scratch: string[]): void {
  expect(hasAbsoluteFilePath(r.stderr), "no absolute path").toBe(false);
  expect(hasStack(r.stderr), "no stack").toBe(false);
  for (const p of scratch) expect(r.stderr, "not even the scratch path").not.toContain(p);
}

it(`${S(SCR02A)} [bad-error]`, async () => {
  const dir = tmpDir("scr02");
  const path = join(dir, "script.json");
  writeFileSync(path, JSON.stringify(script({ classify: [entry([attempts(fail("http_418"))])] })));
  const r = startHost(hostEnv({ scriptPath: path }));
  expect(r.code, r.stderr).toBe(78);
  expect(r.stderr).toContain("invalid script");
  expect(r.stderr, "the JSON path of the error").toMatch(JSON_PATH);
  expectCleanStderr(r, [path, dir]);
});

it(`${S(SCR02A)} [missing]`, async () => {
  const dir = tmpDir("scr02");
  const path = join(dir, "does-not-exist.json");
  const r = startHost(hostEnv({ scriptPath: path }));
  expect(r.code, r.stderr).toBe(78);
  expect(r.stderr).toContain("script unreadable");
  expectCleanStderr(r, [path, dir]);
});

it(`${S(SCR02A)} [lock-mismatch]`, async () => {
  const tree = treeCopy("lock-mismatch"); // started from the copy: its fixtures/ carry the seeded scenario
  seedFixture(tree, { name: "c5-probe", scenario: "c5-lock-mismatch", script: script({ classify: [decideEntry("classify")] }), tamper: "manifest" });
  const r = startHostIn(tree, hostEnv({ scriptPath: null }), 120_000); // no CIMEDIC_SCRIPT_PATH: scripts come from the trusted scenarios
  expect(r.code, r.stderr).toBe(78);
  expect(r.stderr).toContain("script manifest mismatch");
  expectCleanStderr(r, [tree]);
});

it(`${S(SCR02A)} [lock-bad-script]`, async () => {
  const tree = treeCopy("lock-bad-script");
  const scenario = "c5-lock-bad-script";
  seedFixture(tree, {
    name: "c5-probe",
    scenario,
    script: undefined as unknown as Json,
    scriptText: '{"script_version":1,"phases":{"classify":[{"steps":[{"attempts":[{"error":"http_418"}]}]}]}}',
    tamper: "script",
  });
  const r = startHostIn(tree, hostEnv({ scriptPath: null }), 120_000);
  expect(r.code, r.stderr).toBe(78);
  expect(r.stderr).toContain("invalid script");
  expect(r.stderr, "the scenario id").toContain(scenario);
  expectCleanStderr(r, [tree]);
});

// ---------- C5-SCR-03a ----------
it(`${S(SCR03A)} [crashed]`, async () => {
  const box = await multi([entry([small]), entry([large])], { startedBefore: () => 1 });
  expectDecision((await box.runEntry(1)).result, "classify", { size: "large" });
});

it(`${S(SCR03A)} [explicit]`, async () => {
  const first = entry([calls({ name: "dispatch", arguments: { objective: "first entry", scope_globs: ["src/**"] } })], 1);
  const second = entry([calls({ name: "dispatch", arguments: { objective: "second entry", scope_globs: ["src/**"] } })], 2);
  const box = await multi([first, second], { phase: "dispatch" });
  expectDecision((await box.runEntry(0, { phase: "dispatch" })).result, "dispatch", { objective: "first entry" });
  expectDecision((await box.runEntry(1, { phase: "dispatch", attempt: 2 })).result, "dispatch", { objective: "second entry" });
});

it(`${S(SCR03A)} [mismatch]`, async () => {
  const decision = calls({ name: "dispatch", arguments: { objective: "second entry", scope_globs: ["src/**"] } });
  const box = await multi([entry([decision], 2)], { phase: "dispatch" });
  expectFailed((await box.runEntry(0, { phase: "dispatch", attempt: 1 })).result, "llm_unavailable", "script_mismatch");
});

it(`${S(SCR03A)} [re-entry]`, async () => {
  const first = { steps: [calls({ name: "dispatch", arguments: { objective: "first entry of dispatch", scope_globs: ["src/**"] } })] };
  const second = { steps: [calls({ name: "dispatch", arguments: { objective: "second entry of dispatch", scope_globs: ["src/**"] } })] };
  const box = await multi([first, second], { phase: "dispatch" });
  expectDecision((await box.runEntry(0, { phase: "dispatch" })).result, "dispatch", { objective: "first entry of dispatch" });
  expectDecision((await box.runEntry(1, { phase: "dispatch" })).result, "dispatch", { objective: "second entry of dispatch" });
});

it(`${S(SCR03A)} [exhausted]`, async () => {
  const box = await multi([entry([small])]);
  expectFailed((await box.runEntry(0, { phase: "dispatch" })).result, "llm_unavailable", "script_exhausted");
});

it(`${S(SCR03A)} [two-processes]`, async () => {
  requireFile(ENTRY.reasoning); // both fresh processes load the same entry
  const scr = script({ classify: [entry([small]), entry([large])] });
  const outputs: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    const { result, run } = runInFreshProcess({ kind: "scripted-turn", script: scr, request: aTurnRequest(), startedBefore: 0 }, tmpDir(`proc-${i}`));
    expect(result, `process ${i + 1} produced a decision (exit ${run.code}): ${run.stderr.slice(0, 800)}`).toBeTruthy();
    outputs.push(jcs(result?.result?.decision));
  }
  expect(outputs[0]).toContain('"size":"small"');
  expect(outputs[1], "the two decisions' JCS bytes are identical").toBe(outputs[0]);
});

it(`${S(SCR03A)} [stale-turn]`, async () => {
  const T1 = c5id("turn", 71); // the 1st started
  const T2 = c5id("turn", 72); // the 2nd started, written while T1's read is delayed
  let releaseT1: () => void = () => undefined;
  const t2Written = new Promise<void>((r) => {
    releaseT1 = r;
  });
  const box = await multi([entry([small]), entry([large])], {
    startedBefore: (_goalId, turnId) => (turnId === T1 ? t2Written.then(() => 0) : 1),
  });
  const first = runTurn(box.h, aTurnRequest({ goal_id: c5id("g", 81), turn_id: T1 }));
  await waitFor(() => box.h.deps.turnIndex.calls.some((c) => c.method === "countTurnsStartedBefore" && c.args[2] === T1), 5000, "T1's index read");
  const second = runTurn(box.h, aTurnRequest({ goal_id: c5id("g", 82), turn_id: T2 }));
  await waitFor(() => box.h.deps.turnIndex.calls.some((c) => c.method === "countTurnsStartedBefore" && c.args[2] === T2), 5000, "T2's index read");
  releaseT1();
  expectDecision((await first).result, "classify", { size: "small" });
  expectDecision((await second).result, "classify", { size: "large" });
});

it(`${S(SCR03A)} [by-scenario]`, async () => {
  const tree = tmpDir("c5-by-scenario");
  mkdirSync(join(tree, "fixtures"), { recursive: true });
  seedFixture(tree, { name: "fx-x", scenario: "sx", script: script({ classify: [entry([small])] }) });
  seedFixture(tree, { name: "fx-y", scenario: "sy", script: script({ classify: [entry([large])] }) });
  const target = (fixtureName: string, scenario: string): Json => ({ fixture: fixtureName, scenario, origin: "fixture" });
  let current = target("fx-x", "sx");
  const h = await createRuntime({
    noScriptPath: true,
    deps: { ...defaultDeps(), lock: await trustedLockForTree(tree), turnIndex: createFakeTurnIndex({ target: () => current }) },
  });
  expectDecision((await runTurn(h, aTurnRequest())).result, "classify", { size: "small" });
  current = target("fx-y", "sy");
  expectDecision((await runTurn(h, aTurnRequest({ turn_id: c5id("turn", 2) }))).result, "classify", { size: "large" });
});

it(`${S(SCR03A)} [no-script]`, async () => {
  const tree = tmpDir("c5-no-script");
  mkdirSync(join(tree, "fixtures"), { recursive: true });
  seedFixture(tree, { name: "fx-x", scenario: "sx", script: script({ classify: [entry([small])] }) });
  const h = await createRuntime({
    noScriptPath: true,
    deps: { ...defaultDeps(), lock: await trustedLockForTree(tree), turnIndex: createFakeTurnIndex({ target: { fixture: "fx-n", scenario: "sn", origin: "fixture" } }) },
  });
  const run = await runTurn(h, aTurnRequest());
  expectFailed(run.result, "llm_unavailable", "script_exhausted");
  expect(h.rec.streams, "no request").toHaveLength(0);
});

// ---------- C5-SCR-04a ----------
it(`${S(SCR04A)} [all-fail]`, async () => {
  const box = await multi([{ steps: [attempts(fail("http_503"), fail("http_503"), fail("http_503"), fail("http_503"))] }, { steps: [attempts(fail("http_503"), reply(small))] }]);
  expectFailed((await box.runEntry(0)).result, "llm_unavailable", "retries_exhausted");
  const next = await box.runEntry(1);
  expectFailed(next.result, "llm_unavailable", "circuit_open"); // breaker +4: one more failure is the fifth
  expect(next.requests).toBe(1);
});

it(`${S(SCR04A)} [provider-down]`, async () => {
  const box = await multi([OK], { script: script({ classify: [OK] }, { provider_down: true }) });
  const first = await box.runEntry(0);
  expectFailed(first.result, "llm_unavailable", "retries_exhausted");
  expect(first.requests, "the first Goal fails after 4 attempts").toBe(4);
  const second = await box.runEntry(0);
  expectFailed(second.result, "llm_unavailable", "circuit_open");
  expect(second.requests, "the second Goal opens the breaker at its 1st attempt (cumulative 5)").toBe(1);
  const third = await box.runEntry(0);
  expectFailed(third.result, "llm_unavailable", "circuit_open");
  expect(third.requests, "the third Goal: faux 0 (PRD-S8b)").toBe(0);
});

it(`${S(SCR04A)} [delayed-fail]`, async () => {
  const run = await turn(script({ classify: [{ steps: [attempts(fail("http_503", { delay_ms: 2000, usage: usage(40, 0) }), { ...small, usage: usage(50, 5) })] }] }));
  expectDecision(run.result, "classify");
  expect(run.durationMs, "the failure only returns after 2 s").toBeGreaterThanOrEqual(2000);
  expect(run.result.usage, "usage counts the (40, 0) of the failure").toEqual({ input_tokens: 90, output_tokens: 5 });
});
