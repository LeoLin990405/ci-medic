// Fakes for the Reasoning hexagon's driven-side ports (design.md §2 5.2: every port has a fake) and
// for the C1 ports the runtime is wired with (design.md §7). Test scaffolding only.
import { createHash } from "node:crypto";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export interface PointerData {
  source: string;
  lines: string[];
}
export interface GoalViewData {
  goal: Json;
  tasks: Json[];
  taskResults: Record<string, Json>;
  /** Keyed by pointer without its `#L…` suffix; `null` = unknown or ineligible pointer. */
  pointers: Record<string, PointerData | null>;
  events: Json[];
}
export interface ViewCall {
  method: string;
  goalId: string;
  at: number;
}
export interface GoalViewFault {
  /** Which methods the fault applies to (all when omitted). */
  methods?: RegExp;
  /** Throw this error instead of answering. */
  error?: Error;
  /** Answer only after `hangMs` (the system under test must race the signal and discard late results). */
  hangMs?: number;
  /** Answer only after this promise resolves. */
  hangUntil?: Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const basePointer = (p: string) => String(p).split("#")[0] ?? "";

/**
 * Stage-3 Q-C5-B0-FAKES-OWNERSHIP (H-38): the B0 fixture rows predate the R52/R53 ownership
 * contract. Align what the fake serves with the current port contract the way a compliant C2
 * store would: stamp composition ownership onto rows that omit it (existing identity wins, so
 * isolation fixtures keep their meaning), attach the verifiable content identity beside
 * `artifact:<sha>` bytes, and project event rows onto the canonical C1 EventEnvelope identity
 * (`id` primary, a legacy `event_id` kept equal when present, nullable task_id/causation_id).
 * Production ownership checks are untouched; this is test-input alignment only.
 */
function alignOwnership(data: GoalViewData): GoalViewData {
  const goal = (data.goal ?? {}) as Record<string, Json>;
  const tenant = typeof goal["tenant_id"] === "string" && goal["tenant_id"].length > 0 ? goal["tenant_id"] : "default";
  const goalId = String(goal["id"] ?? goal["goal_id"] ?? "g_x");
  const stampRow = (row: Json): Json => ({ tenant_id: tenant, goal_id: goalId, ...row });
  const taskResults: Record<string, Json> = {};
  for (const [key, value] of Object.entries(data.taskResults ?? {})) {
    taskResults[key] = value == null ? value : stampRow(value);
  }
  const pointers: Record<string, PointerData | null> = {};
  for (const [key, content] of Object.entries(data.pointers ?? {})) {
    if (content == null) {
      pointers[key] = content;
      continue;
    }
    const aligned: Json = { tenant_id: tenant, goal_id: goalId, ...content };
    const base = key.split("#")[0] ?? "";
    if (base.startsWith("artifact:")) {
      const sha = base.slice("artifact:".length);
      if (sha.length > 0) {
        if (aligned.artifact_id === undefined) aligned.artifact_id = sha;
        if (aligned.sha256 === undefined) aligned.sha256 = sha;
      }
    }
    pointers[key] = aligned;
  }
  const events = (data.events ?? []).map((event) => {
    if (event == null || typeof event !== "object") return event;
    const row: Json = { tenant_id: tenant, goal_id: goalId, ...event };
    if (row.id === undefined && typeof row.event_id === "string") row.id = row.event_id;
    if (row.task_id === undefined) row.task_id = null;
    if (row.causation_id === undefined) row.causation_id = null;
    return row;
  });
  return { goal: data.goal, tasks: (data.tasks ?? []).map((task) => stampRow(task ?? {})), taskResults, pointers, events };
}

/**
 * In-memory GoalView (design.md §7). `calls` counts only the four read-tool methods — the
 * "GoalView 调用数" of the specs; `readEvent` / `listEvents` serve the ContextBuilder and are kept
 * in `builderCalls` (turn-runtime.md header, D0 Q-C5-D-10).
 */
export function createFakeGoalView(data: Partial<GoalViewData> = {}) {
  const byGoal = new Map<string, GoalViewData>();
  const defaults: GoalViewData = alignOwnership({
    goal: data.goal ?? { id: "g_x", tenant_id: "default", objective: "o", state: "classify", budget: { max_tokens: 1 }, spent: { tokens: 0 } },
    tasks: data.tasks ?? [],
    taskResults: data.taskResults ?? {},
    pointers: data.pointers ?? {},
    events: data.events ?? [],
  });
  const firstGoalId = String(defaults.goal?.id ?? defaults.goal?.goal_id ?? "g_x");
  byGoal.set(firstGoalId, defaults);
  const calls: ViewCall[] = [];
  const builderCalls: ViewCall[] = [];
  let faults: GoalViewFault[] = [];

  /** Registers the data of one more Goal; reads for its goal_id return that Goal's data. */
  const addGoal = (d: GoalViewData) => {
    byGoal.set(String(d.goal?.id ?? d.goal?.goal_id), alignOwnership(d));
  };
  const dataFor = (goalId: string): GoalViewData => byGoal.get(goalId) ?? { ...defaults, goal: { ...defaults.goal, id: goalId }, tasks: [], taskResults: {}, pointers: {}, events: [] };

  const run = async <T>(method: string, goalId: string, bucket: ViewCall[], answer: () => T): Promise<T> => {
    bucket.push({ method, goalId, at: Date.now() });
    for (const f of faults) {
      if (f.methods && !f.methods.test(method)) continue;
      if (f.error) throw f.error;
      if (f.hangUntil) await f.hangUntil;
      if (f.hangMs) await sleep(f.hangMs);
    }
    return structuredClone(answer());
  };

  const self = {
    addGoal,
    data: defaults,
    calls,
    builderCalls,
    /** Every GoalView call of both buckets, in call order. */
    allCalls: (): ViewCall[] => [...calls, ...builderCalls].sort((a, b) => a.at - b.at),
    readToolCallCount: (): number => calls.length,
    setFault: (f: GoalViewFault) => {
      faults = [f];
    },
    clearFaults: () => {
      faults = [];
    },
    async getGoal(goalId: string) {
      return run("getGoal", goalId, calls, () => dataFor(goalId).goal);
    },
    async listTasks(goalId: string) {
      return run("listTasks", goalId, calls, () => dataFor(goalId).tasks);
    },
    async getTaskResult(goalId: string, taskId: string) {
      return run("getTaskResult", goalId, calls, () => dataFor(goalId).taskResults[taskId] ?? null);
    },
    async readPointer(goalId: string, pointer: string) {
      return run("readPointer", goalId, calls, () => dataFor(goalId).pointers[basePointer(pointer)] ?? null);
    },
    async readEvent(goalId: string, seq: number) {
      return run("readEvent", goalId, builderCalls, () => dataFor(goalId).events.find((e) => e?.goal_seq === seq) ?? null);
    },
    async listEvents(goalId: string) {
      return run("listEvents", goalId, builderCalls, () => dataFor(goalId).events);
    },
  };
  return self;
}
export type FakeGoalView = ReturnType<typeof createFakeGoalView>;

/** SecretProvider fake (C1-SEC-01): `get(name)` answers from a table; unknown names give `undefined`. */
export function createFakeSecrets(values: Record<string, string | undefined> = {}, options: { snapshotSync?: boolean } = {}) {
  const table: Record<string, string | undefined> = { ...values };
  const gets: string[] = [];
  return {
    gets,
    set(name: string, value: string | undefined) {
      table[name] = value;
    },
    async get(name: string) {
      gets.push(name);
      return table[name];
    },
    async allValues() {
      return Object.values(table).filter((v): v is string => typeof v === "string");
    },
    ...(options.snapshotSync ? {
      snapshotSync() {
        const snapshot = { ...table };
        return {
          values: Object.values(snapshot).filter((v): v is string => typeof v === "string"),
          get(name: string) {
            return snapshot[name];
          },
        };
      },
    } : {}),
  };
}
export type FakeSecrets = ReturnType<typeof createFakeSecrets>;

/**
 * Injectable monotonic clock (design.md §4: breaker and back-off use only the injected clock).
 * `sleep` is what a back-off waits on; it records the requested delay and waits a bounded real time
 * so that tests stay fast while `nextSleep()` lets them act inside a back-off window.
 */
export function createFakeClock(start = 0, maxRealWaitMs = 5) {
  let now = start;
  const sleeps: number[] = [];
  const waiters: Array<(ms: number) => void> = [];
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
    sleeps,
    async sleep(ms: number) {
      sleeps.push(ms);
      for (const w of waiters.splice(0)) w(ms);
      await sleep(Math.max(0, Math.min(ms, maxRealWaitMs)));
    },
    /** Resolves with the delay of the next `sleep` call. */
    nextSleep(): Promise<number> {
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}
export type FakeClock = ReturnType<typeof createFakeClock>;

export interface LogRecord {
  level: string;
  msg: string;
  fields: Json;
  text: string;
}

/** Logger fake (C1-LOG-01 shape: `msg` plus fields); accepts `(fields, msg)` and `(msg, fields)`. */
export function createRecordingLogger() {
  const records: LogRecord[] = [];
  const make =
    (level: string) =>
    (a: unknown, b?: unknown): void => {
      let msg: string;
      let fields: Json;
      if (typeof a === "string") {
        msg = a;
        fields = (b ?? {}) as Json;
      } else {
        const o = (a ?? {}) as Json;
        const second = b as Json;
        msg = typeof second === "string" ? second : String(second?.msg ?? second?.event ?? o.msg ?? o.event ?? "");
        fields = { ...o, ...(second && typeof second === "object" ? second : {}) };
      }
      delete fields.msg;
      const record = { level, msg, fields, text: "" };
      record.text = JSON.stringify({ level, msg, ...fields });
      records.push(record);
    };
  const self = {
    records,
    debug: make("debug"),
    info: make("info"),
    warn: make("warn"),
    error: make("error"),
    child: () => self,
    async flush() {},
    messages: (): string[] => records.map((r) => r.msg),
    text: (): string => records.map((r) => r.text).join("\n"),
  };
  return self;
}
export type FakeLogger = ReturnType<typeof createRecordingLogger>;

/** Telemetry fake with the C1-LOG-02 port shape; keeps every span and its attributes. */
export function createRecordingTelemetry() {
  const spans: Json[] = [];
  const startSpan = (name: string, attrs: Json = {}) => {
    const span: Json = { name, attrs: { ...attrs }, events: [] };
    spans.push(span);
    return {
      span,
      setAttr(k: string, v: Json) {
        span.attrs[k] = v;
      },
      setAttribute(k: string, v: Json) {
        span.attrs[k] = v;
      },
      recordError(err: unknown) {
        span.events.push({ error: String((err as Error)?.message ?? err) });
      },
      end(attrs: Json = {}) {
        Object.assign(span.attrs, attrs);
        span.ended = true;
      },
    };
  };
  return {
    spans,
    startSpan,
    counter: () => ({ inc: () => undefined }),
    histogram: () => ({ observe: () => undefined }),
    text: (): string => JSON.stringify(spans),
  };
}
export type FakeTelemetry = ReturnType<typeof createRecordingTelemetry>;

/** TurnIndexReader fake (scripted entry selection; not counted as read tools). */
export function createFakeTurnIndex(o: {
  startedBefore?: number | ((goalId: string, phase: string, turnId: string) => number | Promise<number>);
  target?: Json | ((goalId: string) => Json | Promise<Json>);
} = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  return {
    calls,
    async countTurnsStartedBefore(goalId: string, phase: string, turnId: string) {
      calls.push({ method: "countTurnsStartedBefore", args: [goalId, phase, turnId] });
      const s = o.startedBefore ?? 0;
      return typeof s === "function" ? s(goalId, phase, turnId) : s;
    },
    async targetOf(goalId: string) {
      calls.push({ method: "targetOf", args: [goalId] });
      const t = o.target ?? { fixture: "shop", scenario: "off-by-one", origin: "fixture" };
      return typeof t === "function" ? t(goalId) : t;
    },
  };
}
export type FakeTurnIndex = ReturnType<typeof createFakeTurnIndex>;

/** PromptStore fake (design.md §7): one fixed resource, or a thrown start-up error. */
export function createFakePrompts(resource: { prompt_version?: string; system_template?: string; tool_descriptions?: Json } = {}) {
  const state: { error?: Error } = {};
  return {
    setError(e: Error) {
      state.error = e;
    },
    async load() {
      if (state.error) throw state.error;
      return {
        prompt_version: resource.prompt_version ?? "p1",
        system_template: resource.system_template ?? "prompt_version: {{prompt_version}}\nDecision tools allowed in this phase: {{allowed_tools}}\n{{tool_descriptions}}",
        tool_descriptions: resource.tool_descriptions ?? {
          classify: "classify: propose the workflow size",
          stop: "stop: end the goal with a reason",
          dispatch: "dispatch: send one worker task",
          submit_plan: "submit_plan: propose the large plan",
        },
      };
    },
  };
}
export type FakePrompts = ReturnType<typeof createFakePrompts>;

export interface FakeFixture {
  name: string;
  manifest: Json;
  manifestText: string;
  manifestSha256: string;
  manifestPath: string;
  /** Absolute path of the script file of scenario `id` (when it has one). */
  scriptPathOf?: (id: string) => string | undefined;
}

/**
 * `TrustedLockReader` fake. design.md §7 names the port but not its methods (QUESTION in the tester
 * report), so this reader answers every method: called with a fixture name it resolves to that
 * fixture's lock entry, otherwise to the list of all entries. Entries carry the lock fields and the
 * material a reader could need to resolve a scenario's `script`.
 */
export function createFakeLock(fixtures: FakeFixture[]): unknown {
  const rich = (fx: FakeFixture) => ({
    name: fx.name,
    fixture: fx.name,
    manifest_sha256: fx.manifestSha256,
    scenarios: (fx.manifest.scenarios as Json[]).map((s) => ({
      id: s.id,
      base_commit: s.base_commit,
      base_tree: "d".repeat(40),
      trusted_trees: [],
      expected: {},
      script: s.script,
      script_path: fx.scriptPathOf?.(s.id),
      manifest: fx.manifest,
    })),
    manifest: fx.manifest,
    manifest_bytes: Buffer.from(fx.manifestText, "utf8"),
    manifest_text: fx.manifestText,
    manifest_path: fx.manifestPath,
    fixtures_root: fx.manifestPath.split("/fixtures/")[0] + "/fixtures",
  });
  const all = () => {
    const arr = fixtures.map(rich);
    return Object.assign(arr, { fixtures: arr, entries: arr });
  };
  return new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (typeof prop !== "string" || prop === "then") return undefined;
        return (...args: unknown[]) => {
          const name = args.find((a) => typeof a === "string");
          const fx = name === undefined ? undefined : fixtures.find((f) => f.name === name);
          return Promise.resolve(fx ? rich(fx) : all());
        };
      },
    },
  );
}

