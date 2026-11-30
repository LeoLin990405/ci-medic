// C5-ACL-01, C5-FAC-01, C5-GRD-01 (specs/turn-runtime.md).
// SUT entries: src/reasoning/index.ts, src/main.ts (`npm start`), the TypeScript compiler API
// (C5-ACL-01a) and the local recording service for the in-flight `dispose` rows.
import { writeFileSync } from "node:fs";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { aTurnRequest, c5id } from "../../helpers/c5/build.js";
import { attempts, call, calls, decideEntry, entry, fail, script } from "../../helpers/c5/script.js";
import { goalFixture } from "../../helpers/c5/fixtures.js";
import { createFakeSecrets, createFakeTurnIndex } from "../../helpers/c5/fakes.js";
import {
  createRealProvider,
  createRuntime,
  defaultDeps,
  eventsOf,
  expectAborted,
  expectDecision,
  expectFailed,
  makeBreakers,
  onCleanup,
  runTurn,
  tmpDir,
  toolNames,
  turn,
  waitFor,
} from "../../helpers/c5/harness.js";
import { ENTRY, reasoning, reasoningModule, requireHost } from "../../helpers/c5/entries.js";
import { hasAbsoluteFilePath, hasStack, hostEnv, leaksPath, startHost } from "../../helpers/c5/startup.js";
import { countReply, isCountPath, providerReply, startRecordingServer } from "../../helpers/c5/recording-server.js";
import { repoPath, requireFile } from "../../helpers/repo.js";
import { synth } from "../../helpers/synth.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const S = (name: string): string => `Scenario: ${name}`;
const FAC01A = "C5-FAC-01a AgentRuntimeFactory contract";
const GRD01B = "C5-GRD-01b previews are stable and discriminating";
const small = calls({ name: "classify", arguments: { size: "small", reason: "a single failing unit test" } });
const providerSecrets = () => createFakeSecrets({ ANTHROPIC_API_KEY: synth.anthropicKey("factory-wire") }, { snapshotSync: true });

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return `${err.code ?? ""} ${err.message ?? ""}`;
  }
  return "(no error)";
}
async function rejection(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return `${err.code ?? ""} ${err.message ?? ""}`;
  }
  return "(no error)";
}

/** Counts file-system and network calls made through the built-in modules while active (C1's factory row `no-io`). */
function watchIo() {
  const targets: Array<[Any, string[]]> = [
    [fs, ["readFileSync", "readFile", "writeFileSync", "writeFile", "openSync", "open", "existsSync", "statSync", "stat", "readdirSync", "readdir", "createReadStream", "createWriteStream", "mkdirSync"]],
    [fsp, ["readFile", "writeFile", "open", "stat", "readdir", "mkdir"]],
    [net, ["connect", "createConnection", "createServer"]],
    [http, ["request", "get", "createServer"]],
    [https, ["request", "get"]],
    [dns, ["lookup", "resolve"]],
    [cp, ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]],
    [globalThis, ["fetch"]],
  ];
  const spies = targets.flatMap(([obj, names]) => names.filter((n) => typeof obj[n] === "function").map((n) => vi.spyOn(obj, n)));
  syncBuiltinESMExports();
  return {
    calls: () => spies.reduce((sum, s) => sum + s.mock.calls.length, 0),
    restore: () => {
      for (const s of spies) s.mockRestore();
      syncBuiltinESMExports();
    },
  };
}

// ---------- C5-ACL-01a ----------
async function typescript(): Promise<Any> {
  try {
    const mod = (await import("typescript")) as Any;
    return mod.default ?? mod;
  } catch {
    throw new Error("missing module typescript (C1 product dependency)");
  }
}

