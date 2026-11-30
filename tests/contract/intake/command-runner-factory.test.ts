// Contract test for CommandRunnerFactory (C1-ARCH-02, C7-CLI-05a, C7-INT-02).
import { describe, expect, it, vi } from "vitest";
import { CommandRunnerFactory } from "../../../src/intake/index.js";

function errorCodeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    const e = err as { code?: string; message?: string };
    return `${e.code ?? ""} ${e.message ?? ""}`;
  }
  return "(no error)";
}

describe("CommandRunnerFactory contract (C1-ARCH-02)", () => {
  it("registers host and fake kinds, validates config, blocks fake in production, and disposes idempotently", async () => {
    expect(CommandRunnerFactory.kinds()).toEqual(["host", "fake"]);

    expect(errorCodeOf(() => CommandRunnerFactory.create("sandbox", {}))).toContain("factory_unknown_kind");
    const invalid = errorCodeOf(() => CommandRunnerFactory.create("host", { timeoutMs: -5 }));
    expect(invalid).toContain("factory_invalid_config");
    expect(invalid).toContain("/timeoutMs");
    expect(invalid).not.toContain("-5");

    const hostCreated = CommandRunnerFactory.create("host", CommandRunnerFactory.exampleConfig("host"));
    expect(typeof hostCreated.port.run).toBe("function");
    await hostCreated.dispose?.();
    await hostCreated.dispose?.();

    vi.stubEnv("NODE_ENV", "production");
    try {
      expect(errorCodeOf(() => CommandRunnerFactory.create("fake", {}))).toContain("factory_fake_in_production");
    } finally {
      vi.unstubAllEnvs();
    }

    vi.stubEnv("NODE_ENV", "test");
    try {
      const fakeCreated = CommandRunnerFactory.create("fake", CommandRunnerFactory.exampleConfig("fake"));
      expect(typeof fakeCreated.port.run).toBe("function");
      await fakeCreated.dispose?.();
      await fakeCreated.dispose?.();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
