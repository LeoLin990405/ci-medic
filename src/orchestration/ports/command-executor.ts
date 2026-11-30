// Executor port. C6 supplies the three implementations. C4 only registers them.
export const EXECUTOR_KINDS = ["start_worker", "stop_worker", "run_review"] as const;

export type ExecutorKind = (typeof EXECUTOR_KINDS)[number];

export const EXECUTOR_HARD_DEADLINE_MS: Record<ExecutorKind, number> = {
  start_worker: 690_000,
  run_review: 360_000,
  stop_worker: 15_000,
};

export interface CommandExecutor {
  kind: ExecutorKind;
  hard_deadline_ms: number;
  execute(cmd: unknown, ctx: unknown): Promise<unknown>;
  recover(cmd: unknown, prior: unknown, ctx: unknown): Promise<unknown>;
  cleanup(cmd: unknown, ctx: unknown): Promise<{ confirmed_gone: boolean }>;
}
