// Harness for the C5 acceptance tests. It assembles the Reasoning runtime through the stable public
// entry `src/reasoning/index.ts` (design.md §7: `AgentRuntimeFactory` / `LLMProviderFactory` and the
// per-kind config), injects the fakes from fakes.ts, and collects everything a scenario asserts on:
// the TurnResult, the TurnEvents (with their `sink_signal`), what the LLM provider was asked to count
// and to send, GoalView calls, log records and spans.
//
// Where the specs leave a name or a shape open, the choice is made here, once, and listed as a
// QUESTION in docs/changes/c5-reasoning/reports/tester-T2-*.md.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { afterEach, expect, vi } from "vitest";
import { jcs } from "../jcs.js";
import { run, type RunResult } from "../proc.js";
import { REPO_ROOT, repoPath } from "../repo.js";
import { ENTRY, reasoningModule, reasoningTesting } from "./entries.js";
import { aTurnRequest } from "./build.js";
import { writeScriptFile } from "./script.js";
import {
  createFakeClock,
  createFakeGoalView,
  createFakePrompts,
  createFakeSecrets,
  createFakeTurnIndex,
  createRecordingLogger,
  createRecordingTelemetry,
  type FakeClock,
  type FakeGoalView,
  type FakeLogger,
  type FakePrompts,
  type FakeSecrets,
  type FakeTelemetry,
  type FakeTurnIndex,
  type GoalViewData,
} from "./fakes.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

// ---------- per-test cleanup ----------
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // best effort: a failing dispose must not hide the test's own failure
    }
  }
  vi.unstubAllEnvs();
});
export function onCleanup(fn: () => unknown): void {
  cleanups.push(fn);
}
/** A fresh directory under os.tmpdir(), removed after the test. Tests never write inside the repository. */
export function tmpDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `c5-${label}-`));
  onCleanup(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------- uniform collection for C5-RT-01c ----------
export const COLLECT_ENV = "C5_COLLECT_DIR";
let collected = 0;
/** When C5_COLLECT_DIR is set (the nested run of C5-RT-01c), appends one result and its events. */
function recordForValidation(label: string, result: unknown, events: unknown[]): void {
  const dir = process.env[COLLECT_ENV];
  if (!dir) return;
  collected += 1;
  try {
    appendFileSync(join(dir, `${process.pid}-${collected}.json`), `${JSON.stringify({ label, result, events })}\n`);
  } catch {
    // collection is best effort; C5-RT-01c reports what it found
  }
}
/** Reads everything the nested run collected. */
export function readCollected(dir: string): Array<{ label: string; result: Json; events: Json[] }> {
  const out: Array<{ label: string; result: Json; events: Json[] }> = [];
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir).filter((x) => /^\d+-\d+\.json$/.test(x)).sort()) {
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (line.trim()) out.push(JSON.parse(line) as { label: string; result: Json; events: Json[] });
    }
  }
  return out;
}

// ---------- dependencies (design.md §7 config) ----------
export interface RuntimeDeps {
  goalView: FakeGoalView;
  secrets: FakeSecrets;
  clock: FakeClock;
  logger: FakeLogger;
  telemetry: FakeTelemetry;
  turnIndex: FakeTurnIndex;
  lock: unknown;
  /** A shared BreakerRegistry (C5-LLM-02d); `undefined` = let the factory use its own. */
  breakers: unknown;
}

export function defaultDeps(goalData?: Partial<GoalViewData> | Array<Partial<GoalViewData>>): RuntimeDeps {
  const first = Array.isArray(goalData) ? goalData[0] : goalData;
  const goalView = createFakeGoalView(first ?? {});
  for (const d of Array.isArray(goalData) ? goalData.slice(1) : []) goalView.addGoal(d as GoalViewData);
  return {
    goalView,
    secrets: createFakeSecrets(),
    clock: createFakeClock(),
    logger: createRecordingLogger(),
    telemetry: createRecordingTelemetry(),
    turnIndex: createFakeTurnIndex(),
    lock: undefined,
    breakers: undefined,
  };
}