/** Source files of every type symbol reachable from `type` (bounded walk). */
function referencedFiles(ts: Any, checker: Any, type: Any, out = new Set<string>(), seen = new Set<Any>(), seenTypes = new Set<Any>(), depth = 0): Set<string> {
  if (!type || depth > 8 || seenTypes.has(type)) return out;
  seenTypes.add(type);
  const mark = (s: Any): void => {
    if (!s) return;
    let target = s;
    if (s.flags & ts.SymbolFlags.Alias) {
      try {
        target = checker.getAliasedSymbol(s);
      } catch {
        target = s;
      }
    }
    if (seen.has(target)) return;
    seen.add(target);
    for (const d of target.declarations ?? []) out.add(d.getSourceFile().fileName);
  };
  mark(type.symbol);
  mark(type.aliasSymbol);
  for (const t of type.types ?? []) referencedFiles(ts, checker, t, out, seen, seenTypes, depth + 1);
  for (const p of type.getProperties?.() ?? []) {
    mark(p);
    if (p.valueDeclaration) referencedFiles(ts, checker, checker.getTypeOfSymbolAtLocation(p, p.valueDeclaration), out, seen, seenTypes, depth + 1);
  }
  for (const sig of [...type.getCallSignatures(), ...type.getConstructSignatures()]) {
    for (const p of sig.getParameters()) {
      mark(p);
      if (p.valueDeclaration) referencedFiles(ts, checker, checker.getTypeOfSymbolAtLocation(p, p.valueDeclaration), out, seen, seenTypes, depth + 1);
    }
    referencedFiles(ts, checker, sig.getReturnType(), out, seen, seenTypes, depth + 1);
  }
  for (const ta of type.typeArguments ?? []) referencedFiles(ts, checker, ta, out, seen, seenTypes, depth + 1);
  return out;
}

it(S("C5-ACL-01a public entry exposes no pi type"), async () => {
  requireFile(ENTRY.reasoning);
  const ts = await typescript();
  const root = repoPath(ENTRY.reasoning);
  const program = ts.createProgram(
    [root],
    {
      strict: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      declaration: true,
      emitDeclarationOnly: true,
      outDir: tmpDir("dts"),
      skipLibCheck: true,
      esModuleInterop: true,
      noEmitOnError: false,
    },
  );
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(root);
  const moduleSymbol = checker.getSymbolAtLocation(source);
  const exported: Any[] = checker.getExportsOfModule(moduleSymbol);
  const names = exported.map((e) => e.getName());
  for (const required of ["AgentRuntimeFactory", "LLMProviderFactory", "createStoreGoalView", "ContextBuilder", "READ_ONLY_TOOL_NAMES"]) {
    expect(names, `index.ts exports ${required}`).toContain(required);
  }
  const packages = new Set<string>();
  for (const sym of exported) {
    const target = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
    const decl = target.valueDeclaration ?? target.declarations?.[0];
    const type = decl ? checker.getTypeOfSymbolAtLocation(target, decl) : checker.getDeclaredTypeOfSymbol(target);
    for (const file of referencedFiles(ts, checker, type)) {
      const m = /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(file);
      if (m) packages.add(m[1] as string);
    }
  }
  expect([...packages].filter((p) => p.startsWith("@earendil-works/")), "no exported type originates from @earendil-works/*").toEqual([]);
  expect(source.text.includes("@earendil-works/"), "index.ts imports nothing from pi").toBe(false);
  const tools = await reasoning("READ_ONLY_TOOL_NAMES");
  expect([...tools]).toEqual(["get_goal", "list_tasks", "get_task_result", "read_evidence"]);
});

// ---------- C5-FAC-01a ----------
const omit = (o: Any, keys: string[]): Any => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

async function factories(): Promise<{ mod: Record<string, Any>; AgentRuntimeFactory: Any; LLMProviderFactory: Any }> {
  const mod = await reasoningModule();
  for (const n of ["AgentRuntimeFactory", "LLMProviderFactory"]) if (mod[n] === undefined) throw new Error(`missing export ${n} (${ENTRY.reasoning})`);
  return { mod, AgentRuntimeFactory: mod.AgentRuntimeFactory as Any, LLMProviderFactory: mod.LLMProviderFactory as Any };
}