const sha256hex = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const WRITE_NAME =
  /^(create|append|put|update|upsert|insert|delete|remove|complete|fail|claim|request|enqueue|cancel|schedule|revoke|begin|note|mark|set|acquire|release|renew|record|advance|deadLetter|takeOver|resume|withGoalTx|withEmergencyTx|appendCommandEvents|putBlob|putArtifact|markTimerFired|noteDelivery|countRecent)/;

/**
 * Wraps `impl` so that every call of a write-like method name is counted and then delegated. A
 * write-like method the in-memory implementation does not have still counts (and resolves to
 * `undefined`): a caller that tries to write through this object is seen, not crashed.
 */
export function countingProxy(impl: Record<string, unknown>, writes: string[]): Record<string, unknown> {
  return new Proxy(impl, {
    get: (target, prop) => {
      if (typeof prop !== "string" || prop === "then") return target[prop as string];
      const v = target[prop];
      if (typeof v === "function") {
        return (...args: unknown[]) => {
          if (WRITE_NAME.test(prop)) writes.push(prop);
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      if (WRITE_NAME.test(prop)) {
        return (..._args: unknown[]) => {
          writes.push(prop);
          return Promise.resolve(undefined);
        };
      }
      return v;
    },
  });
}

export class FakeArtifactCorrupt extends Error {
  code = "ArtifactCorrupt";
  constructor() {
    super("artifact content does not match its sha256");
    this.name = "ArtifactCorrupt";
  }
}

/**
 * In-memory stand-in for the C2 read ports behind `createStoreGoalView` (docs/changes/c2-event-store
 * specs/store-port.md: `getGoal`, `readEvents`, `readSnapshot`, `getTask`, `getArtifact`). Every
 * write-like method call is counted: that is the "带写入计数器的 fake store" of C5-TOOL-01c.
 */
export function createFakeStore(src: {
  goals: Record<string, Json>;
  events: Record<string, Json[]>;
  /** goal_id → referenced sha256 values (C2 `getArtifact` answers only referenced shas). */
  refs: Record<string, string[]>;
  /** sha256 → content; a missing entry is a missing blob. */
  blobs: Record<string, Buffer>;
  tenant?: string;
}) {
  const state = structuredClone({ goals: src.goals, events: src.events, refs: src.refs });
  const blobs: Record<string, Buffer> = { ...src.blobs };
  const writes: string[] = [];
  const failure: { error?: Error } = {};
  /** Makes every read fail with `error` (a closed / unreachable store). */
  const failWith = (error: Error): void => {
    failure.error = error;
  };
  const guard = async () => {
    if (failure.error) throw failure.error;
  };
  const visible = (goalId: string) => (src.tenant === undefined ? true : (state.goals[goalId]?.tenant_id ?? src.tenant) === src.tenant);
  const events = countingProxy(
    {
      async getGoal(goalId: string) {
        await guard();
        return visible(goalId) ? (state.goals[goalId] ?? null) : null;
      },
      async readEvents(goalId: string, afterSeq = 0, limit = 500) {
        await guard();
        const arr = (visible(goalId) ? state.events[goalId] ?? [] : []).filter((e) => e.goal_seq > afterSeq).slice(0, limit);
        return Object.assign(arr, { events: arr, next_after: arr.length ? arr[arr.length - 1].goal_seq : afterSeq });
      },
      async readSnapshot(goalId: string) {
        await guard();
        const evs = visible(goalId) ? state.events[goalId] ?? [] : [];
        const last = evs[evs.length - 1];
        return { events: evs, head: { last_seq: last?.goal_seq ?? 0, last_hash: last?.hash ?? "" } };
      },
      async getTask(taskId: string) {
        await guard();
        for (const g of Object.values(state.goals)) {
          const t = (g.tasks ?? []).find((x: Json) => x.id === taskId);
          if (t) return t;
        }
        return null;
      },
      tenant_id: src.tenant ?? "default",
    },
    writes,
  );
  const artifacts = countingProxy(
    {
      async getArtifact(goalId: string, sha: string) {
        await guard();
        if (!(state.refs[goalId] ?? []).includes(sha)) return null;
        const blob = blobs[sha];
        if (!blob) return null;
        if (sha256hex(blob) !== sha) throw new FakeArtifactCorrupt();
        return Buffer.from(blob);
      },
    },
    writes,
  );
  return { events, artifacts, writes, writeCount: () => writes.length, blobs, state, failWith };
}
export type FakeStore = ReturnType<typeof createFakeStore>;

/** C1 Goal view row as `EventStore.getGoal` might return it (plus a `tasks` projection). */
export const goalRow = (goal: Json, tasks: Json[] = []): Json => ({ ...goal, goal_id: goal.id, tasks, last_hash: "0".repeat(64) });
