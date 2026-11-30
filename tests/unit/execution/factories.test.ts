// D1 unit tests: WorkerRunnerFactory (C6-FAC-01) and SandboxFactory (C6-FAC-02) contract tests.
import { describe, expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const WORKER_FAC = "src/execution/adapters/worker-runner-factory.ts";
const SANDBOX_FAC = "src/execution/adapters/sandbox-factory.ts";

interface GenericFactory {
  kinds(): string[];
  exampleConfig(kind: string): unknown;
  register(kind: string, reg: { validate: (c: unknown) => Array<{ path: string }>; create: (c: unknown) => { port: unknown } }): void;
  create(kind: string, config: unknown): { port: Record<string, unknown>; dispose?: () => void | Promise<void> };
}

function errorText(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    const err = error as { code?: string; message?: string };
    return `${err.code ?? ""} ${err.message ?? ""}`;
  }
  return "(no error)";
}

describe("WorkerRunnerFactory and SandboxFactory contracts (D1)", () => {
  it("WorkerRunnerFactory registers mock and fake, rejects claude-code, invalid config, duplicate, and production fake", async () => {
    const createWorkerRunnerFactory = await importOrFail<() => GenericFactory>(WORKER_FAC, "createWorkerRunnerFactory");
    const factory = createWorkerRunnerFactory();
    expect(factory.kinds().sort()).toEqual(["fake", "mock"]);

    // Unknown kind (claude-code is c6b)
    expect(errorText(() => factory.create("claude-code", {}))).toContain("factory_unknown_kind");

    // Invalid config reports field path only, never secret values
    const invalid = errorText(() => factory.create("mock", { dataDir: 123, secret: "sk-ant-topsecretvalue123456" }));
    expect(invalid).toContain("factory_invalid_config");
    expect(invalid).toContain("/dataDir");
    expect(invalid).not.toContain("sk-ant-topsecretvalue");

    // Duplicate registration fails start-up
    expect(errorText(() => factory.register("mock", { validate: () => [], create: () => ({ port: {} }) }))).toContain("factory_duplicate_kind");

    // Production fake rejected
    vi.stubEnv("NODE_ENV", "production");
    try {
      expect(errorText(() => factory.create("fake", {}))).toContain("factory_fake_in_production");
    } finally {
      vi.unstubAllEnvs();
    }

    // Valid creation does no IO and returns a runner port with start()
    vi.stubEnv("NODE_ENV", "test");
    try {
      for (const kind of factory.kinds()) {
        const created = factory.create(kind, factory.exampleConfig(kind));
        expect(typeof created.port["start"]).toBe("function");
        await created.dispose?.();
        await created.dispose?.();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("SandboxFactory registers worktree and fake, rejects container, invalid config, duplicate, and production fake", async () => {
    const createSandboxFactory = await importOrFail<() => GenericFactory>(SANDBOX_FAC, "createSandboxFactory");
    const factory = createSandboxFactory();
    expect(factory.kinds().sort()).toEqual(["fake", "worktree"]);

    expect(errorText(() => factory.create("container", {}))).toContain("factory_unknown_kind");

    const invalid = errorText(() => factory.create("worktree", {}));
    expect(invalid).toContain("factory_invalid_config");
    expect(invalid).toContain("/dataDir");

    expect(errorText(() => factory.register("worktree", { validate: () => [], create: () => ({ port: {} }) }))).toContain("factory_duplicate_kind");

    vi.stubEnv("NODE_ENV", "production");
    try {
      expect(errorText(() => factory.create("fake", {}))).toContain("factory_fake_in_production");
    } finally {
      vi.unstubAllEnvs();
    }

    vi.stubEnv("NODE_ENV", "test");
    try {
      for (const kind of factory.kinds()) {
        const created = factory.create(kind, factory.exampleConfig(kind));
        expect(typeof created.port["prepare"]).toBe("function");
        await created.dispose?.();
        await created.dispose?.();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