/** Example configs per design.md §7; the script path is only read by `start()`. */
async function exampleRuntimeConfigs(): Promise<Record<string, { config: Any; scriptPath?: string; providerHandle: Any }>> {
  const { mod, AgentRuntimeFactory, LLMProviderFactory } = await factories();
  const deps = defaultDeps(goalFixture("A"));
  const providerHandle = LLMProviderFactory.create("scripted", { max_output_tokens: 2048, margin_pct: 10, margin_abs: 512, guard_tokens: 2048 });
  if (typeof providerHandle?.start === "function") await providerHandle.start();
  onCleanup(() => providerHandle?.dispose?.());
  const breakers = makeBreakers(mod, AgentRuntimeFactory);
  const base = {
    provider: providerHandle?.provider ?? providerHandle,
    goalView: deps.goalView,
    clock: deps.clock,
    secrets: deps.secrets,
    logger: deps.logger,
    ...(breakers === undefined ? {} : { breakers }),
    max_steps: 8,
    max_attempts: 16,
    event_timeout_ms: 2000,
  };
  const scriptPath = join(tmpDir("fac"), "script.json");
  writeFileSync(scriptPath, JSON.stringify(script({ classify: [decideEntry("classify")] })));
  return {
    pi: { config: { ...base }, providerHandle },
    scripted: { config: { ...base, script_path: scriptPath, trusted_lock: deps.lock, turnIndex: deps.turnIndex }, scriptPath, providerHandle },
    fake: { config: { results: [{ kind: "aborted", abort_reason: "kill", usage: { input_tokens: 0, output_tokens: 0 } }] }, providerHandle },
  };
}
/** A JSON path into the script such as `/phases/classify/0/steps/0/attempts/0/error` (or its bracket form). */
const JSON_PATH = /(\/|\b)phases(\/|\.|\[)/;

it(`${S(FAC01A)} [each-kind]`, async () => {
  const { AgentRuntimeFactory } = await factories();
  const examples = await exampleRuntimeConfigs();
  vi.stubEnv("NODE_ENV", "test");
  const io = watchIo();
  const made: Record<string, Any> = {};
  try {
    for (const kind of ["pi", "scripted", "fake"]) made[kind] = AgentRuntimeFactory.create(kind, examples[kind]?.config);
    expect(io.calls(), "file-system and network calls during create()").toBe(0);
  } finally {
    io.restore();
  }
  for (const kind of ["pi", "scripted", "fake"]) {
    expect(typeof made[kind]?.runtime?.runTurn, `${kind}: an AgentRuntime`).toBe("function");
    await made[kind].start();
    await made[kind].dispose?.();
  }
});

it(`${S(FAC01A)} [invalid]`, async () => {
  const { AgentRuntimeFactory } = await factories();
  const examples = await exampleRuntimeConfigs();
  // the scripted example without `script_path` (and without the scenario route): nothing selects a script
  const rest = omit(examples.scripted?.config ?? {}, ["script_path", "trusted_lock", "turnIndex"]);
  const msg = errorCode(() => AgentRuntimeFactory.create("scripted", rest));
  expect(msg).toContain("factory_invalid_config");
  expect(msg, "the message names the field path").toContain("script_path");
  expect(msg, "only the field path: no object dump, no absolute path, no stack").not.toMatch(/[{}]|\/Users\/|\/private\/|\/tmp\//);
  expect(hasStack(msg)).toBe(false);
});

it(`${S(FAC01A)} [unknown]`, async () => {
  const { AgentRuntimeFactory } = await factories();
  expect(errorCode(() => AgentRuntimeFactory.create("gpt", {}))).toContain("factory_unknown_kind");
});

it(`${S(FAC01A)} [fake-prod]`, async () => {
  const { AgentRuntimeFactory } = await factories();
  vi.stubEnv("NODE_ENV", "production");
  expect(errorCode(() => AgentRuntimeFactory.create("fake", { results: [] }))).toContain("factory_fake_in_production");
});

it(`${S(FAC01A)} [bad-script]`, async () => {
  const { AgentRuntimeFactory } = await factories();
  const examples = await exampleRuntimeConfigs();
  const bad = join(tmpDir("fac"), "bad-script.json");
  writeFileSync(bad, JSON.stringify(script({ classify: [entry([attempts(fail("http_418"))])] })));
  // in process: start() fails with the JSON path of the error
  const handle = AgentRuntimeFactory.create("scripted", { ...examples.scripted?.config, script_path: bad });
  const msg = await rejection(() => handle.start());
  expect(msg).toContain("invalid script");
  expect(msg, "the JSON path of the error").toMatch(JSON_PATH);
  expect(hasStack(msg)).toBe(false);
  // through src/main.ts: exit code 78
  requireHost();
  const r = startHost(hostEnv({ scriptPath: bad }));
  expect(r.code, r.stderr).toBe(78);
  expect(r.stderr).toContain("invalid script");
  expect(r.stderr, "the JSON path of the error").toMatch(JSON_PATH);
  expect(hasAbsoluteFilePath(r.stderr), "no absolute path").toBe(false);
  expect(hasStack(r.stderr), "no stack").toBe(false);
  expect(leaksPath(r.stderr, bad.slice(0, bad.lastIndexOf("/"))), "not even the scratch directory").toBe(false);
});

it(`${S(FAC01A)} [dispose]`, async () => {
  const late = (req: Any): Any => (isCountPath(req.path) ? countReply(1000) : { ...providerReply(req, { tool: { name: "classify", input: { size: "small", reason: "late" } }, usage: { input: 100, output: 5 } }), delayMs: 10_000 });
  const server = await startRecordingServer(late);
  onCleanup(() => server.close());
  const provider = await createRealProvider("anthropic", server.url);
  const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: { ...defaultDeps(goalFixture("A")), secrets: providerSecrets() } });
  const running = runTurn(h, aTurnRequest());
  await server.waitForRequests(2, 10_000); // the count and the in-flight completion
  await h.dispose();
  expectAborted((await running).result, "shutdown");
  await waitFor(() => server.openConnections() === 0, 10_000, "zero open connections");
});

