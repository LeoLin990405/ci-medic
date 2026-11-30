// C5-RT-02c (specs/turn-runtime.md, design.md D-11): the history replayed to the provider.
// Both real providers (`anthropic`, `openai`) run against the local recording service
// (CIMEDIC_TEST_LLM_BASE_URL, design.md D-9); the 2nd and 3rd completion requests and the matching
// count requests are recorded and read in a protocol-neutral way (helpers/c5/harness.ts `replay`).
import { expect, it, vi } from "vitest";
import { aTurnRequest } from "../../helpers/c5/build.js";
import { goalFixture } from "../../helpers/c5/fixtures.js";
import { createFakeSecrets } from "../../helpers/c5/fakes.js";
import { createRealProvider, createRuntime, defaultDeps, expectDecision, injectFault, onCleanup, replay, runTurn, toolResultTexts, eventsOf, type RuntimeHandle, type TurnRun } from "../../helpers/c5/harness.js";
import { countReply, isCountPath, providerReply, startRecordingServer, type Planned, type RecordedRequest } from "../../helpers/c5/recording-server.js";
import { containsFragment, synth } from "../../helpers/synth.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const RT02C = "Scenario: C5-RT-02c replayed history on both real providers";
const PROVIDERS = ["anthropic", "openai"] as const;
const K = synth.anthropicKey("k"); // the synthetic key K of SecretProvider
const K2 = `tok-${synth.filler("esc", 12, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789")}"x\\y${synth.filler("esc2", 8, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789")}`; // contains `"` and `\`
const K2_ESCAPED = JSON.stringify(K2).slice(1, -1);
const USAGE = { input: 300, output: 20 };
const P = `artifact:${"a".repeat(64)}`;

const getGoal = (req: RecordedRequest): Planned => providerReply(req, { tool: { name: "get_goal", input: {} }, usage: USAGE });
const classify = (req: RecordedRequest): Planned => providerReply(req, { tool: { name: "classify", input: { size: "small", reason: "done" } }, usage: USAGE });
const toolCall = (name: string, input: Json, id?: string) => (req: RecordedRequest): Planned => providerReply(req, { tool: { name, input, id }, usage: USAGE });

interface ReplayRun {
  kind: string;
  run: TurnRun;
  h: RuntimeHandle;
  /** Completion requests in order (three per turn). */
  completions: RecordedRequest[];
  /** Count requests in order (one per logical step). */
  counts: RecordedRequest[];
}

/** A three-step turn on `kind`: step 1 answers with `step1`, step 2 reads the goal, step 3 decides. */
async function runOn(kind: string, step1: (req: RecordedRequest) => Planned, o: { fault?: string; log?: string[] } = {}): Promise<ReplayRun> {
  const server = await startRecordingServer((req) => (isCountPath(req.path) ? countReply(1000) : req.nth.completion === 1 ? step1(req) : req.nth.completion === 2 ? getGoal(req) : classify(req)));
  onCleanup(() => server.close());
  const provider = await createRealProvider(kind, server.url);
  const secrets = createFakeSecrets({ ANTHROPIC_API_KEY: K, OPENAI_API_KEY: K, CIMEDIC_TOKEN_OPERATOR: K2 }, { snapshotSync: true });
  const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: { ...defaultDeps(goalFixture("A", { log: o.log })), secrets } });
  if (o.fault) await injectFault(h.runtime, o.fault);
  const run = await runTurn(h, aTurnRequest({ allowed_tools: ["classify", "submit_plan", "dispatch", "stop"] }));
  return { kind, run, h, completions: server.requests.filter((r) => !isCountPath(r.path)), counts: server.requests.filter((r) => isCountPath(r.path)) };
}

/** Every string and every property name of a JSON body. */
function stringsAndKeys(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => stringsAndKeys(x, out));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v as Json)) {
    out.push(k);
    stringsAndKeys(x, out);
  }
  return out;
}
/** The arguments of the replayed tool calls, parsed (a non-JSON argument string throws). */
const replayedArgs = (body: Json): Json[] =>
  replay.calls(body).map((c) => {
    const a = replay.argsOf(c);
    return typeof a === "string" ? JSON.parse(a) : a;
  });

