// Test-only Control composition entry (C7a assembly; `tests/helpers/c7/assembly.ts`).
// Importable ONLY from tests/** (C1-ARCH-01 `testing-only-from-tests`). It wires the real in-process
// Stage 3 control plane: an injected C2 store (fake or Postgres) bridged to C7's GoalEventStorePort,
// the real GoalService / TraceService / HTTP server on 127.0.0.1:0, and — when the C4 loops are
// enabled — the real Scheduler/Dispatcher host (`wireLiveHost`) driven by plan-aware fake executors
// and a fake or scripted C5 runtime. No Seatbelt probe is ever spawned: write confinement is reported
// as `none` so sibling sandbox suites never contend.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFactory } from "../shared-kernel/index.js";
import {
  createGoalEventStorePort,
  createGoalService,
  resolveUpstreamPorts,
  wireLiveHost,
  hostTickIntervalMs,
  readTimeScale,
  type CommandExecutor,
  type DispatchedCommand,
  type ExecContext,
  type EventDraft,
  type ExecutorFactoryEntry,
  type OrchestrationHost,
  type PriorTrace,
} from "../orchestration/index.js";
import { createTraceService, type EventReaderPort } from "../audit/index.js";
import {
  CommandRunnerFactory,
  resolveLocalCiConfig,
  runLocalCi,
  type CommandRunner,
} from "../intake/index.js";

/** The C6 executor completion shape the dispatcher understands (C6 is not part of this base). */
type Draft = EventDraft & { task_id: string };

type Completion =
  | { kind: "complete"; drafts: Draft[] }
  | { kind: "retry"; error: string }
  | { kind: "dead"; error: string; error_code: string };

import { createHttpServer, type ControlHttpServer } from "./adapters/http/server.js";
import { runCli as runCliAdapter, type CliRunOptions } from "./adapters/cli/cli-runner.js";
import { EXIT_CODES } from "./adapters/cli/exit-codes.js";
import type { ApiClient } from "./ports/api-client.js";
import type {
  AuditSink,
  ControlLogger,
  ControlSpan,
  ControlTelemetry,
  ReadinessChecks,
  Role,
} from "./ports/http-deps.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// ---------- plan shapes (structurally identical to tests/helpers/c7/assembly.ts) ----------

export interface WorkerContext {
  goalId: string;
  taskId: string;
  fixture: string;
  scenario: string;
  attempt: number;
}
export interface WorkerBehaviour {
  mode: "cooperative" | "stubborn" | "hang" | "abandon_after_intent";
  exitCode?: number;
  output?: string[];
  diff?: "scenario-patch" | "none";
}
export interface ReviewContext {
  goalId: string;
  taskId: string;
  targetTaskIds: string[];
}
export interface ReviewBehaviour {
  result: "passed" | "checks_failed" | "cancelled";
  failed?: string[];
  hold?: boolean;
}
export interface StopContext {
  taskId: string;
  reason: "kill" | "timeout" | "stop";
}
export interface StopBehaviour {
  result: "succeed" | "fail_once" | "permanent_error" | "dead_once";
}

/** The injected C2 store: the frozen EventStore surface plus the optional goal queries the bridge uses. */
export interface TestStore {
  start(): Promise<void>;
  dispose(): Promise<void>;
  [method: string]: Any;
}

export interface ControlPlaneTestOptions {
  env: Record<string, string>;
  dataDir: string;
  /** A started C2 store (fake or Postgres). The assembly always injects one. */
  store: TestStore;
  hooks?: Record<string, Any>;
  compare?: (a: Uint8Array, b: Uint8Array) => boolean;
  loops?: { scheduler?: boolean; dispatcher?: boolean };
  workerPlan?: (ctx: WorkerContext) => WorkerBehaviour | undefined;
  reviewPlan?: (ctx: ReviewContext) => ReviewBehaviour | undefined;
  stopPlan?: (ctx: StopContext) => StopBehaviour | undefined;
  startupChecks?: "enforce" | "skip";
  ports?: { sandbox?: unknown; flags?: unknown; preflight?: unknown; agentRuntime?: unknown };
  limitsOverride?: Record<string, number>;
  mockWorker?: { mode: string } | { modes: string[] };
  /** Use the production C6 executor bundle with its local mock Worker subprocess. Test-only. */
  realMockWorker?: boolean;
  blob?: { leaseMs: number; unreferencedMaxBytes: number };
  /** Test-only C5 `fake` runtime decision queue; when set the runtime is `fake` instead of scripted. */
  runtimeResults?: unknown[];
}