it(S("C5-FAC-01b LLMProviderFactory contract"), async () => {
  const { LLMProviderFactory } = await factories();
  const server = await startRecordingServer((req) => (isCountPath(req.path) ? countReply(1000) : providerReply(req, { tool: { name: "classify", input: { size: "small", reason: "late" } }, usage: { input: 100, output: 5 } })));
  onCleanup(() => server.close());
  const examples: Record<string, Any> = {
    anthropic: { model: "c5-model", base_url: server.url },
    openai: { model: "c5-model", base_url: server.url },
    scripted: {},
    fake: {},
  };
  // each-kind
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("CIMEDIC_TEST_LLM_BASE_URL", server.url);
  const io = watchIo();
  const made: Record<string, Any> = {};
  try {
    for (const kind of Object.keys(examples)) made[kind] = LLMProviderFactory.create(kind, examples[kind]);
    expect(io.calls(), "file-system and network calls during create()").toBe(0);
  } finally {
    io.restore();
  }
  for (const kind of Object.keys(examples)) {
    const p = made[kind]?.provider ?? made[kind];
    expect(typeof p?.countInputTokens, `${kind}: an LLMProvider`).toBe("function");
    expect(typeof p?.stream).toBe("function");
    await made[kind].start?.();
    await made[kind].dispose?.();
  }
  // invalid (anthropic without model), unknown (mistral), fake-prod
  const invalid = errorCode(() => LLMProviderFactory.create("anthropic", { base_url: server.url }));
  expect(invalid).toContain("factory_invalid_config");
  expect(invalid).toContain("/model");
  expect(errorCode(() => LLMProviderFactory.create("mistral", { model: "m" }))).toContain("factory_unknown_kind");
  vi.stubEnv("NODE_ENV", "production");
  expect(errorCode(() => LLMProviderFactory.create("fake", {}))).toContain("factory_fake_in_production");
  // dispose with a request in flight
  vi.stubEnv("NODE_ENV", "test");
  const inFlight = await startRecordingServer((req) => (isCountPath(req.path) ? countReply(1000) : { ...providerReply(req, { tool: { name: "classify", input: { size: "small", reason: "late" } }, usage: { input: 100, output: 5 } }), delayMs: 10_000 }));
  onCleanup(() => inFlight.close());
  const provider = await createRealProvider("anthropic", inFlight.url);
  const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: { ...defaultDeps(goalFixture("A")), secrets: providerSecrets() } });
  const running = runTurn(h, aTurnRequest());
  await inFlight.waitForRequests(2, 10_000);
  await provider.dispose();
  expectAborted((await running).result, "shutdown");
  await waitFor(() => inFlight.openConnections() === 0, 10_000, "zero open connections");
});
it(S("C5-GRD-01a narrowed mode offers only finish and stop"), async () => {
  const run = await turn(script({ dispatch: entry([calls(call("get_goal")), calls({ name: "stop", arguments: { reason_code: "bad_input", summary: "cannot proceed" } })]) }), {
    request: aTurnRequest({ phase: "dispatch", allowed_tools: ["dispatch", "stop"], tool_mode: "narrowed" }),
  });
  expect(run.h.rec.streams, "two requests").toHaveLength(2);
  for (const p of run.h.rec.streams) expect(toolNames(p), "tool list").toEqual(["stop"]);
  const [first] = eventsOf(run, "tool_returned", 1);
  expect(first?.ok).toBe(false);
  expect(String(first?.preview)).toMatch(/^tool_not_allowed/);
  expect(run.h.deps.goalView.readToolCallCount()).toBe(0);
  expectDecision(run.result, "stop", { reason_code: "bad_input" });
});

