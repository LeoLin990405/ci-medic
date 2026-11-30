// Test executor doubles for the `src/main.ts` subprocess tests. C6 publishes one C1
// `Factory<CommandExecutor>` per executor kind; the test kind is `fake` (NODE_ENV=test only).
// `src/execution` owns `start_worker` and `stop_worker`; `src/review` owns `run_review`.
import { createFactory, type Factory } from "../../../../src/shared-kernel/index.js";
import { EXECUTOR_HARD_DEADLINE_MS, type CommandExecutor, type ExecutorKind } from "../../../../src/orchestration/ports/command-executor.js";

export function executorFactory(kind: ExecutorKind): Factory<CommandExecutor> {
  const factory = createFactory<CommandExecutor>("CommandExecutor");
  factory.register("fake", {
    validate: () => [],
    create: () => ({
      port: {
        kind,
        hard_deadline_ms: EXECUTOR_HARD_DEADLINE_MS[kind],
        async execute() {
          return { kind: "complete", drafts: [] };
        },
        async recover() {
          return { kind: "complete", drafts: [] };
        },
        async cleanup() {
          return { confirmed_gone: true };
        },
      },
      dispose: () => undefined,
    }),
    exampleConfig: () => ({}),
  });
  return factory;
}

export const CommandExecutorFactories = {
  start_worker: executorFactory("start_worker"),
  stop_worker: executorFactory("stop_worker"),
};
