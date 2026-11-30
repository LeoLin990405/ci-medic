// C6-FAC-01 and C6-FAC-02 — frozen factory contracts.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { aHostEnv, someTokens } from "../../helpers/builders.js";
import { startHost, writeScript } from "../../helpers/host.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { execution } from "../../helpers/c6/sut.js";

const tmp = useTmpDirs();
const VALID_RUNNER = { mode: "patch", patch: ["step-1.diff"] };
const VALID_SANDBOX = { base_commit: "a".repeat(40), workspace_ref: "ws/task-1" };

function thrown(fn: () => unknown): string {
  try {
    fn();
    return "no error";
  } catch (error) {
    const typed = error as { code?: string; message?: string };
    return `${typed.code ?? ""} ${typed.message ?? ""}`;
  }
}

const FAC01A = "C6-FAC-01a worker runner factory contract";
it(`Scenario: ${FAC01A} [a]`, async () => {
  const factory = await execution("WorkerRunnerFactory");
  const before = process.pid;
  const runner = factory.create("mock", VALID_RUNNER);
  expect(process.pid).toBe(before);
  expect(runner.start).toBeTypeOf("function");
  const { handle, dispose } = await runner.start();
  expect(handle).toBeDefined();
  expect(dispose).toBeTypeOf("function");
  await dispose();
  if (handle.pid) expect(() => process.kill(handle.pid, 0)).toThrow();
});

it(`Scenario: ${FAC01A} [b]`, async () => {
  const factory = await execution("WorkerRunnerFactory");
  const message = thrown(() => factory.create("mock", {}));
  expect(message).toContain("factory_invalid_config");
  expect(message).not.toContain("step-1.diff");
});

it(`Scenario: ${FAC01A} [c]`, async () => {
  const factory = await execution("WorkerRunnerFactory");
  expect(thrown(() => factory.create("claude-code", VALID_RUNNER))).toContain("factory_unknown_kind");
});

it(`Scenario: ${FAC01A} [d]`, async () => {
  const factory = await execution("WorkerRunnerFactory");
  vi.stubEnv("NODE_ENV", "production");
  try {
    expect(thrown(() => factory.create("fake", VALID_RUNNER))).toContain("factory_fake_in_production");
  } finally {
    vi.unstubAllEnvs();
  }
});

it(`Scenario: ${FAC01A} [e]`, () => {
  for (const variant of [
    { row: "real-only", flags: { CIMEDIC_FLAG_WORKER_REAL: "true" }, message: "worker.real requires sandbox.container" },
    { row: "both-on", flags: { CIMEDIC_FLAG_WORKER_REAL: "true", CIMEDIC_FLAG_SANDBOX_CONTAINER: "true" }, message: "worker.real requires c6b" },
  ]) {
    const dir = tmp(`fac01a-${variant.row}`);
    const env = { ...aHostEnv(writeScript(dir), someTokens(variant.row)), ...variant.flags };
    const result = startHost(env, join(tmp(`fac01a-${variant.row}-home`), "home"));
    expect(result.code, result.stderr.slice(0, 2000)).toBe(78);
    expect(result.stderr).toContain(variant.message);
    expect(result.stderr).not.toContain("factory_unknown_kind");
  }
});

it(`Scenario: ${FAC01A} [f]`, () => {
  const dir = tmp("fac01a-f");
  const env = { ...aHostEnv(writeScript(dir), someTokens("f")), CIMEDIC_WORKER_KIND: "codex" };
  const result = startHost(env, join(tmp("fac01a-f-home"), "home"));
  expect(result.code, result.stderr.slice(0, 2000)).toBe(78);
  expect(result.stderr).toContain("worker codex not implemented");
});

const FAC02A = "C6-FAC-02a sandbox factory contract";
it(`Scenario: ${FAC02A} [a]`, async () => {
  const factory = await execution("SandboxFactory");
  const sandbox = factory.create("worktree", VALID_SANDBOX);
  const { workspace, dispose } = await sandbox.prepare({ task_id: "t_01JD0000000000000000000T1" });
  expect(existsSync(workspace)).toBe(true);
  await dispose();
  expect(existsSync(workspace)).toBe(false);
});

it(`Scenario: ${FAC02A} [b]`, async () => {
  const factory = await execution("SandboxFactory");
  expect(thrown(() => factory.create("container", VALID_SANDBOX))).toContain("factory_unknown_kind");
});

it(`Scenario: ${FAC02A} [c]`, async () => {
  const factory = await execution("SandboxFactory");
  vi.stubEnv("NODE_ENV", "production");
  try {
    expect(thrown(() => factory.create("fake", VALID_SANDBOX))).toContain("factory_fake_in_production");
  } finally {
    vi.unstubAllEnvs();
  }
});

it(`Scenario: ${FAC02A} [d]`, () => {
  const dir = tmp("fac02a-d");
  const env = { ...aHostEnv(writeScript(dir), someTokens("d")), CIMEDIC_FLAG_SANDBOX_CONTAINER: "true" };
  const result = startHost(env, join(tmp("fac02a-d-home"), "home"));
  expect(result.code, result.stderr.slice(0, 2000)).toBe(78);
  expect(result.stderr).toContain("sandbox.container requires c6b");
});
