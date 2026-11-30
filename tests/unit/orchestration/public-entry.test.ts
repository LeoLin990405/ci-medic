// The acceptance harness loads these three names from the public orchestration entry.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

it("publishes CommandExecutorRegistry, FaultsFactory, and GoalScopeFactory", async () => {
  const CommandExecutorRegistry = await importOrFail("src/orchestration/index.ts", "CommandExecutorRegistry");
  const FaultsFactory = await importOrFail("src/orchestration/index.ts", "FaultsFactory");
  const GoalScopeFactory = await importOrFail("src/orchestration/index.ts", "GoalScopeFactory");
  expect(typeof CommandExecutorRegistry).toBe("function");
  expect(typeof FaultsFactory).toBe("function");
  expect(typeof GoalScopeFactory).toBe("function");
  expect(CommandExecutorRegistry().kinds()).toEqual([]);
  expect(typeof FaultsFactory({ nodeEnv: "test" }).create).toBe("function");
  expect(typeof GoalScopeFactory().create).toBe("function");
});
