// Composition root -> `./execution/index.js`. `R37_FAULT=executor` makes the second kind invalid.
import { executionFactories, log } from "./r7-main-world.js";

const MARKER = "/tmp/r37-secret-marker";
const factories = executionFactories();

if (process.env["R37_FAULT"] === "executor") {
  const stop = factories.stop_worker;
  if (stop !== undefined) {
    stop.create = (kind: string, config: unknown) => {
      log({ call: "executor.create", kind: "stop_worker", implementation: kind, config });
      const secret = process.env["DATABASE_URL"] ?? "";
      throw Object.assign(new Error(`invalid executor ${secret} ${MARKER}`), { exitCode: 78 });
    };
  }
}

export const CommandExecutorFactories = factories;
export const contextId = "execution";
