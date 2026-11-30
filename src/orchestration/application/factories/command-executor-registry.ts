import { createFactory, type Factory, type Registration } from "../../../shared-kernel/index.js";
import { EXECUTOR_KINDS, type CommandExecutor } from "../../ports/command-executor.js";
import { coded } from "./errors.js";

export function createCommandExecutorRegistry(): Factory<CommandExecutor> {
  const inner = createFactory<CommandExecutor>("CommandExecutor");
  return {
    register(kind: string, registration: Registration<CommandExecutor>): void {
      if (!(EXECUTOR_KINDS as readonly string[]).includes(kind)) {
        throw coded("factory_unknown_kind", `unexpected executor kind ${kind}`);
      }
      inner.register(kind, registration);
    },
    kinds(): string[] {
      return inner.kinds();
    },
    exampleConfig(kind: string): unknown {
      return inner.exampleConfig(kind);
    },
    create(kind: string, config: unknown) {
      return inner.create(kind, config);
    },
  };
}