export interface ControlPlaneHandle {
  baseUrl: string;
  logs(): Promise<Record<string, unknown>[]>;
  spans(): Record<string, unknown>[];
  startScheduler(): Promise<void>;
  stopScheduler(): Promise<void>;
  startDispatcher(): Promise<void>;
  stopDispatcher(): Promise<void>;
  reclaim(): Promise<void>;
  ticks(): { scheduler: number; dispatcher: number };
  close(): Promise<void>;
}

// ---------- capturing logger / fake telemetry ----------

function createCapturingLogger(): { logger: ControlLogger & { flush(): Promise<void> }; lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  const make = (bound: Record<string, unknown>): ControlLogger & { flush(): Promise<void> } => {
    const emit = (level: string, obj: unknown, msg?: string): void => {
      const fields = typeof obj === "object" && obj !== null ? (obj as Record<string, unknown>) : { detail: obj };
      lines.push({ ts: new Date().toISOString(), level, msg: msg ?? "", ...bound, ...fields });
    };
    const logger: ControlLogger & { flush(): Promise<void> } = {
      debug: (obj, msg) => emit("debug", obj, msg),
      info: (obj, msg) => emit("info", obj, msg),
      warn: (obj, msg) => emit("warn", obj, msg),
      error: (obj, msg) => emit("error", obj, msg),
      // The real logger binds correlation fields on `child`; the test capture must do the same so
      // assertions can find `request_id`/`goal_id` on the line.
      child: (bindings) =>
        make({ ...bound, ...(typeof bindings === "object" && bindings !== null ? (bindings as Record<string, unknown>) : {}) }),
      flush: async () => undefined,
    };
    return logger;
  };
  return { logger: make({ goal_id: null, task_id: null, trace_id: null, request_id: null }), lines };
}

function createFakeTelemetry(): { telemetry: ControlTelemetry; spans: Record<string, unknown>[] } {
  const spans: Record<string, unknown>[] = [];
  const telemetry: ControlTelemetry = {
    startSpan(name, attrs) {
      const record: Record<string, unknown> = { name, attrs: attrs ?? {}, ended: false };
      const span: ControlSpan = {
        setAttr(key, value) {
          (record["attrs"] as Record<string, unknown>)[key] = value;
        },
        recordError(error) {
          record["error"] = error instanceof Error ? error.message : String(error);
        },
        end() {
          record["ended"] = true;
          spans.push(record);
        },
      };
      return span;
    },
    counter: () => ({ inc: () => undefined }),
    histogram: () => ({ observe: () => undefined }),
  };
  return { telemetry, spans };
}

// ---------- trusted fixture loader (reads the shipped fixtures tree) ----------

function buildFixtureLoader(): (fixtureName: string) => Any {
  const fixturesRoot = realpathSync(join(repoRoot, "fixtures"));
  return (fixtureName: string): Any => {
    const lockPath = join(fixturesRoot, "TRUSTED.lock");
    const fixtureDir = join(fixturesRoot, fixtureName);
    const manifestPath = join(fixtureDir, "cimedic.json");
    if (!existsSync(lockPath) || !existsSync(manifestPath)) return null;
    try {
      const lockRaw = JSON.parse(readFileSync(lockPath, "utf8")) as {
        entries?: Array<{ name?: string; manifest_sha256?: string; scenarios?: unknown[] }>;
      };
      const entry = lockRaw.entries?.find((e) => e.name === fixtureName);
      if (!entry) return null;
      const manifestBytes = readFileSync(manifestPath, "utf8");
      const manifestObj = JSON.parse(manifestBytes) as { scenarios?: Array<{ script?: unknown; mock?: unknown }> };
      const mSt = lstatSync(manifestPath);
      const refs: Record<string, Any> = {};
      const addRef = (rel: string, includeText: boolean): void => {
        const abs = join(fixtureDir, rel);
        if (!existsSync(abs)) return;
        const st = lstatSync(abs);
        refs[rel] = {
          path: abs,
          realpath: realpathSync(abs),
          isSymlink: st.isSymbolicLink(),
          isFile: st.isFile(),
          ...(includeText && st.isFile() ? { text: readFileSync(abs, "utf8") } : {}),
        };
      };
      for (const sc of manifestObj.scenarios ?? []) {
        if (typeof sc.script === "string" && sc.script.length > 0) addRef(sc.script, false);
        if (typeof sc.mock === "string" && sc.mock.length > 0) {
          addRef(sc.mock, true);
          const mockRef = refs[sc.mock];
          if (mockRef?.text) {
            try {
              const parsed = JSON.parse(mockRef.text) as { patch?: unknown };
              if (typeof parsed.patch === "string" && parsed.patch.length > 0) addRef(parsed.patch, false);
            } catch {
              // ignore malformed mock
            }
          }
        }
      }
      return {
        manifestBytes,
        lockEntry: entry,
        fsFacts: {
          repoRoot,
          fixturesRoot,
          manifest: {
            path: manifestPath,
            realpath: realpathSync(manifestPath),
            isSymlink: mSt.isSymbolicLink(),
            isFile: mSt.isFile(),
            text: manifestBytes,
          },
          refs,
        },
      };
    } catch {
      return null;
    }
  };
}

