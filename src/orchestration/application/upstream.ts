// Resolve what the frozen upstream public entries publish into the ports the composition root
// injects. This module imports nothing from another context: main.ts passes the module namespaces
// in, so the orchestration application never depends on infra, reasoning, execution or review
// (C1-ARCH-01 `no-infra-from-contexts`, `context-public-entry-only`).
import { createFactory, type Factory } from "../../shared-kernel/index.js";
import { EXECUTOR_KINDS, type CommandExecutor } from "../ports/command-executor.js";
import type { UpstreamDomain } from "./host-ports.js";

/**
 * The name under which a C6 context entry publishes its executors:
 * `CommandExecutorFactories: { [executor kind]: Factory<CommandExecutor> }` built with C1's
 * factory helper. `src/execution` owns `start_worker` and `stop_worker`; `src/review` owns
 * `run_review` (C4-DSP-02).
 */
export const EXECUTOR_FACTORIES_EXPORT = "CommandExecutorFactories";

export interface ExecutorFactoryEntry {
  /** The upstream context that published the factory (`execution` or `review`). */
  source: string;
  kind: string;
  factory: Factory<CommandExecutor>;
}

export interface UpstreamModules {
  /** `src/infra/index.ts`: `EventStoreFactory` (C2-FACT-01). */
  store?: unknown;
  /** `src/orchestration/index.ts`: `Goal`, `step`, `projection`, `emergencyStop`, `Policy` (C3). */
  domain?: unknown;
  /** `src/reasoning/index.ts`: `AgentRuntimeFactory`, `ContextBuilder` (C5). */
  reasoning?: unknown;
  /** `src/execution/index.ts`: `CommandExecutorFactories` (C6). */
  execution?: unknown;
  /** `src/review/index.ts`: `CommandExecutorFactories` (C6). */
  review?: unknown;
}