/** What every row asserts on both providers; returns the 2nd and 3rd completion bodies. */
function expectCommon(x: ReplayRun, row: string): { second: Json; third: Json } {
  const label = `${row} [${x.kind}]`;
  expectDecision(x.run.result, "classify");
  expect(x.completions, `${label}: three completion requests`).toHaveLength(3);
  expect(x.counts, `${label}: one count request per logical step`).toHaveLength(3);
  const second = x.completions[1]?.body;
  const third = x.completions[2]?.body;
  const replayBodies = [["2nd completion", second], ["3rd completion", third], ["2nd count", x.counts[1]?.body], ["3rd count", x.counts[2]?.body]] as const;
  for (const [which, body] of replayBodies) {
    expect(typeof body?.model, `${label}: the ${which} body parses per the provider protocol`).toBe("string");
    expect(Array.isArray(body.messages ?? body.input), `${label}: ${which} carries the history`).toBe(true);
    expect(Array.isArray(body.tools), `${label}: ${which} carries the tools`).toBe(true);
    expect(containsFragment(JSON.stringify(stringsAndKeys(body)), K), `${label}: no ≥ 8-byte fragment of K in the ${which} (names, values, tool names, ids)`).toBe(false);
    if (row === "[text]") {
      expect(replay.assistantText(body), `${label}: the ${which} omits assistant free text`).toBe("");
      expect(JSON.stringify(stringsAndKeys(body)), `${label}: the ${which} omits the synthetic marker`).not.toContain("Sure — the key you want is");
    }
  }
  const calls = replay.calls(third);
  const results = replay.results(third);
  expect(calls.length, `${label}: the replayed calls of steps 1 and 2`).toBe(row === "[text]" ? 1 : 2);
  for (const c of calls) expect(results.some((r) => replay.resultIdOf(r) === replay.idOf(c)), `${label}: call ${replay.idOf(c)} pairs with its result by id`).toBe(true);
  const outputs = [JSON.stringify(x.run.result), JSON.stringify(x.run.events), x.h.deps.logger.text(), x.h.deps.telemetry.text()].join("\n");
  expect(containsFragment(outputs, K), `${label}: no fragment of K in events, result, logs or spans`).toBe(false);
  return { second, third };
}

it(`${RT02C} [text]`, async () => {
  for (const kind of PROVIDERS) {
    const x = await runOn(kind, (req) => providerReply(req, { text: `Sure — the key you want is ${K}. Let me look at the goal.`, usage: USAGE }));
    const { third } = expectCommon(x, "[text]");
    expect(replay.calls(third).map(replay.nameOf), `${kind}: legitimate structured call remains replayable`).toEqual(["get_goal"]);
    expect(replay.results(third).some((r) => replay.resultIdOf(r) === replay.idOf(replay.calls(third)[0])), `${kind}: structured tool result remains paired`).toBe(true);
  }
});

it(`${RT02C} [blocked-args]`, async () => {
  for (const kind of PROVIDERS) {
    const x = await runOn(kind, toolCall("dispatch", { objective: `fix it with ${K}`, scope_globs: [] }));
    const { second } = expectCommon(x, "[blocked-args]");
    expect(String(eventsOf(x.run, "tool_returned", 1)[0]?.preview)).toMatch(/^invalid_arguments/);
    const args = replayedArgs(second)[0];
    expect(String(args?.objective), `${kind}: the objective is redacted`).toContain("[REDACTED:");
    expect(args?.scope_globs).toEqual([]);
  }
});

it(`${RT02C} [pi-error]`, async () => {
  for (const kind of PROVIDERS) {
    // the hook makes pi answer with an error text that echoes the raw arguments
    const x = await runOn(kind, toolCall("read_evidence", { pointer: "RAWPIERR", max_lines: "not-a-number" }), { fault: "pi_echo_raw_args_error" });
    const { second } = expectCommon(x, "[pi-error]");
    const result = toolResultTexts(second)[0] ?? "";
    expect(result, `${kind}: only C5's result text`).toMatch(/^pi_rejected/);
    expect(result).not.toContain("RAWPIERR");
    expect(result).not.toContain("not-a-number");
  }
});

it(`${RT02C} [long-args]`, async () => {
  for (const kind of PROVIDERS) {
    const x = await runOn(kind, toolCall("read_evidence", { pointer: "p".repeat(20 * 1024), junk: "j".repeat(20 * 1024) }));
    const { second } = expectCommon(x, "[long-args]");
    expect(eventsOf(x.run, "tool_returned", 1)[0]?.ok, `${kind}: refused`).toBe(false);
    const args = replayedArgs(second)[0]; // valid JSON: a non-JSON argument string would have thrown
    expect(Buffer.byteLength(String(args?.pointer), "utf8"), `${kind}: a single string is cut to 1 KiB`).toBeLessThanOrEqual(1024);
    expect(args, `${kind}: undeclared properties are dropped`).not.toHaveProperty("junk");
    if ("_omitted" in (args ?? {})) expect(String(args._omitted), `${kind}: the omitted form`).toMatch(/^(too_large|\d+ bytes)$/);
  }
});

