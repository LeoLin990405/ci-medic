import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRuntimeFactory, type GoalView, type SecretProvider } from "../../../src/reasoning/index.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

function thrown(fn: () => unknown): { code: string; message: string } {
  try {
    fn();
    return { code: "", message: "(no error)" };
  } catch (err) {
    const error = err as { code?: string; message?: string };
    return { code: error.code ?? "", message: error.message ?? "" };
  }
}

function without(source: object, key: string): object {
  const copy = { ...source };
  delete (copy as Record<string, unknown>)[key];
  return copy;
}

describe("R52-05: AgentRuntimeFactory.create validates every required port method", () => {
  for (const kind of ["pi", "scripted"] as const) {
    it(`${kind}: missing secrets.allValues is factory_invalid_config /secrets/allValues`, () => {
      vi.stubEnv("NODE_ENV", "test");
      const cfg = AgentRuntimeFactory.exampleConfig(kind) as { secrets: SecretProvider };
      const err = thrown(() =>
        AgentRuntimeFactory.create(kind, { ...cfg, secrets: without(cfg.secrets, "allValues") }),
      );
      expect(err.code).toBe("factory_invalid_config");
      expect(err.message).toBe("factory_invalid_config /secrets/allValues");
    });

    it(`${kind}: missing goalView.getTaskResult is factory_invalid_config /goalView/getTaskResult`, () => {
      vi.stubEnv("NODE_ENV", "test");
      const cfg = AgentRuntimeFactory.exampleConfig(kind) as { goalView: GoalView };
      const err = thrown(() =>
        AgentRuntimeFactory.create(kind, { ...cfg, goalView: without(cfg.goalView, "getTaskResult") }),
      );
      expect(err.code).toBe("factory_invalid_config");
      expect(err.message).toBe("factory_invalid_config /goalView/getTaskResult");
    });

    it(`${kind}: missing goalView.readPointer is factory_invalid_config /goalView/readPointer`, () => {
      vi.stubEnv("NODE_ENV", "test");
      const cfg = AgentRuntimeFactory.exampleConfig(kind) as { goalView: GoalView };
      const err = thrown(() =>
        AgentRuntimeFactory.create(kind, { ...cfg, goalView: without(cfg.goalView, "readPointer") }),
      );
      expect(err.code).toBe("factory_invalid_config");
      expect(err.message).toBe("factory_invalid_config /goalView/readPointer");
    });
  }
});