const PREVIEW_TAIL = / #[0-9a-f]{16}$/;
const P = `artifact:${"a".repeat(64)}`;

it(`${S(GRD01B)} [key-order]`, async () => {
  const run = await turn(script({ classify: entry([calls(call("read_evidence", { pointer: P, max_lines: 10 }), call("read_evidence", { max_lines: 10, pointer: P })), small]) }));
  const [a, b] = run.events.filter((e) => e.kind === "tool_called").map((e) => String(e.preview));
  expect(a).toContain('"max_lines":10');
  expect(a).not.toMatch(PREVIEW_TAIL);
  expect(b, "byte-identical").toBe(a);
});

it(`${S(GRD01B)} [value]`, async () => {
  const run = await turn(script({ classify: entry([calls(call("read_evidence", { pointer: P, max_lines: 10 }), call("read_evidence", { pointer: P, max_lines: 11 })), small]) }));
  const [a, b] = run.events.filter((e) => e.kind === "tool_called").map((e) => String(e.preview));
  expect(a === b, "different").toBe(false);
});

it(`${S(GRD01B)} [long-tail]`, async () => {
  const n = 20 * 1024;
  const cut = 15 * 1024;
  const hiddenTail = "TAIL-MARK";
  const padding1 = "a".repeat(n);
  const padding2 = `${"a".repeat(cut)}${hiddenTail}${"a".repeat(n - cut - hiddenTail.length)}`;
  const inputs = [padding1, padding2].map((padding) => ({ pointer: P, max_lines: 10, padding }));
  const server = await startRecordingServer((req) => {
    if (isCountPath(req.path)) return countReply(1000);
    const step = req.nth.completion;
    const input = inputs[step - 1];
    const tool = input === undefined
      ? { name: "classify", input: { size: "small", reason: "done" }, id: `call_tail_${step}` }
      : { name: "read_evidence", input, id: `call_tail_${step}` };
    return providerReply(req, { tool, usage: { input: 300, output: 6000 } });
  });
  onCleanup(() => server.close());
  const provider = await createRealProvider("anthropic", server.url, { max_output_tokens: 8192 });
  const h = await createRuntime({ kind: "pi", provider: provider.provider, deps: { secrets: providerSecrets() } });
  const run = await runTurn(h, aTurnRequest());
  expectDecision(run.result, "classify");
  const previews = [1, 2].flatMap((step) => eventsOf(run, "tool_called", step).map((e) => String(e.preview)));
  expect(previews).toHaveLength(2);
  expect(previews[0], "hidden-only tail variation is byte-identical").toBe(previews[1]);
  for (const p of previews) {
    expect(Buffer.byteLength(p, "utf8"), "≤ 8 KiB").toBeLessThanOrEqual(8192);
    expect(p).not.toMatch(PREVIEW_TAIL);
    expect(p).not.toContain(hiddenTail);
    expect(p).not.toContain("padding");
    expect(p).toContain('"max_lines":10');
    expect(p).toContain('"_dropped":1');
  }
});

