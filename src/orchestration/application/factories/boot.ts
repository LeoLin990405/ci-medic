import type { Registration } from "../../../shared-kernel/index.js";
import { EXECUTOR_KINDS } from "../../ports/command-executor.js";
import type { Faults } from "../../ports/faults.js";
import { TEST_HOOKS_REFUSAL, coded } from "./errors.js";
import { createFaultsFactory } from "./faults-factory.js";

export interface BootEnv {
  nodeEnv: string;
  testFault?: string;
  testPauseDir?: string;
  executorImplementation?: "real" | "fake";
}

export interface ExecutorRegistryLike {
  kinds(): string[];
  exampleConfig(kind: string): unknown;
  create(kind: string, config: unknown): unknown;
}

export type BootResult =
  | { ok: true; exitCode: 0; ready: true; stderr: ""; faults?: Faults }
  | { ok: false; exitCode: 78; ready: false; stderr: string };

function assertTestHooks(env: BootEnv): void {
  if (env.nodeEnv === "test") return;
  if (env.testFault !== undefined || env.testPauseDir !== undefined) {
    throw coded("test_hooks", TEST_HOOKS_REFUSAL);
  }
}

function assertExecutorsRegistered(registry: ExecutorRegistryLike): void {
  const present = new Set(registry.kinds());
  for (const kind of EXECUTOR_KINDS) {
    if (!present.has(kind)) throw coded("missing_executor", `missing executor ${kind}`);
  }
}

function ready(faults?: Faults): BootResult {
  if (faults === undefined) return { ok: true, exitCode: 0, ready: true, stderr: "" };
  return { ok: true, exitCode: 0, ready: true, stderr: "", faults };
}

function refused(error: unknown): BootResult {
  const stderr = error instanceof Error ? error.message : "startup failed";
  return { ok: false, exitCode: 78, ready: false, stderr };
}

/**
 * The start-up checks that need no executor registry (C4-DSP-02): test hooks and a `fake`
 * executor implementation are refused outside `NODE_ENV=test`, and the one Faults instance is
 * created. The composition root calls this first and hands the Faults instance to the host.
 */
export function bootTestHooks(env: BootEnv, faultsKind: "none" | "env"): BootResult {
  try {
    assertTestHooks(env);
    if (env.executorImplementation === "fake" && env.nodeEnv !== "test") {
      throw coded("factory_fake_in_production", "CommandExecutor");
    }
    const faultConfig: { fault?: string; pauseDir?: string } = {};
    if (env.testFault !== undefined) faultConfig.fault = env.testFault;
    if (env.testPauseDir !== undefined) faultConfig.pauseDir = env.testPauseDir;
    const created = createFaultsFactory({ nodeEnv: env.nodeEnv }).create(faultsKind, faultConfig);
    return ready(created.port);
  } catch (error) {
    return refused(error);
  }
}

export function assembleExecutors(
  registry: { register(kind: string, registration: Registration): void },
  entries: readonly { kind: string; registration: Registration }[],
): BootResult {
  try {
    for (const entry of entries) registry.register(entry.kind, entry.registration);
    return ready();
  } catch (error) {
    return refused(error);
  }
}

/** Start-up checks for C4-DSP-02. Failure is exit 78 and `/readyz` false. */
export function bootFactories(
  env: BootEnv,
  registry: ExecutorRegistryLike,
  faultsKind: "none" | "env",
): BootResult {
  try {
    assertTestHooks(env);
    if (env.executorImplementation === "fake" && env.nodeEnv !== "test") {
      throw coded("factory_fake_in_production", "CommandExecutor");
    }
    assertExecutorsRegistered(registry);
    const faultConfig: { fault?: string; pauseDir?: string } = {};
    if (env.testFault !== undefined) faultConfig.fault = env.testFault;
    if (env.testPauseDir !== undefined) faultConfig.pauseDir = env.testPauseDir;
    const created = createFaultsFactory({ nodeEnv: env.nodeEnv }).create(faultsKind, faultConfig);
    return ready(created.port);
  } catch (error) {
    return refused(error);
  }
}