// ---------- plan-aware fake executors (C4 fake kinds; no real processes) ----------

function workerDraft(
  cmd: DispatchedCommand,
  type: string,
  payload: Record<string, unknown>,
  suffix: string,
  actor = "host",
): Draft {
  return {
    type,
    v: 1,
    actor,
    task_id: cmd.task_id ?? "",
    causation_id: cmd.enqueued_event_id ?? null,
    idem_key: `${cmd.outbox_id}:${suffix}`,
    payload,
  };
}

function exitedDraft(cmd: DispatchedCommand, reason: string, exitCode: number | null, signal: string | null): Draft {
  // C2 requires the closing worker.exited idem_key to be exactly `<outbox_id>:worker.exited`.
  return workerDraft(
    cmd,
    "worker.exited",
    { task_id: cmd.task_id ?? "", outbox_id: cmd.outbox_id, exit_code: exitCode, signal, reason, duration_ms: 1, detail: "fake worker" },
    "worker.exited",
    "host",
  );
}

function createFakeExecutorEntries(plans: {
  workerPlan?: ControlPlaneTestOptions["workerPlan"];
  reviewPlan?: ControlPlaneTestOptions["reviewPlan"];
  stopPlan?: ControlPlaneTestOptions["stopPlan"];
}): ExecutorFactoryEntry[] {
  const startWorker: CommandExecutor = {
    kind: "start_worker",
    hard_deadline_ms: 60_000,
    async execute(cmd: DispatchedCommand, ctx: ExecContext): Promise<Completion> {
      const live = await ctx.assertLive();
      if (live.kill_requested || live.goal_terminal) {
        return { kind: "complete", drafts: [exitedDraft(cmd, "cancelled", null, null)] };
      }
      const spawn = await ctx.beginSpawn();
      if (!spawn.ok) {
        return { kind: "complete", drafts: [exitedDraft(cmd, "cancelled", null, null)] };
      }
      const snapshot = (await ctx.getGoalSnapshot()) as { target: { fixture: string; scenario?: string } };
      const behaviour =
        plans.workerPlan?.({
          goalId: cmd.goal_id ?? "",
          taskId: cmd.task_id ?? "",
          fixture: snapshot.target.fixture,
          scenario: snapshot.target.scenario ?? "",
          attempt: cmd.attempts,
        }) ?? { mode: "cooperative" as const };
      if (behaviour.mode === "abandon_after_intent") {
        return { kind: "complete", drafts: [exitedDraft(cmd, "cancelled", null, null)] };
      }
      if (behaviour.mode === "hang" || behaviour.mode === "stubborn") {
        // Keep the command alive (retrying) so the Goal stays active for kill/timeout scenarios.
        return { kind: "retry", error: "fake_worker_hang" };
      }
      // C2 entry matrix: worker.started/worker.output are progress entries (appendCommandEvents);
      // worker.exited closes the command (completeCommand).
      const progress: Draft[] = [
        workerDraft(
          cmd,
          "worker.started",
          {
            task_id: cmd.task_id,
            outbox_id: cmd.outbox_id,
            claim_token: cmd.claim_token,
            sandbox: "worktree",
            workspace_ref: `ws/${cmd.task_id}`,
            handle: { host_id: "test-host" },
            attempt: cmd.attempts,
          },
          "worker.started",
        ),
      ];
      for (const [i, line] of (behaviour.output ?? []).entries()) {
        progress.push(
          workerDraft(cmd, "worker.output", { task_id: cmd.task_id, outbox_id: cmd.outbox_id, line_no: i + 1, text: line }, `worker.output:${i + 1}`, "worker:mock"),
        );
      }
      await ctx.appendProgress(progress);
      return { kind: "complete", drafts: [exitedDraft(cmd, "exited", behaviour.exitCode ?? 0, null)] };
    },
    async recover(_cmd: DispatchedCommand, _prior: PriorTrace, _ctx: ExecContext): Promise<Completion> {
      return { kind: "complete", drafts: [] };
    },
    async cleanup(_cmd: DispatchedCommand, _ctx: ExecContext) {
      return { confirmed_gone: true };
    },
  };

  const runReview: CommandExecutor = {
    kind: "run_review",
    hard_deadline_ms: 60_000,
    async execute(cmd: DispatchedCommand, ctx: ExecContext): Promise<Completion> {
      const behaviour = plans.reviewPlan?.({ goalId: cmd.goal_id ?? "", taskId: cmd.task_id ?? "", targetTaskIds: [] });
      if (behaviour?.result === "checks_failed") {
        return { kind: "dead", error: "checks_failed", error_code: "executor_failed" };
      }
      void ctx;
      return { kind: "complete", drafts: [] };
    },
    async recover() {
      return { kind: "complete", drafts: [] };
    },
    async cleanup(_cmd: DispatchedCommand, _ctx: ExecContext) {
      return { confirmed_gone: true };
    },
  };

  const stopWorker: CommandExecutor = {
    kind: "stop_worker",
    hard_deadline_ms: 30_000,
    async execute(cmd: DispatchedCommand): Promise<Completion> {
      const behaviour = plans.stopPlan?.({ taskId: cmd.task_id ?? "", reason: "kill" });
      if (behaviour?.result === "permanent_error") {
        return { kind: "dead", error: "stop_failed", error_code: "worker_unconfirmed" };
      }
      return { kind: "complete", drafts: [exitedDraft(cmd, "killed", null, "SIGKILL")] };
    },
    async recover() {
      return { kind: "complete", drafts: [] };
    },
    async cleanup(_cmd: DispatchedCommand, _ctx: ExecContext) {
      return { confirmed_gone: true };
    },
  };

  const entry = (kind: CommandExecutor["kind"], port: CommandExecutor, source: string): ExecutorFactoryEntry => {
    const factory = createFactory<CommandExecutor>("CommandExecutor");
    factory.register("fake", {
      validate: () => [],
      create: () => ({ port, dispose: () => undefined }),
      exampleConfig: () => ({}),
    });
    return { source, kind, factory };
  };
  return [
    entry("start_worker", startWorker, "execution"),
    entry("stop_worker", stopWorker, "execution"),
    entry("run_review", runReview, "review"),
  ];
}

