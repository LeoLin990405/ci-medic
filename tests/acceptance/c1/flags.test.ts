// C1-FLAG-01 (specs/config-and-flags.md)
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { useTmpDirs } from "../../helpers/repo.js";
import { fakes, infra, validate } from "../../helpers/sut.js";
import { EVENT_PAYLOAD, FLAGS, aHostEnv } from "../../helpers/builders.js";
import { hasStack, loadConfig, startHost, writeScript } from "../../helpers/host.js";
import { synth } from "../../helpers/synth.js";

const tmp = useTmpDirs();

function env(label: string, extra: Record<string, string> = {}): Record<string, string> {
  const dir = tmp(label);
  return { ...aHostEnv(writeScript(dir)), CIMEDIC_DATA_DIR: join(dir, "data"), ...extra };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function flagsFor(e: Record<string, string>, fileText: string | null = null, opts: Record<string, unknown> = {}): Promise<any> {
  const loaded = await loadConfig(e, fileText);
  if (!loaded.ok) throw new Error(`config rejected: ${loaded.message}`);
  const createFlags = await infra("createFlags");
  return createFlags(loaded.config, opts);
}

// ---------- C1-FLAG-01a ----------
const FLAG01A = "C1-FLAG-01a flag defaults, precedence and validation";

it(`Scenario: ${FLAG01A} [defaults]`, async () => {
  const flags = await flagsFor(env("flag-defaults"));
  for (const name of FLAGS) {
    const v = flags.isEnabled(name);
    expect(v instanceof Promise, `${name} is synchronous`).toBe(false);
    expect(v, name).toBe(false);
  }
});

it(`Scenario: ${FLAG01A} [precedence]`, async () => {
  const dir = tmp("flag-precedence");
  const file = join(dir, "config.yaml");
  const yaml = "flags:\n  workflow.large: true\n";
  writeFileSync(file, yaml);
  const withEnv = await flagsFor(env("flag-prec-1", { CIMEDIC_CONFIG: file, CIMEDIC_FLAG_WORKFLOW_LARGE: "false" }), yaml);
  expect(withEnv.isEnabled("workflow.large")).toBe(false);
  const fileOnly = await flagsFor(env("flag-prec-2", { CIMEDIC_CONFIG: file }), yaml);
  expect(fileOnly.isEnabled("workflow.large")).toBe(true);
});

const HOST_REFUSALS: Array<{ row: string; extra: Record<string, string>; stderr: string }> = [
  { row: "unknown", extra: { CIMEDIC_FLAG_WORKFLOW_HUGE: "true" }, stderr: "unknown flag workflow.huge" },
  { row: "c-level", extra: { CIMEDIC_FLAG_REVIEW_LLM: "true" }, stderr: "flag review.llm not implemented" },
  {
    row: "real-needs-container",
    extra: { CIMEDIC_FLAG_WORKER_REAL: "true", ANTHROPIC_API_KEY: synth.anthropicKey("flag"), CIMEDIC_WORKER_MODEL: "worker-model" },
    stderr: "worker.real requires sandbox.container",
  },
];

for (const h of HOST_REFUSALS) {
  it(`Scenario: ${FLAG01A} [${h.row}]`, () => {
    const r = startHost(env(`flag-${h.row}`, h.extra), join(tmp(`flag-${h.row}-home`), "home"));
    expect(r.code, r.stderr.slice(0, 2000)).toBe(78);
    expect(r.stderr).toContain(h.stderr);
  }, 60_000);
}

it(`Scenario: ${FLAG01A} [order]`, () => {
  // v6 (#9): several faults at once; each start-up reports only the first, then the first fault is removed.
  const steps: Array<{ extra: Record<string, string>; expected: string }> = [
    { extra: { CIMEDIC_MAX_WORKER: "3", CIMEDIC_FLAG_REVIEW_LLM: "true", CIMEDIC_FLAG_WORKER_REAL: "true" }, expected: "unknown key CIMEDIC_MAX_WORKER" },
    { extra: { CIMEDIC_FLAG_REVIEW_LLM: "true", CIMEDIC_FLAG_WORKER_REAL: "true" }, expected: "flag review.llm not implemented" },
    { extra: { CIMEDIC_FLAG_WORKER_REAL: "true" }, expected: "worker.real requires sandbox.container" },
    { extra: { CIMEDIC_FLAG_WORKER_REAL: "true", CIMEDIC_FLAG_SANDBOX_CONTAINER: "true" }, expected: "worker.real requires c6b" },
  ];
  const all = steps.map((s) => s.expected);
  for (const [i, s] of steps.entries()) {
    const r = startHost(env(`flag-order-${i}`, s.extra), join(tmp(`flag-order-${i}-home`), "home"));
    expect(r.code, `step ${i + 1}: ${r.stderr.slice(0, 1000)}`).toBe(78);
    expect(r.stderr, `step ${i + 1}`).toContain(s.expected);
    for (const other of all.filter((t) => t !== s.expected)) expect(r.stderr, `step ${i + 1} reports only the first failure`).not.toContain(other);
  }
}, 240_000);

it(`Scenario: ${FLAG01A} [snapshot]`, async () => {
  const flags = await flagsFor(env("flag-snapshot", { CIMEDIC_FLAG_WORKFLOW_LARGE: "true" }));
  const snap = flags.flagsSnapshot();
  expect(Object.keys(snap).sort()).toEqual([...FLAGS].sort());
  for (const name of FLAGS) expect(snap[name], name).toBe(name === "workflow.large");
  const payload = { ...EVENT_PAYLOAD["goal.received"](), flags_snapshot: snap };
  const r = await validate("events/goal.received.v1.schema.json", payload);
  expect(r.ok, JSON.stringify(r.errors)).toBe(true);
});

// ---------- C1-FLAG-01b ----------
const FLAG01B = "C1-FLAG-01b flag evaluation failures fail closed for security flags";

/** A fake OpenFeature server provider that reports an error for `failFlag` and can delay initialisation. */
function fakeProvider(opts: { failFlag?: string; initDelayMs?: number }) {
  const resolve = (flagKey: string, defaultValue: unknown) =>
    flagKey === opts.failFlag
      ? { value: defaultValue, reason: "ERROR", errorCode: "GENERAL", errorMessage: "fake provider failure" }
      : { value: false, reason: "STATIC" };
  return {
    metadata: { name: "fake-provider" },
    runsOn: "server",
    hooks: [],
    initialize: () => new Promise<void>((r) => setTimeout(r, opts.initDelayMs ?? 0)),
    resolveBooleanEvaluation: async (k: string, d: boolean) => resolve(k, d),
    resolveStringEvaluation: async (k: string, d: string) => resolve(k, d),
    resolveNumberEvaluation: async (k: string, d: number) => resolve(k, d),
    resolveObjectEvaluation: async (k: string, d: unknown) => resolve(k, d),
  };
}

async function startupFailure(provider: unknown, logger?: unknown): Promise<{ message: string; exitCode: unknown; elapsedMs: number }> {
  const started = Date.now();
  try {
    await flagsFor(env("flag01b"), null, { provider, ...(logger ? { logger } : {}) });
  } catch (e) {
    const err = e as { message?: string; exitCode?: unknown };
    if (/^missing (module|export) /.test(String(err.message))) throw e;
    return { message: String(err.message), exitCode: err.exitCode, elapsedMs: Date.now() - started };
  }
  return { message: "(started)", exitCode: undefined, elapsedMs: Date.now() - started };
}

it(`Scenario: ${FLAG01B} [security-error]`, async () => {
  const f = await startupFailure(fakeProvider({ failFlag: "sandbox.container" }));
  expect(f.exitCode).toBe(78);
  expect(f.message).toContain("flag sandbox.container evaluation failed");
  expect(hasStack(f.message)).toBe(false);
});

it(`Scenario: ${FLAG01B} [security-error-2]`, async () => {
  const f = await startupFailure(fakeProvider({ failFlag: "worker.real" }));
  expect(f.exitCode).toBe(78);
  expect(f.message).toContain("flag worker.real evaluation failed");
  expect(hasStack(f.message)).toBe(false);
});

it(`Scenario: ${FLAG01B} [init-timeout]`, async () => {
  const f = await startupFailure(fakeProvider({ initDelayMs: 6000 }));
  expect(f.exitCode).toBe(78);
  expect(f.message).toContain("flag provider init timeout");
  expect(f.elapsedMs).toBeLessThan(6000);
  expect(hasStack(f.message)).toBe(false);
}, 20_000);

it(`Scenario: ${FLAG01B} [other-error]`, async () => {
  const createFakeLogger = await fakes("createFakeLogger");
  const logger = createFakeLogger();
  const flags = await flagsFor(env("flag-other"), null, { provider: fakeProvider({ failFlag: "telemetry.otlp" }), logger });
  expect(flags.isEnabled("telemetry.otlp")).toBe(false);
  const warns = (logger.records as Array<{ level: string; msg: string; detail?: { flag?: string } }>).filter((r) => r.msg === "flag_eval_failed");
  expect(warns).toHaveLength(1);
  expect(warns[0]?.level).toBe("warn");
  expect(warns[0]?.detail?.flag).toBe("telemetry.otlp");
  expect(hasStack(JSON.stringify(logger.records))).toBe(false);
});
