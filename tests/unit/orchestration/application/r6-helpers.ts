import { createFactory, type Factory } from "../../../../src/shared-kernel/index.js";
import type { CommandExecutor, ExecutorKind } from "../../../../src/orchestration/ports/command-executor.js";

export function delayed<T>(value: T, useSetImmediate = true): Promise<T> {
  return new Promise((resolve) => {
    if (useSetImmediate) setImmediate(() => resolve(value));
    else resolve(value);
  });
}

export async function flushTicks(count = 8): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export const EXECUTOR_KINDS: readonly ExecutorKind[] = ["start_worker", "stop_worker", "run_review"];

const EXECUTOR_PORT = {
  kind: "start_worker" as const,
  hard_deadline_ms: 60_000,
  async execute() {
    return { kind: "complete" as const, drafts: [] as unknown[] };
  },
  async recover() {
    return { kind: "complete" as const, drafts: [] as unknown[] };
  },
  async cleanup() {
    return { confirmed_gone: true };
  },
};

export function wireTestRegistry(overrides?: Partial<typeof EXECUTOR_PORT>) {
  const port = { ...EXECUTOR_PORT, ...overrides };
  return {
    create(kind: string) {
      return { port: { ...port, kind }, dispose() {} };
    },
  };
}

export interface FakeExecutorEntry {
  source: "execution" | "review";
  kind: ExecutorKind;
  factory: Factory<CommandExecutor>;
}

/** C6-style publication for unit tests: one C1 `Factory<CommandExecutor>` per kind, kind `fake`. */
export function fakeExecutorFactoryEntries(
  overrides: Partial<Record<ExecutorKind, Partial<CommandExecutor>>> = {},
): FakeExecutorEntry[] {
  return EXECUTOR_KINDS.map((kind) => {
    const factory = createFactory<CommandExecutor>("CommandExecutor");
    factory.register("fake", {
      validate: () => [],
      create: () => ({ port: { ...EXECUTOR_PORT, ...overrides[kind], kind }, dispose: () => undefined }),
      exampleConfig: () => ({}),
    });
    return { source: kind === "run_review" ? "review" : "execution", kind, factory };
  });
}

const COMMIT_FIXTURE = "a".repeat(40);

/** C1-valid `task.created` emit draft for regression machines (C3 stepped effects). */
export function emitTaskCreatedDraft(taskId: string, role: "worker" | "reviewer"): Record<string, unknown> {
  return {
    type: "task.created",
    task_id: taskId,
    role,
    step_id: null,
    plan_version: 0,
    executor: "mock",
    objective: "fix the off-by-one",
    scope_globs: ["src/**"],
    attempt: 1,
    retry_of: null,
    workspace_ref: `ws/${taskId}`,
    base: { kind: "fixture", commit: COMMIT_FIXTURE },
  };
}

/** Phase tool table mirrored from the turn preflight, for hosts that must supply C3 `allowedTools`. */
export function formalAllowedTools(state: unknown): readonly string[] {
  const record = state !== null && typeof state === "object" ? state as Record<string, unknown> : {};
  const phase = typeof record["phase"] === "string" ? record["phase"] : "";
  const table: Record<string, readonly string[]> = {
    classify: ["classify", "stop"],
    plan: ["submit_plan", "stop"],
    dispatch: ["dispatch", "stop"],
    finalize: ["finish", "stop"],
    recover: ["retry", "replan", "stop"],
  };
  const listed = table[phase];
  return listed !== undefined ? [...listed] : [];
}

/** No-op runaway detector. A domain that already defines `detectRunaway` should spread this first. */
export function formalDetectRunaway(): undefined {
  return undefined;
}

export function minimalUpstreamDomain(store: { create: (kind: string, config: unknown) => unknown }) {
  return {
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    EventStoreFactory: {
      create(kind: string, config: unknown) {
        return store.create(kind, config);
      },
    },
    Goal: { rehydrate: () => ({ goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", kill_requested: false, terminal: false, needs_turn: false }) },
    step: () => ({ state: {}, effects: [] }),
    projection: (state: unknown) => state,
    emergencyStop: () => [],
    check: () => ({ allow: true, flags: [] }),
    AgentRuntime: { async runTurn() { return {}; } },
    ContextBuilder: { build: () => ({ prompt_version: "p", system: "s", user: "u" }) },
  };
}