// ---------- the control plane ----------

const SECRET_ENV_KEYS = [
  "DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "CIMEDIC_TOKEN_VIEWER",
  "CIMEDIC_TOKEN_OPERATOR",
  "CIMEDIC_TOKEN_ADMIN",
] as const;

function flagMap(env: Record<string, string>): Record<string, boolean> {
  const flags: Record<string, boolean> = {
    "worker.real": false,
    "sandbox.container": false,
    "review.llm": false,
    "trigger.github": false,
    "workflow.large": false,
    "telemetry.otlp": false,
  };
  for (const name of Object.keys(flags)) {
    const raw = env[`CIMEDIC_FLAG_${name.toUpperCase().replaceAll(".", "_")}`];
    if (raw === "true") flags[name] = true;
    else if (raw === "false") flags[name] = false;
  }
  return flags;
}

export async function createControlPlane(options: ControlPlaneTestOptions): Promise<ControlPlaneHandle> {
  const env = options.env;
  const dataDir = options.dataDir;
  const store = options.store;
  const hooks = options.hooks ?? {};
  const flags = flagMap(env);
  const knownSecrets = SECRET_ENV_KEYS.map((k) => env[k]).filter((v): v is string => typeof v === "string" && v.length > 0);
  const tokens: Record<Role, string> = {
    viewer: env["CIMEDIC_TOKEN_VIEWER"] ?? "",
    operator: env["CIMEDIC_TOKEN_OPERATOR"] ?? "",
    admin: env["CIMEDIC_TOKEN_ADMIN"] ?? "",
  };

  if ((options.startupChecks ?? "enforce") === "enforce") {
    for (const role of ["viewer", "operator", "admin"] as const) {
      if (tokens[role].length < 32) throw new Error(`startup check failed: CIMEDIC_TOKEN_${role.toUpperCase()} must be >= 32 bytes`);
    }
  }

  const { logger, lines } = createCapturingLogger();
  const { telemetry, spans } = createFakeTelemetry();

  // C7's submit.fast_capacity hook belongs to this test composition only. It replaces the
  // GoalService pre-blob fast count; createGoal still runs against the unwrapped C2 store and
  // enforces its authoritative admission count inside the transaction.
  const fastCapacityHook = hooks["submit.fast_capacity"];
  const eventStoreForGoalService = typeof fastCapacityHook === "function"
    ? new Proxy(store as Any, {
        get(target, property) {
          if (property === "countActiveGoals") {
            return async (...args: Any[]) => {
              const decision = await fastCapacityHook();
              if (decision === "pass") return 0;
              if (decision === "full") return Number.MAX_SAFE_INTEGER;
              const count = Reflect.get(target, property, target);
              return count.apply(target, args);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      })
    : store;
  const goalStore = createGoalEventStorePort(eventStoreForGoalService as Any);
  const artifactStore = {
    putBlob: async (bytes: Uint8Array | string) => {
      const buf = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
      return store.putBlob(buf);
    },
    getArtifact: async (goalId: string, sha256: string) => {
      const bytes = await store.getArtifact(goalId, sha256);
      return bytes ? Buffer.from(bytes).toString("utf8") : null;
    },
  };
  const fixtureLoader = { loadForTarget: buildFixtureLoader() };

  const goalService = createGoalService({
    store: goalStore,
    artifactStore,
    fixtureLoader,
    flags: flags as Any,
    knownSecrets,
    maxActiveGoals: Number(env["CIMEDIC_MAX_ACTIVE_GOALS"] ?? "8"),
    nodeEnv: env["NODE_ENV"] ?? "test",
    workerKind: "mock",
    // H-18 / Q-C7-D-17: the 18th limits key must be supplied explicitly or submit fails closed.
    limitsDefaults: { guard_output_bytes_max: 1_048_576 },
  });

  const eventReader: EventReaderPort = {
    getGoal: async (goalId) => {
      const row = await store.getGoal(goalId);
      return row ? { id: goalId } : null;
    },
    readSnapshot: (goalId) => store.readSnapshot(goalId),
    recordOperatorAction: async (record) => {
      await store.recordOperatorAction({ ...record });
    },
  };
  const traceService = createTraceService({ reader: eventReader, clock: { now: () => new Date().toISOString() } });

  const auditSink: AuditSink = {
    recordOperatorAction: async (entry) => {
      await store.recordOperatorAction({ ...entry });
    },
  };

  const baseReadiness: ReadinessChecks = {
    db: async () => true,
    migrations: async () => {
      if (typeof store.migrationStatus !== "function") return true;
      const status = await store.migrationStatus();
      return status.current === status.latest && status.checksums_ok === true;
    },
    events_append_only: async () => {
      if (typeof store.appRoleCanMutateEvents !== "function") return true;
      return !(await store.appRoleCanMutateEvents());
    },
    agent_runtime: async () => true,
    flags_preconditions: async () => true,
    sandbox: async () => true,
    sandbox_topology: async () => true,
    scheduler: async () => {
      if (typeof store.schedulerAlive !== "function") return true;
      return store.schedulerAlive(30);
    },
  };
  const readiness: ReadinessChecks = { ...baseReadiness };
  for (const name of Object.keys(baseReadiness) as Array<keyof ReadinessChecks>) {
    const wrap = hooks[`readyz.check.${name}`];
    if (typeof wrap === "function") {
      const original = baseReadiness[name];
      readiness[name] = () => Promise.resolve(wrap(original)).then((v) => v === true);
    }
  }

  const openApiYaml = readFileSync(resolve(repoRoot, "contracts/openapi/v1.yaml"), "utf8");
  const httpServer: ControlHttpServer = createHttpServer({
    openApiYaml,
    tokens,
    knownSecrets,
    allowNonLoopback: false,
    logger,
    telemetry,
    goalService,
    traceService,
    readiness,
    auditSink,
    ...(options.compare ? { compareDigest: (a: Buffer, b: Buffer) => options.compare!(a as unknown as Uint8Array, b as unknown as Uint8Array) } : {}),
    // Never spawn a Seatbelt/bwrap probe from the test assembly (contention rule).
    writeConfinement: "none",
    confinementProbe: async () => "none" as const,
    storeIdentity: async () => {
      if (typeof store.getInstanceId === "function") return String(await store.getInstanceId());
      return `fake:${createHash("sha256").update(dataDir).digest("hex").slice(0, 32)}`;
    },
  });
  const baseUrl = await httpServer.listen({ host: "127.0.0.1", port: 0 });

  // ----- C4 role hosts (lazy: HTTP-only scenarios do not construct either loop) -----
  type LoopRole = "scheduler" | "dispatcher";
  interface LoopHostState {
    host: OrchestrationHost;
    timer: ReturnType<typeof setTimeout> | undefined;
    tickInFlight: Promise<void> | undefined;
  }
  const roleHosts = new Map<LoopRole, LoopHostState>();
  const tickCounts: Record<LoopRole, number> = { scheduler: 0, dispatcher: 0 };
  let schedulerOn = options.loops?.scheduler === true;
  let dispatcherOn = options.loops?.dispatcher === true;
  let closed = false;
  const tickIntervalMs = hostTickIntervalMs(env["NODE_ENV"] ?? "test", env);

  const roleEnabled = (role: LoopRole): boolean => role === "scheduler" ? schedulerOn : dispatcherOn;
  const setRoleEnabled = (role: LoopRole, enabled: boolean): void => {
    if (role === "scheduler") schedulerOn = enabled;
    else dispatcherOn = enabled;
  };
  const stopTimer = (role: LoopRole): void => {
    const state = roleHosts.get(role);
    if (state?.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
  };

  const ensureHost = async (role: LoopRole): Promise<LoopHostState> => {
    const existing = roleHosts.get(role);
    if (existing) return existing;
    // The assembly owns the store's lifecycle; each role host sees a non-disposing started view.
    const hostStore = Object.create(store) as TestStore;
    hostStore.start = async () => undefined;
    hostStore.dispose = async () => undefined;
    const orchestration = await import("../orchestration/index.js");
    const reasoning = await import("../reasoning/index.js");
    const execution = options.realMockWorker ? await import("../execution/index.js") : {};
    const review = options.realMockWorker ? await import("../review/index.js") : {};
    const intake = options.realMockWorker ? await import("../intake/index.js") : undefined;
    const fixtureSource = options.realMockWorker
      ? (() => {
          if (intake === undefined) throw new Error("NotImplemented: intake fixture source");
          return {
            async materializeBase(fixture: string, scenario: string) {
              const materialized = intake.resetFixture(fixture, scenario, {
                repoRoot,
                dataDir,
                fixturesRoot: resolve(repoRoot, "fixtures"),
              });
              return {
                path: materialized.path,
                baseCommit: materialized.base_commit,
                baseTree: materialized.base_tree,
                async dispose() {
                  rmSync(materialized.path, { recursive: true, force: true });
                },
              };
            },
          };
        })()
      : undefined;
    const ports = resolveUpstreamPorts({
      store: { EventStoreFactory: { create: () => hostStore } },
      domain: orchestration,
      reasoning,
      execution,
      review,
    }, { allowTestExecutors: true });
    const runtimeSelection: { kind: string; config?: unknown } = options.runtimeResults === undefined
      ? { kind: "scripted", config: { fixtures_root: resolve(repoRoot, "fixtures") } }
      : { kind: "fake", config: { results: options.runtimeResults } };
    const baseHolder = env["CIMEDIC_HOST_ID"] ?? "test-host";
    const holder = role === "scheduler" ? baseHolder : `${baseHolder}-dispatcher`;
    const timeScale = readTimeScale(env["NODE_ENV"] ?? "test", env);
    const faultsFactory = orchestration.FaultsFactory as Any;
    const useTestFaults = options.realMockWorker === true
      || typeof env["CIMEDIC_TEST_PAUSE_DIR"] === "string"
      || typeof env["CIMEDIC_TEST_FAULT"] === "string";
    const faultsCreated = useTestFaults
      ? faultsFactory({ nodeEnv: "test" }).create("env", {
          ...(env["CIMEDIC_TEST_PAUSE_DIR"] ? { pauseDir: env["CIMEDIC_TEST_PAUSE_DIR"] } : {}),
          ...(env["CIMEDIC_TEST_FAULT"] ? { fault: env["CIMEDIC_TEST_FAULT"] } : {}),
        })
      : undefined;
    const wired = wireLiveHost({
      domain: ports.domain,
      executorFactories: options.realMockWorker
        ? ports.executorFactories
        : createFakeExecutorEntries({
            workerPlan: options.workerPlan,
            reviewPlan: options.reviewPlan,
            stopPlan: options.stopPlan,
          }),
      executor: options.realMockWorker
        ? {
            implementation: "real",
            config: {
              dataDir,
              repoRoot,
              fixturesRoot: resolve(repoRoot, "fixtures"),
              trustedLockPath: resolve(repoRoot, "fixtures/TRUSTED.lock"),
              knownSecrets,
              ...(fixtureSource !== undefined ? { fixtureSource } : {}),
              ...(env["CIMEDIC_TEST_PAUSE_DIR"] ? { testPauseDir: env["CIMEDIC_TEST_PAUSE_DIR"] } : {}),
            },
          }
        : { implementation: "fake", config: { dataDir } },
      runtime: runtimeSelection,
      faults: faultsCreated?.port ?? { hit: () => undefined, pause: async () => undefined },
      holder,
      maxWorkers: Number(env["CIMEDIC_MAX_WORKERS"] ?? "2"),
      schedulerConcurrency: Number(env["CIMEDIC_SCHEDULER_CONCURRENCY"] ?? "1"),
      testRoles: [role],
      storeKind: env["CIMEDIC_STORE"] ?? "fake",
      storeConfig: { tenant_id: "default", host_id: holder, data_dir: dataDir },
      knownSecrets,
      logger: logger as Any,
      ...(timeScale !== undefined ? { timeScale } : {}),
      ...(env["CIMEDIC_TEST_PAUSE_DIR"] ? { testPauseDir: env["CIMEDIC_TEST_PAUSE_DIR"] } : {}),
    });
    if (!wired.ok) throw new Error(`createControlPlane host wiring failed: ${wired.detail}`);
    await wired.started;
    const state: LoopHostState = { host: wired.host, timer: undefined, tickInFlight: undefined };
    roleHosts.set(role, state);
    return state;
  };

  const scheduleTick = (role: LoopRole): void => {
    const state = roleHosts.get(role);
    if (closed || !roleEnabled(role) || state === undefined) return;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      tickCounts[role] += 1;
      const tick = Promise.resolve(state.host.tick(Date.now()))
        .catch((err) => logger.error({ detail: err instanceof Error ? err.message : String(err) }, "host.tick"));
      state.tickInFlight = tick;
      void tick.finally(() => {
        if (state.tickInFlight === tick) state.tickInFlight = undefined;
        scheduleTick(role);
      });
    }, tickIntervalMs);
  };
  const startRole = async (role: LoopRole): Promise<void> => {
    setRoleEnabled(role, true);
    try {
      const state = await ensureHost(role);
      state.host.doorbell();
      stopTimer(role);
      scheduleTick(role);
    } catch (error) {
      setRoleEnabled(role, false);
      throw error;
    }
  };
  const stopRole = async (role: LoopRole): Promise<void> => {
    setRoleEnabled(role, false);
    stopTimer(role);
    const state = roleHosts.get(role);
    if (state === undefined) return;
    await state.tickInFlight;
    state.host.closeClaims();
    try {
      await state.host.shutdown();
    } finally {
      roleHosts.delete(role);
    }
  };

  if (schedulerOn) await startRole("scheduler");
  if (dispatcherOn) await startRole("dispatcher");

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    schedulerOn = false;
    dispatcherOn = false;
    stopTimer("scheduler");
    stopTimer("dispatcher");
    await Promise.all([...roleHosts.values()].map((state) => state.tickInFlight));
    try {
      await httpServer.close();
    } catch {
      // best-effort drain
    }
    await Promise.all([...roleHosts.values()].map(async ({ host }) => {
      host.closeClaims();
      try {
        await host.shutdown();
      } catch {
        // best-effort shutdown; each role has its own lifecycle.
      }
    }));
  };

  return {
    baseUrl,
    logs: async () => lines,
    spans: () => spans,
    startScheduler: () => startRole("scheduler"),
    stopScheduler: () => stopRole("scheduler"),
    startDispatcher: () => startRole("dispatcher"),
    stopDispatcher: () => stopRole("dispatcher"),
    reclaim: async () => {
      if (typeof store.reclaimBlobs === "function") await store.reclaimBlobs();
      else if (typeof store.reclaim === "function") await store.reclaim();
    },
    ticks: () => ({ ...tickCounts }),
    close,
  };
}

// ---------- in-process CLI (tests/helpers/c7/cli.ts runCliInProcess) ----------

export interface InProcessCliInput {
  argv: string[];
  env: Record<string, string>;
  cwd?: string;
  stdin?: string;
  deps?: { apiClient?: unknown; commandRunner?: unknown };
  hooks?: Record<string, Any>;
}
export interface InProcessCliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export async function runCli(input: InProcessCliInput): Promise<InProcessCliResult> {
  let stdout = "";
  let stderr = "";
  const io = {
    stdout: (chunk: string) => {
      stdout += chunk;
    },
    stderr: (chunk: string) => {
      stderr += chunk;
    },
    isTTY: false,
  };
  const deps = input.deps ?? {};
  const hooks = input.hooks ?? {};
  const cwd = input.cwd ?? process.cwd();
  const knownSecrets = SECRET_ENV_KEYS.map((k) => input.env[k]).filter((v): v is string => typeof v === "string" && v.length > 0);

  const options: CliRunOptions = {
    env: input.env,
    cwd,
    io,
    ...(input.env["CIMEDIC_API_URL"] ? { apiUrl: input.env["CIMEDIC_API_URL"] } : {}),
    ...(input.env["CIMEDIC_DATA_DIR"] ? { dataDir: input.env["CIMEDIC_DATA_DIR"] } : {}),
    ...(deps.apiClient ? { apiClient: deps.apiClient as ApiClient } : {}),
    compositionRoots: {
      "src/cli-main.ts": { ApiClientFactory: (await import("./adapters/cli/api-client-factory.js")).ApiClientFactory, CommandRunnerFactory },
    },
    localCiHandler: async (args, ctx) => {
      const resolved = resolveLocalCiConfig(ctx.env, ctx.cwd);
      if (!resolved.ok) {
        ctx.io.stderr(`invalid config: ${resolved.error}\n`);
        return 78;
      }
      const token = ctx.env["CIMEDIC_TOKEN_OPERATOR"]?.trim() || ctx.env["CIMEDIC_TOKEN_ADMIN"]?.trim() || "";
      const mutate = hooks["intake.resolved_argv"];
      return runLocalCi(args, {
        repoRoot,
        env: ctx.env,
        cwd: ctx.cwd,
        resolvedConfig: resolved.config,
        knownSecrets,
        ...(deps.commandRunner ? { runner: deps.commandRunner as CommandRunner } : {}),
        ...(typeof mutate === "function" ? { mutateResolvedArgvForTest: (argv) => mutate(argv) as string[] } : {}),
        stdout: (chunk) => ctx.io.stdout(chunk),
        stderr: (chunk) => ctx.io.stderr(chunk),
        submitGoal: async (idempotencyKey, body, signal) => {
          const res = await ctx.getApiClient().submitGoal({ idempotencyKey, body }, token, signal);
          const goalId = String(res.goal["id"] ?? "");
          return { created: res.created, goalId };
        },
      });
    },
  };
  const code = await runCliAdapter(input.argv, options);
  return { code, stdout, stderr };
}