export interface UpstreamPorts {
  domain: UpstreamDomain;
  executorFactories: readonly ExecutorFactoryEntry[];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function functionOf(value: unknown): ((...args: unknown[]) => unknown) | undefined {
  return typeof value === "function" ? (value as (...args: unknown[]) => unknown) : undefined;
}

function factoryOf(value: unknown): Factory<CommandExecutor> | undefined {
  return typeof record(value)?.["create"] === "function" ? (value as Factory<CommandExecutor>) : undefined;
}

const executionBundleByImpl = new Map<string, WeakMap<object, unknown>>();

function textField(row: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = row?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function repoRootFromFixtures(fixturesRoot: string | undefined): string | undefined {
  if (fixturesRoot === undefined) return undefined;
  const trimmed = fixturesRoot.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  if (slash <= 0) return undefined;
  return trimmed.slice(slash + 1) === "fixtures" ? trimmed.slice(0, slash) : undefined;
}

function fixtureTrustFields(row: Record<string, unknown> | undefined): Record<string, unknown> {
  const fixturesRoot = textField(row, "fixturesRoot") ?? textField(row, "fixtures_root");
  const repoRoot = textField(row, "repoRoot") ?? textField(row, "repo_root") ?? repoRootFromFixtures(fixturesRoot);
  const trustedLockPath = textField(row, "trustedLockPath")
    ?? textField(row, "trusted_lock_path")
    ?? (fixturesRoot !== undefined ? `${fixturesRoot.replace(/\/+$/, "")}/TRUSTED.lock` : undefined);
  return {
    ...(repoRoot !== undefined ? { repoRoot } : {}),
    ...(fixturesRoot !== undefined ? { fixturesRoot } : {}),
    ...(trustedLockPath !== undefined ? { trustedLockPath } : {}),
  };
}

function hostConfigOf(config: unknown, impl: string): Record<string, unknown> {
  const row = record(config);
  return {
    dataDir: row?.["data_dir"] ?? row?.["dataDir"] ?? "./data",
    ...fixtureTrustFields(row),
    ...(row?.["knownSecrets"] !== undefined ? { knownSecrets: row["knownSecrets"] } : {}),
    ...(row?.["testPauseDir"] !== undefined
      ? { testPauseDir: row["testPauseDir"] }
      : row?.["test_pause_dir"] !== undefined ? { testPauseDir: row["test_pause_dir"] } : {}),
    ...(row?.["testTimeScale"] !== undefined
      ? { testTimeScale: row["testTimeScale"] }
      : row?.["test_time_scale"] !== undefined
        ? { testTimeScale: row["test_time_scale"] }
        : row?.["timeScale"] !== undefined ? { testTimeScale: row["timeScale"] } : {}),
    ...(row?.["fixtureSource"] !== undefined ? { fixtureSource: row["fixtureSource"] } : {}),
    ...(impl === "fake" && typeof record(row?.["runner"])?.["start"] === "function"
      ? { runner: row?.["runner"] }
      : {}),
    ...(typeof row?.["applyFixturePatches"] === "function" ? { applyFixturePatches: row["applyFixturePatches"] } : {}),
    ...(typeof row?.["authoritativeTaskStarts"] === "function"
      ? { authoritativeTaskStarts: row["authoritativeTaskStarts"] }
      : {}),
    ...(typeof row?.["hasActiveGoalProcess"] === "function" ? { hasActiveGoalProcess: row["hasActiveGoalProcess"] } : {}),
    implementation: impl,
  };
}

/** C6 D-11 public entry when `CommandExecutorFactories` is absent. */
function executorFromBundle(bundle: Record<string, unknown> | undefined, kind: string): CommandExecutor {
  const entry = bundle?.[kind];
  if (typeof entry === "function") return entry as unknown as CommandExecutor;
  if (typeof entry === "object" && entry !== null && typeof (entry as { execute?: unknown }).execute === "function") {
    return entry as CommandExecutor;
  }
  throw new Error(`NotImplemented: ${kind}`);
}

function bundleCacheKey(config: unknown): object {
  return typeof config === "object" && config !== null ? (config as object) : { standalone: config };
}

function bundleForImpl(
  impl: string,
  config: unknown,
  createBundle: (hostConfig: Record<string, unknown>) => unknown,
): Record<string, unknown> | undefined {
  let perImpl = executionBundleByImpl.get(impl);
  if (perImpl === undefined) {
    perImpl = new WeakMap<object, unknown>();
    executionBundleByImpl.set(impl, perImpl);
  }
  const cacheKey = bundleCacheKey(config);
  let bundle = perImpl.get(cacheKey);
  if (bundle === undefined) {
    bundle = createBundle(hostConfigOf(config, impl));
    perImpl.set(cacheKey, bundle);
  }
  return record(bundle);
}

function registerC6Kind(
  inner: ReturnType<typeof createFactory<CommandExecutor>>,
  impl: string,
  createPort: (cfg: unknown) => CommandExecutor,
): void {
  inner.register(impl, {
    validate: () => [],
    create: (cfg: unknown) => ({ port: createPort(cfg) }),
    exampleConfig: () => ({ dataDir: "./data" }),
  });
}

function c6ExecutorFactories(module: unknown, source: string, allowTestExecutors: boolean): ExecutorFactoryEntry[] {
  const root = record(module);
  if (root === undefined) return [];
  const createBundle = root["createExecutionExecutors"];
  const createReview = root["createReviewExecutors"] ?? root["createReviewExecutor"] ?? root["createRunReviewExecutor"];
  const entries: ExecutorFactoryEntry[] = [];
  // R25-05: C6 `fake` only in NODE_ENV=test (C4-DSP-02a). The validated decision is injected by the
  // composition root; the application layer reads no environment (C1-ARCH-01a env).
  const impls = ["real", ...(allowTestExecutors ? ["fake"] as const : [])] as const;
  if (typeof createBundle === "function") {
    for (const kind of ["start_worker", "stop_worker"] as const) {
      const inner = createFactory<CommandExecutor>("CommandExecutor");
      for (const impl of impls) {
        registerC6Kind(inner, impl, (cfg) => executorFromBundle(bundleForImpl(impl, cfg, createBundle as (h: Record<string, unknown>) => unknown), kind));
      }
      entries.push({ source, kind, factory: inner });
    }
  }
  if (typeof createReview === "function") {
    const inner = createFactory<CommandExecutor>("CommandExecutor");
    for (const impl of impls) {
      registerC6Kind(inner, impl, (cfg) => {
        const value = (createReview as (hostConfig: Record<string, unknown>) => unknown)(hostConfigOf(cfg, impl));
        const asRecord = record(value);
        return typeof value === "object" && value !== null && typeof (value as { execute?: unknown }).execute === "function"
          ? (value as CommandExecutor)
          : executorFromBundle(asRecord, "run_review");
      });
    }
    entries.push({ source, kind: "run_review", factory: inner });
  }
  return entries;
}

/** Every `<kind, Factory<CommandExecutor>>` a context entry publishes, in publication order. */
export function executorFactoriesOf(module: unknown, source: string): ExecutorFactoryEntry[] {
  const published = record(record(module)?.[EXECUTOR_FACTORIES_EXPORT]);
  if (published === undefined) return [];
  const entries: ExecutorFactoryEntry[] = [];
  for (const [kind, value] of Object.entries(published)) {
    const factory = factoryOf(value);
    if (factory !== undefined) entries.push({ source, kind, factory });
  }
  return entries;
}

/** The executor kinds C4-DSP-02 requires, in registry order. */
export function requiredExecutorKinds(): readonly string[] {
  return EXECUTOR_KINDS;
}

/**
 * Collect the ports the composition root injects. This only reads what the entries publish;
 * whether a port is missing or inert is decided later, in `wireLiveHost`, in start-up order.
 */
export function resolveUpstreamPorts(modules: UpstreamModules, options?: { allowTestExecutors?: boolean }): UpstreamPorts {
  const allowTestExecutors = options?.allowTestExecutors === true;
  const store = record(modules.store);
  const domain = record(modules.domain);
  const reasoning = record(modules.reasoning);
  const goal = record(domain?.["Goal"]);
  const policy = record(domain?.["Policy"]);
  const runtimeFactory = record(reasoning?.["AgentRuntimeFactory"]);
  const runtime = record(reasoning?.["AgentRuntime"]);
  // R22-04: C5's ContextBuilder may be a prebuilt { build } object OR a constructible class; a
  // class constructor is a function, which `record()` would drop. Preserve either shape.
  const contextExport = reasoning?.["ContextBuilder"];
  const contextBuilder = typeof contextExport === "function" ? contextExport : record(contextExport);
  return {
    domain: {
      ...(store?.["EventStoreFactory"] !== undefined ? { EventStoreFactory: store["EventStoreFactory"] } : {}),
      ...(goal !== undefined ? { Goal: goal as UpstreamDomain["Goal"] } : {}),
      ...(functionOf(domain?.["step"]) !== undefined ? { step: functionOf(domain?.["step"]) } : {}),
      ...(functionOf(domain?.["projection"]) !== undefined ? { projection: functionOf(domain?.["projection"]) } : {}),
      ...(functionOf(domain?.["allowedTools"]) !== undefined ? { allowedTools: functionOf(domain?.["allowedTools"]) } : {}),
      ...(functionOf(domain?.["emergencyStop"]) !== undefined ? { emergencyStop: functionOf(domain?.["emergencyStop"]) } : {}),
      ...(functionOf(domain?.["detectRunaway"]) !== undefined ? { detectRunaway: functionOf(domain?.["detectRunaway"]) } : {}),
      ...(functionOf(domain?.["check"]) !== undefined ? { check: functionOf(domain?.["check"]) } : {}),
      ...(policy !== undefined ? { Policy: policy as UpstreamDomain["Policy"] } : {}),
      ...(runtimeFactory !== undefined ? { AgentRuntimeFactory: runtimeFactory as UpstreamDomain["AgentRuntimeFactory"] } : {}),
      ...(runtime !== undefined ? { AgentRuntime: runtime as UpstreamDomain["AgentRuntime"] } : {}),
      ...(contextBuilder !== undefined ? { ContextBuilder: contextBuilder as UpstreamDomain["ContextBuilder"] } : {}),
      ...(functionOf(reasoning?.["createStoreGoalView"]) !== undefined ? { createStoreGoalView: functionOf(reasoning?.["createStoreGoalView"]) } : {}),
      ...(functionOf(reasoning?.["createPromptStore"]) !== undefined ? { createPromptStore: functionOf(reasoning?.["createPromptStore"]) } : {}),
      // R23-06: the frozen C5 provider / turn-index / trusted-lock factories (C5-FAC-01).
      ...(record(reasoning?.["LLMProviderFactory"]) !== undefined ? { LLMProviderFactory: record(reasoning?.["LLMProviderFactory"]) as UpstreamDomain["LLMProviderFactory"] } : {}),
      ...(functionOf(reasoning?.["createStoreTurnIndex"]) !== undefined ? { createStoreTurnIndex: functionOf(reasoning?.["createStoreTurnIndex"]) } : {}),
      ...(functionOf(reasoning?.["createFileTrustedLockReader"]) !== undefined ? { createFileTrustedLockReader: functionOf(reasoning?.["createFileTrustedLockReader"]) } : {}),
      // R24-06: the host-shared breaker registry factory (C5-LLM-02d).
      ...(functionOf(reasoning?.["createBreakerRegistry"]) !== undefined ? { createBreakerRegistry: functionOf(reasoning?.["createBreakerRegistry"]) } : {}),
    },
    executorFactories: (() => {
      const mapped = [
        ...executorFactoriesOf(modules.execution, "execution"),
        ...executorFactoriesOf(modules.review, "review"),
      ];
      if (mapped.length > 0) return mapped;
      return [
        ...c6ExecutorFactories(modules.execution, "execution", allowTestExecutors),
        ...c6ExecutorFactories(modules.review, "review", allowTestExecutors),
      ];
    })(),
  };
}