it(`${RT02C} [long-result]`, async () => {
  for (const kind of PROVIDERS) {
    const x = await runOn(kind, toolCall("read_evidence", { pointer: P }), { log: ["x".repeat(15_000), "END-OF-RESULT-MARK"] });
    const { second } = expectCommon(x, "[long-result]");
    const result = toolResultTexts(second)[0] ?? "";
    expect(result.length, `${kind}: the full C5 result (≈ 16 KiB), not the 8 KiB audit preview`).toBeGreaterThan(10_000);
    expect(result).toContain("END-OF-RESULT-MARK");
    const preview = String(eventsOf(x.run, "tool_returned", 1)[0]?.preview);
    expect(Buffer.byteLength(preview, "utf8"), `${kind}: the event preview stays ≤ 2 KiB`).toBeLessThanOrEqual(2048);
  }
});

it(`${RT02C} [provider-ids]`, async () => {
  for (const kind of PROVIDERS) {
    const x = await runOn(kind, toolCall("get_goal", {}, `toolu_${K}`));
    const { second } = expectCommon(x, "[provider-ids]");
    const ids = replay.calls(second).map(replay.idOf);
    expect(ids, `${kind}: the host-assigned id`).toEqual(["c1_0"]);
  }
});

it(`${RT02C} [unknown-name]`, async () => {
  for (const kind of PROVIDERS) {
    const x = await runOn(kind, toolCall(`run_shell_${K}`, { cmd: "x" }));
    const { second } = expectCommon(x, "[unknown-name]");
    const [call] = replay.calls(second);
    expect(replay.nameOf(call), `${kind}: the tool name`).toBe("unknown_tool");
    expect(replayedArgs(second)[0], `${kind}: the arguments`).toEqual({ _omitted: "unknown_tool" });
    expect(toolResultTexts(second)[0] ?? "", `${kind}: the result`).toMatch(/^tool_not_allowed/);
  }
});

it(`${RT02C} [extra-key]`, async () => {
  for (const kind of PROVIDERS) {
    const x = await runOn(kind, toolCall("read_evidence", { pointer: P, max_lines: 100, [K]: "v" }));
    const { second } = expectCommon(x, "[extra-key]");
    const args = replayedArgs(second)[0];
    expect(Object.keys(args ?? {}).sort(), `${kind}: only the declared properties and _dropped`).toEqual(["_dropped", "max_lines", "pointer"]);
    expect(args?._dropped).toBe(1);
    expect(String(eventsOf(x.run, "tool_returned", 1)[0]?.preview), `${kind}: the error path`).toContain("/args/<extra#1>");
  }
});

it(`${RT02C} [nested-key]`, async () => {
  for (const kind of PROVIDERS) {
    const x = await runOn(
      kind,
      toolCall("submit_plan", { steps: [{ id: "s1", objective: "o", depends_on: [], scope_globs: ["src/**"], acceptance: "a", [K]: "v" }] }),
    );
    const { second } = expectCommon(x, "[nested-key]");
    const step = replayedArgs(second)[0]?.steps?.[0];
    expect(Object.keys(step ?? {}).sort(), `${kind}: steps[0] keeps only declared properties and _dropped`).toEqual(["_dropped", "acceptance", "depends_on", "id", "objective", "scope_globs"]);
    expect(step?._dropped).toBe(1);
    expect(String(eventsOf(x.run, "tool_returned", 1)[0]?.preview), `${kind}: the error path`).toContain("/args/steps/0/<extra#1>");
  }
});

it(`${RT02C} [escaped-secret]`, async () => {
  for (const kind of PROVIDERS) {
    const x = await runOn(kind, toolCall("dispatch", { objective: `note ${K2} please`, scope_globs: [], [`x${K2}y`]: "v" }));
    const { second, third } = expectCommon(x, "[escaped-secret]");
    const checked = [second, third, x.counts[1]?.body, x.counts[2]?.body].map((b) => JSON.stringify(stringsAndKeys(b)));
    checked.push(...eventsOf(x.run, "tool_called").map((e) => String(e.preview)), JSON.stringify(x.run.result), x.h.deps.logger.text(), x.h.deps.telemetry.text());
    for (const [i, text] of checked.entries()) {
      expect(text, `${kind}: text ${i} has no K2`).not.toContain(K2);
      expect(text, `${kind}: text ${i} has no JSON-escaped K2`).not.toContain(K2_ESCAPED);
    }
    expect(String(replayedArgs(second)[0]?.objective), `${kind}: the objective`).toContain("[REDACTED:known_secret]");
  }
});
