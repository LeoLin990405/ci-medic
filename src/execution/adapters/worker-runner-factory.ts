// WorkerRunnerFactory (C6-FAC-01, C1-ARCH-02, design §2 5.6).
// Explicit registry: `mock`, `fake`. Unknown kinds (including `claude-code` until c6b) fail with factory_unknown_kind.
// Zero IO in create(); IO happens only when the returned runner's start() is called.
import { createFactory, type Factory, type FieldError } from "../../shared-kernel/index.js";
import type { FakeWorkerRunnerConfig, MockWorkerRunnerConfig, WorkerRunner } from "../ports/worker-runner.js";
import { createConfiguredFakeWorkerRunner, createMockWorkerRunner } from "./worker/mock/mock-runner.js";

function validateMockConfig(config: unknown): FieldError[] {
  if (!config || typeof config !== "object") return [{ path: "/dataDir" }];
  const rec = config as Record<string, unknown>;
  const errors: FieldError[] = [];
  if (typeof rec["dataDir"] !== "string" || rec["dataDir"].length === 0) {
    errors.push({ path: "/dataDir" });
  }
  return errors;
}

export function createWorkerRunnerFactory(
  mockCreator: (config: MockWorkerRunnerConfig) => WorkerRunner = createMockWorkerRunner,
): Factory<WorkerRunner> {
  const factory = createFactory<WorkerRunner>("WorkerRunner");

  factory.register("mock", {
    validate: validateMockConfig,
    create(config) {
      const runner = mockCreator(config as MockWorkerRunnerConfig);
      return {
        port: runner,
        dispose: () => undefined,
      };
    },
    exampleConfig: () => ({ dataDir: "./data" }),
  });

  factory.register("fake", {
    validate: () => [],
    create(config) {
      return {
        port: createConfiguredFakeWorkerRunner(config as FakeWorkerRunnerConfig | undefined),
        dispose: () => undefined,
      };
    },
    exampleConfig: () => ({}),
  });

  return factory;
}

export const WorkerRunnerFactory: Factory<WorkerRunner> = createWorkerRunnerFactory();
