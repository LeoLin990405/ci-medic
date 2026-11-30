export type ScopeResource =
  | { type: "launcher"; id: string; end: () => void }
  | { type: "process"; id: string; end: () => void }
  | { type: "review_scratch"; id: string; remove: () => void }
  | { type: "worker_workspace"; id: string; remove: () => void };

export interface ExecutorDisposable {
  dispose(options?: { retainWorkspace?: boolean }): void | Promise<void>;
}

export interface CommandFact {
  status: "pending" | "running" | "done" | "dead";
  error_code?: string;
  confirmed_gone?: boolean;
  task_id?: string;
  kind?: string;
  /** R23-03: the claim generation and rearm count this receipt belongs to (C2-CMD-07). */
  gen?: number;
  rearm_count?: number;
}

export interface DisposeFacts {
  terminal: "finished" | "stopped" | null;
  commands: readonly CommandFact[];
}

export interface LifetimeScope {
  goal_id: string;
  register(resource: ScopeResource | ExecutorDisposable): void;
  disposeExecutorResources(facts: DisposeFacts): Promise<void> | undefined;
  dispose(facts: DisposeFacts): { disposed: boolean };
}

export interface GoalScopeOptions {
  log?: (message: string, fields: { goal_id: string }) => void;
}