it(`${S(GRD01B)} [extra-only]`, async () => {
  const run = await turn(
    script({
      classify: entry([calls(call("read_evidence", { pointer: P, max_lines: 10, note: "alpha-value" }), call("read_evidence", { pointer: P, max_lines: 10, note: "beta-value" })), small]),
    }),
  );
  const previews = eventsOf(run, "tool_called", 1).map((e) => String(e.preview));
  expect(previews).toHaveLength(2);
  expect(previews[0], "different hidden extra values produce identical previews").toBe(previews[1]);
  for (const p of previews) {
    expect(p, "neither the undeclared name nor its value").not.toContain("note");
    expect(p).not.toContain("alpha-value");
    expect(p).not.toContain("beta-value");
    expect(p).toContain('"_dropped":1');
    expect(Buffer.byteLength(p, "utf8"), "≤ 8 KiB").toBeLessThanOrEqual(8192);
    expect(p).not.toMatch(PREVIEW_TAIL);
  }
});

it(S("C5-GRD-01c PRD-S15d repeated tool call script"), async () => {
  const looping = entry(Array.from({ length: 8 }, () => calls(call("get_goal"))));
  const T1 = c5id("turn", 61);
  const T2 = c5id("turn", 62);
  const T3 = c5id("turn", 63);
  const turnIndex = createFakeTurnIndex({ startedBefore: (_g, _p, turnId) => (turnId === T2 ? 1 : 0) });
  const h = await createRuntime({ script: script({ classify: [looping, { ...looping, attempt: 2 }] }), deps: { ...defaultDeps(goalFixture("A")), turnIndex } });
  const first = await runTurn(h, aTurnRequest({ turn_id: T1 }));
  expectFailed(first.result, "agent_step_limit", "step_limit");
  const second = await runTurn(h, aTurnRequest({ turn_id: T2, attempt: 2, awaiting_seq: 3 }));
  expectFailed(second.result, "agent_step_limit", "step_limit");
  const signatures = [...first.events, ...second.events].filter((e) => e.kind === "tool_called" && e.tool === "get_goal").map((e) => String(e.preview));
  expect(signatures.length).toBeGreaterThanOrEqual(8);
  expect(new Set(signatures).size, "all `get_goal` previews of the first two turns are byte-identical").toBe(1);
  const before = h.rec.streams.length;
  const previousReads = h.deps.goalView.readToolCallCount();
  expect(previousReads).toBe(14);
  const controller = new AbortController();
  const third = await runTurn(
    h,
    aTurnRequest({ turn_id: T3, tool_mode: "narrowed" }),
    {
      signal: controller.signal,
      onEvent: (e) => {
        if (e.kind === "tool_returned" && e.step === 1) controller.abort("runaway");
      },
    },
  );
  expectAborted(third.result, "runaway");
  const narrowRequests = h.rec.streams.slice(before);
  expect(narrowRequests.length).toBeGreaterThanOrEqual(1);
  for (const p of narrowRequests) expect(toolNames(p), "third turn: tool list").toEqual(["stop"]);
  const refused = eventsOf(third, "tool_returned", 1).find((e) => e.tool === "get_goal");
  expect(refused?.ok).toBe(false);
  expect(String(refused?.preview)).toMatch(/^tool_not_allowed/);
  expect(h.deps.goalView.readToolCallCount(), "get_goal is not run in the third turn").toBe(previousReads);
});