/** The scripted provider's budget parameters of design.md §7 / D-10. */
export const BUDGET = { maxOutput: 2048, marginPct: 10, marginAbs: 512, guard: 2048, minMaxTokens: 256 } as const;
export const reservedOf = (count: number): number => count + Math.max(BUDGET.marginAbs, Math.ceil((count * BUDGET.marginPct) / 100));
export const maxTokensFor = (band: number, counted: number, reserved: number, maxOutput = BUDGET.maxOutput): number => Math.min(maxOutput, band - counted - reserved);
/** The scripted count: UTF-8 bytes of the payload's JCS form (design.md D-10). */
export const scriptedCount = (payload: unknown): number => Buffer.byteLength(jcs(payload), "utf8");

export interface ProviderRecording {
  /** Payloads handed to `countInputTokens` (one per logical step; retries reuse the count). */
  counts: Json[];
  /** Payloads handed to `stream`: one per request attempt actually sent to the provider. */
  streams: Json[];
}

function snap(p: unknown): Json {
  try {
    return structuredClone(p);
  } catch {
    return JSON.parse(JSON.stringify(p, (_k, v) => (typeof v === "function" ? "[function]" : v))) as Json;
  }
}

/** Wraps an LLMProvider so that tests see every counted and every sent payload. */
export function recordingProvider(inner: Json, rec: ProviderRecording): Json {
  // Keep the provider's public metadata and deferred-gate capability visible to the wrapper.
  // Provider metadata is needed before the first credential lookup; `onMeta` is delivered only
  // when countInputTokens is called, which is too late for the initial auth snapshot.
  return new Proxy(inner, {
    get(target, property) {
      if (property === "countInputTokens") {
        return async (...args: unknown[]) => {
          rec.counts.push(snap(args[0]));
          return target.countInputTokens(...args);
        };
      }
      if (property === "stream") {
        return (...args: unknown[]) => {
          rec.streams.push(snap(args[0]));
          return target.stream(...args);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function construct(C: Json): unknown {
  try {
    return new C();
  } catch {
    return C();
  }
}
/**
 * One `BreakerRegistry` per test (design.md §7 names the type as a config field; the constructor's
 * export name is a QUESTION). `undefined` leaves the default to the factory.
 */
export function makeBreakers(mod: Record<string, unknown>, factory: Json): unknown {
  if (mod.BreakerRegistry !== undefined) return construct(mod.BreakerRegistry);
  if (typeof mod.createBreakerRegistry === "function") return mod.createBreakerRegistry();
  if (typeof factory?.createBreakerRegistry === "function") return factory.createBreakerRegistry();
  if (factory?.BreakerRegistry !== undefined) return construct(factory.BreakerRegistry);
  return undefined;
}

export interface RuntimeOptions {
  kind?: "scripted" | "pi";
  /** The script.v1 value; written to a temporary file and passed as `script_path`. */
  script?: Json;
  scriptPath?: string;
  /** No `script_path`: the entry is selected by scenario (C5-SCR-03a [by-scenario], [no-script]). */
  noScriptPath?: boolean;
  /** An LLMProvider for the `pi` kind. */
  provider?: unknown;
  deps?: Partial<RuntimeDeps>;
  /** Extra / overriding fields of the runtime factory config. */
  config?: Json;
  /** Fields of `LLMProviderFactory.create("scripted", …)`. */
  providerConfig?: Json;
}

export interface RuntimeHandle {
  kind: "scripted" | "pi";
  runtime: Json;
  deps: RuntimeDeps;
  rec: ProviderRecording;
  scriptPath?: string;
  dispose(): Promise<void>;
}

/** Creates and starts a runtime through the public factories and records cleanup. */
export async function createRuntime(o: RuntimeOptions = {}): Promise<RuntimeHandle> {
  const mod = await reasoningModule();
  const need = (n: string): Json => {
    if (mod[n] === undefined) throw new Error(`missing export ${n} (${ENTRY.reasoning})`);
    return mod[n] as Json;
  };
  const AgentRuntimeFactory = need("AgentRuntimeFactory");
  const LLMProviderFactory = need("LLMProviderFactory");
  const kind = o.kind ?? "scripted";
  const deps: RuntimeDeps = { ...defaultDeps(), ...(o.deps ?? {}) };
  const breakers = deps.breakers === undefined ? makeBreakers(mod, AgentRuntimeFactory) : deps.breakers;
  deps.breakers = breakers;

  const rec: ProviderRecording = { counts: [], streams: [] };
  let providerHandle: Json | undefined;
  let provider = o.provider;
  if (provider === undefined) {
    providerHandle = LLMProviderFactory.create("scripted", {
      max_output_tokens: BUDGET.maxOutput,
      margin_pct: BUDGET.marginPct,
      margin_abs: BUDGET.marginAbs,
      guard_tokens: BUDGET.guard,
      ...(o.providerConfig ?? {}),
    });
    if (typeof providerHandle?.start === "function") await providerHandle.start();
    provider = providerHandle?.provider ?? providerHandle;
  }
  const dir = tmpDir("runtime");
  const scriptPath = o.scriptPath ?? (o.script === undefined ? undefined : writeScriptFile(dir, o.script));
  const config: Json = {
    provider: recordingProvider(provider as Json, rec),
    goalView: deps.goalView,
    clock: deps.clock,
    secrets: deps.secrets,
    logger: deps.logger,
    telemetry: deps.telemetry,
    max_steps: 8,
    max_attempts: 16,
    event_timeout_ms: 2000,
    ...(breakers === undefined ? {} : { breakers }),
    ...(kind === "scripted" ? { turnIndex: deps.turnIndex, trusted_lock: deps.lock } : {}),
    ...(kind === "scripted" && !o.noScriptPath ? { script_path: scriptPath } : {}),
    ...(o.config ?? {}),
  };
  const handle = AgentRuntimeFactory.create(kind, config) as { runtime: Json; start: () => Promise<void>; dispose?: () => Promise<void> };
  const h: RuntimeHandle = {
    kind,
    runtime: handle.runtime,
    deps,
    rec,
    scriptPath,
    dispose: async () => {
      try {
        await handle.dispose?.();
      } finally {
        await providerHandle?.dispose?.();
      }
    },
  };
  onCleanup(() => h.dispose());
  await handle.start();
  return h;
}

// ---------- real providers through the recording service ----------
export interface ProviderHandle {
  kind: "anthropic" | "openai";
  handle: Json;
  provider: unknown;
  dispose(): Promise<void>;
}

/**
 * `LLMProviderFactory.create(kind, …)` aimed at the local recording service: `base_url` in the
 * config (design.md §7, "仅 test") and `CIMEDIC_TEST_LLM_BASE_URL` in the environment (design.md D-9).
 */
export async function createRealProvider(kind: "anthropic" | "openai", baseUrl: string, providerConfig: Json = {}): Promise<ProviderHandle> {
  const mod = await reasoningModule();
  if (mod.LLMProviderFactory === undefined) throw new Error(`missing export LLMProviderFactory (${ENTRY.reasoning})`);
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("CIMEDIC_TEST_LLM_BASE_URL", baseUrl);
  const handle = (mod.LLMProviderFactory as Json).create(kind, {
    model: "c5-model",
    max_output_tokens: BUDGET.maxOutput,
    margin_pct: BUDGET.marginPct,
    margin_abs: BUDGET.marginAbs,
    guard_tokens: BUDGET.guard,
    count_timeout_ms: 5000,
    attempt_timeout_ms: 60_000,
    base_url: baseUrl,
    ...providerConfig,
  }) as Json;
  const p: ProviderHandle = {
    kind,
    handle,
    provider: handle?.provider ?? handle,
    dispose: async () => handle?.dispose?.(),
  };
  onCleanup(() => p.dispose());
  if (typeof handle?.start === "function") await handle.start();
  return p;
}

// ---------- running a turn ----------
export interface SinkCall {
  event: Json;
  sinkSignal: AbortSignal;
  /** Monotonic ms (since the process started) when `onEvent` returned or threw. */
  settledAt?: number;
  error?: unknown;
}
export interface TurnRun {
  result: Json;
  events: Json[];
  sinks: SinkCall[];
  durationMs: number;
  h: Pick<RuntimeHandle, "rec">;
}

export interface RunOptions {
  signal?: AbortSignal;
  /** Called after the event was recorded; may abort through `signal`. */
  onEvent?: (e: Json, sink: AbortSignal) => void | Promise<void>;
}

/** `runTurn(request, {signal, onEvent})` with recording `onEvent`; a rejection is reported as such. */
export async function runTurn(h: Pick<RuntimeHandle, "runtime" | "rec">, request: Json, o: RunOptions = {}): Promise<TurnRun> {
  const events: Json[] = [];
  const sinks: SinkCall[] = [];
  const controller = new AbortController();
  const signal = o.signal ?? controller.signal;
  const t0 = performance.now();
  let result: Json;
  try {
    result = (await h.runtime.runTurn(request, {
      signal,
      onEvent: async (e: Json, sink: AbortSignal) => {
        const call: SinkCall = { event: e, sinkSignal: sink };
        sinks.push(call);
        events.push(e);
        try {
          await o.onEvent?.(e, sink);
        } catch (err) {
          call.error = err;
          throw err;
        } finally {
          call.settledAt = performance.now();
        }
      },
    })) as Json;
  } catch (err) {
    throw new Error(`runTurn rejected (it SHALL always resolve): ${String((err as Error)?.stack ?? err)}`, { cause: err });
  }
  const turn: TurnRun = { result, events, sinks, durationMs: performance.now() - t0, h: { rec: h.rec } };
  let label = "";
  try {
    label = String(expect.getState().currentTestName ?? "");
  } catch {
    label = "";
  }
  recordForValidation(label, result, events);
  return turn;
}

// ---------- looking at results, events and payloads ----------
export function expectDecision(r: Json, tool: string, args?: Json): void {
  expect(r, "TurnResult").toMatchObject({ kind: "decision" });
  expect(r.decision, "decision.tool").toMatchObject({ tool });
  if (args !== undefined) expect(r.decision.args, "decision.args").toMatchObject(args);
  expect(r.usage, "usage").toEqual({ input_tokens: expect.any(Number), output_tokens: expect.any(Number) });
}
export function expectFailed(r: Json, failure: string, detail?: string): void {
  expect(r, "TurnResult").toMatchObject({ kind: "failed", failure, ...(detail === undefined ? {} : { detail }) });
  expect(r, "a failed turn carries no decision").not.toHaveProperty("decision");
}
export function expectAborted(r: Json, abort_reason: string): void {
  expect(r, "TurnResult").toMatchObject({ kind: "aborted", abort_reason });
  expect(r, "an aborted turn carries no decision").not.toHaveProperty("decision");
}

export const eventsOf = (run: TurnRun, kind: "tool_called" | "tool_returned", step?: number): Json[] =>
  run.events.filter((e) => e?.kind === kind && (step === undefined || e.step === step));
export const previews = (events: Json[]): string[] => events.map((e) => String(e?.preview));
/** The `tool_called` previews of every call of `tool`, in order. */
export const calledPreviews = (run: TurnRun, tool?: string): string[] => eventsOf(run, "tool_called").filter((e) => tool === undefined || e.tool === tool).map((e) => String(e.preview));

/** Text of a string / content-parts value whatever the provider's message shape. */
export function textOf(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map(textOf).join("");
  if (c && typeof c === "object") {
    const o = c as Json;
    if (typeof o.text === "string") return o.text;
    if ("content" in o) return textOf(o.content);
    if ("value" in o) return textOf(o.value);
  }
  return "";
}
/** Every string in a JSON value (object keys are not included). */
export function allStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) allStrings(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v as Json)) allStrings(x, out);
  return out;
}
/** The advertised tool names of a request payload, sorted and de-duplicated. */
export function toolNames(payload: Json): string[] {
  const names: string[] = [];
  const visit = (t: unknown) => {
    if (typeof t === "string") names.push(t);
    else if (t && typeof t === "object") {
      const o = t as Json;
      if (typeof o.name === "string") names.push(o.name);
      else if (o.function && typeof o.function.name === "string") names.push(o.function.name);
    }
  };
  const tools = payload?.tools;
  if (Array.isArray(tools)) tools.forEach(visit);
  else if (tools && typeof tools === "object") Object.values(tools).forEach(visit);
  return [...new Set(names)].sort();
}
/** The text of the first user message (the built context's `user`). */
export function firstUserText(payload: Json): string {
  const m: Json | undefined = (payload?.messages ?? []).find((x: Json) => x?.role === "user");
  return m ? textOf(m.content ?? m) : "";
}
/** Every object node of a JSON value, in document order. */
export function nodes(v: unknown, out: Json[] = []): Json[] {
  if (Array.isArray(v)) v.forEach((x) => nodes(x, out));
  else if (v && typeof v === "object") {
    out.push(v);
    Object.values(v as Json).forEach((x) => nodes(x, out));
  }
  return out;
}
/** Replay-form helpers that read request bodies of either provider protocol (Anthropic Messages, OpenAI chat / Responses). */
export const replay = {
  isCall: (o: Json): boolean =>
    o.type === "tool_use" ||
    o.type === "tool_call" ||
    o.type === "toolCall" ||
    o.type === "function_call" ||
    (o.type === "function" && typeof o.id === "string" && typeof o.function?.name === "string"), // OpenAI chat tool_calls (not a tool definition)
  calls: (body: Json): Json[] => nodes(body).filter((o) => replay.isCall(o)),
  idOf: (o: Json): string => String(o.id ?? o.call_id ?? ""),
  nameOf: (o: Json): string => String(o.name ?? o.function?.name ?? ""),
  argsOf: (o: Json): unknown => o.arguments ?? o.input ?? o.function?.arguments ?? undefined,
  isResult: (o: Json): boolean =>
    o.type === "tool_result" || o.type === "function_call_output" || (typeof o.role === "string" && o.role.toLowerCase().startsWith("tool")),
  results: (body: Json): Json[] => nodes(body).filter((o) => replay.isResult(o)),
  resultIdOf: (o: Json): string => String(o.tool_use_id ?? o.tool_call_id ?? o.toolCallId ?? o.call_id ?? ""),
  assistantText: (body: Json): string =>
    nodes(body)
      .filter((o) => o.role === "assistant")
      .map((o) => textOf(o.content ?? o))
      .join("\n"),
};
/** The tool-result texts of a request payload's replayed history, in order. */
export function toolResultTexts(payload: Json): string[] {
  return replay.results(payload).map((m) => textOf(m.content ?? m.output ?? m.text ?? m));
}
/** The tool-result messages of a request payload, in order (with their error flag when there is one). */
export function toolResultMessages(payload: Json): Json[] {
  return replay.results(payload);
}
export const isErrorResult = (m: Json): boolean => m?.isError === true || m?.is_error === true || m?.error === true;

// ---------- fresh processes (C5-CTX-06a, C5-SCR-03a [two-processes]) ----------
const CHILD_JOB_ENV = "C5_CHILD_JOB_DIR";

/**
 * Runs one job (see child-job.ts) in a fresh Node process — a separate vitest instance whose root is
 * a temporary directory — and returns what it wrote to `output.json`.
 */
export function runInFreshProcess(job: Json, dir: string, timeoutMs = 180_000): { result: Json | undefined; run: RunResult } {
  if (!existsSync(join(dir, "node_modules")) && existsSync(join(REPO_ROOT, "node_modules"))) {
    symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"), "dir");
  }
  writeFileSync(join(dir, "job.json"), JSON.stringify(job));
  writeFileSync(
    join(dir, "case.test.ts"),
    `import { it } from "vitest";\nimport { runChildJob } from ${JSON.stringify(pathToFileURL(repoPath("tests/helpers/c5/child-job.ts")).href)};\n` +
      'it("child job", async () => { await runChildJob(); }, 170000);\n',
  );
  writeFileSync(
    join(dir, "launch.mjs"),
    'import { startVitest } from "vitest/node";\nconst ctx = await startVitest("test", [], { root: process.argv[2], watch: false, config: false, reporters: ["default"], include: ["*.test.ts"] });\nawait ctx?.close();\n',
  );
  const proc = run(process.execPath, [join(dir, "launch.mjs"), dir], { cwd: dir, env: { ...process.env, [CHILD_JOB_ENV]: dir }, timeoutMs });
  let result: Json | undefined;
  const out = join(dir, "output.json");
  if (existsSync(out)) result = JSON.parse(readFileSync(out, "utf8")) as Json;
  return { result, run: proc };
}

/** The nested acceptance run of C5-RT-01c: every C5 case except the collecting one, with collection on. */
export function runAcceptanceWithCollection(dir: string, timeoutMs: number): RunResult {
  mkdirSync(dir, { recursive: true });
  const self = "tests/acceptance/c5/rt-01c.test.ts";
  return run(
    process.execPath,
    [join(REPO_ROOT, "node_modules/vitest/vitest.mjs"), "run", "tests/acceptance/c5", "--exclude", self, "--reporter=json", `--outputFile=${join(dir, "nested-report.json")}`],
    { cwd: REPO_ROOT, env: { ...process.env, [COLLECT_ENV]: dir }, timeoutMs },
  );
}

/** Builds a ContextBuilder with the fake ports and returns `build(args, signal)`. */
export async function contextBuilder(deps: { goalView: FakeGoalView; secrets?: FakeSecrets; prompts?: FakePrompts; logger?: FakeLogger }): Promise<Json> {
  const mod = await reasoningModule();
  if (mod.ContextBuilder === undefined) throw new Error(`missing export ContextBuilder (${ENTRY.reasoning})`);
  const d = defaultDeps();
  return new (mod.ContextBuilder as new (x: Json) => Json)({
    goalView: deps.goalView,
    secrets: deps.secrets ?? d.secrets,
    prompts: deps.prompts ?? createFakePrompts(),
    logger: deps.logger ?? d.logger,
  });
}
export const buildArgs = (o: Json = {}): Json => ({
  tenant_id: o.tenant_id ?? "default",
  goal_id: o.goal_id ?? "g_x",
  phase: o.phase ?? "dispatch",
  attempt: o.attempt ?? 1,
  awaiting_seq: o.awaiting_seq ?? 1,
  allowed_tools: o.allowed_tools ?? ["dispatch", "stop"],
});
export async function build(builder: Json, args: Json): Promise<Json> {
  return (await builder.build(args, new AbortController().signal)) as Json;
}

export const rel = (p: string): string => p.slice(dirname(REPO_ROOT).length + 1);

// ---------- conveniences ----------
export const sleep = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));
export async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 5000, what = "condition"): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    if (await cond()) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}
/** The text of the last message of a request payload (host reminders are appended at the end). */
export function lastMessageText(payload: Json): string {
  const ms: Json[] = payload?.messages ?? [];
  return ms.length ? textOf(ms[ms.length - 1]) : "";
}
/** `src/reasoning/testing.ts`: `injectFault(runtime, fault)` (design.md §7). */
export async function injectFault(runtime: unknown, fault: string): Promise<void> {
  const fn = await reasoningTesting("injectFault");
  await fn(runtime, fault);
}

export interface TurnOptions {
  request?: Json;
  deps?: Partial<RuntimeDeps>;
  config?: Json;
  providerConfig?: Json;
  /** A fault injected through `src/reasoning/testing.ts` before the turn. */
  fault?: string;
  noScriptPath?: boolean;
}
/** A `scripted` runtime for `scr`, one turn with a default TurnRequest; the handle is kept on the run. */
export async function turn(scr: Json, o: TurnOptions = {}): Promise<TurnRun & { h: RuntimeHandle }> {
  const h = await createRuntime({ script: scr, deps: o.deps, config: o.config, noScriptPath: o.noScriptPath, providerConfig: o.providerConfig });
  if (o.fault) await injectFault(h.runtime, o.fault);
  const run = await runTurn(h, aTurnRequest(o.request ?? {}));
  return Object.assign(run, { h });
}
