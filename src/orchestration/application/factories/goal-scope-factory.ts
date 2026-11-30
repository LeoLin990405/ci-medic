import { createFactory, GoalId, type Factory } from "../../../shared-kernel/index.js";
import type { DisposeFacts, ExecutorDisposable, GoalScopeOptions, LifetimeScope, ScopeResource } from "../../ports/lifetime-scope.js";
import { coded } from "./errors.js";
import { releaseConfirmed, terminalConfirmed } from "./scope-policy.js";

function openScope(goal_id: string, log: GoalScopeOptions["log"]): LifetimeScope {
  const resources: ScopeResource[] = [];
  const executorResources: ExecutorDisposable[] = [];
  let disposingExecutors: Promise<void> | undefined;
  let disposed = false;
  return {
    goal_id,
    register(resource): void {
      if (disposed) return;
      if ("dispose" in resource) executorResources.push(resource);
      else resources.push(resource);
    },
    disposeExecutorResources(facts): Promise<void> | undefined {
      if (executorResources.length === 0 || !terminalConfirmed(facts)) return undefined;
      const retainWorkspace = facts.terminal === "stopped";
      disposingExecutors ??= Promise.resolve().then(async () => {
        while (executorResources.length > 0) {
          await executorResources[0]!.dispose({ retainWorkspace });
          executorResources.shift();
        }
      }).finally(() => { disposingExecutors = undefined; });
      return disposingExecutors;
    },
    dispose(facts: DisposeFacts): { disposed: boolean } {
      if (disposed) return { disposed: true };
      if (!terminalConfirmed(facts) || executorResources.length > 0) return { disposed: false };
      releaseConfirmed(resources, facts.terminal);
      disposed = true;
      log?.("scope.disposed", { goal_id });
      return { disposed: true };
    },
  };
}

function isRecord(config: unknown): config is Record<string, unknown> {
  return typeof config === "object" && config !== null && !Array.isArray(config);
}

export interface GoalScopeFactory {
  create(goal_id: string): LifetimeScope;
  helper: Factory<LifetimeScope>;
}

export function createGoalScopeFactory(options: GoalScopeOptions = {}): GoalScopeFactory {
  const open = new Map<string, LifetimeScope>();
  const helper = createFactory<LifetimeScope>("GoalScope");

  function remember(goalId: string): LifetimeScope {
    const existing = open.get(goalId);
    if (existing) return existing;
    const scope = openScope(goalId, options.log);
    open.set(goalId, scope);
    return scope;
  }

  helper.register("memory", {
    validate(config: unknown) {
      if (!isRecord(config) || typeof config["goal_id"] !== "string") return [{ path: "/goal_id" }];
      try {
        GoalId.parse(config["goal_id"]);
        return [];
      } catch {
        return [{ path: "/goal_id" }];
      }
    },
    create(config: unknown) {
      const goalId = GoalId.parse((config as { goal_id: string }).goal_id).toString();
      const port = remember(goalId);
      let released = false;
      return {
        port,
        dispose() {
          if (released) return;
          released = true;
          if (open.get(goalId) === port) open.delete(goalId);
        },
      };
    },
    exampleConfig: () => ({ goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV" }),
  });

  return {
    helper,
    create(goal_id: string): LifetimeScope {
      let parsed: string;
      try {
        parsed = GoalId.parse(goal_id).toString();
      } catch {
        throw coded("factory_invalid_config", "/goal_id");
      }
      return remember(parsed);
    },
  };
}
