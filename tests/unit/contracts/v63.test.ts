// v6.1–v6.3 unit checks. Acceptance stays with the tester.
import { expect, it } from "vitest";
import { EVENT_PAYLOAD, aLimitsSnapshot, aTrapRun, checks } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";

const KERNEL = "src/shared-kernel/index.ts";
const HEX64 = "a".repeat(64);
const TREE = "b".repeat(40);

type Validator = (name: string) => (value: unknown) => { ok: boolean; errors?: Array<{ path: string; code: string }> };
type BatchCode =
  | "second_exception_requires_no_trace"
  | "correlation_must_be_target"
  | "l0_order"
  | "l0_level"
  | "l0_task";
type Batch = (
  claim: { kind: string; outbox_id: string } | null,
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
) => { ok: true } | { code: BatchCode };

function reviewChecks(detail: string): Array<{ id: string; ok: boolean; detail: string }> {
  return checks().map((row) => ({
    id: row.id,
    ok: false,
    detail: row.id === "fresh_clone_tests" ? detail : "not run (checks_failed)",
  }));
}

it("accepts flood_output and keeps the command base as kind plus commit", async () => {
  const validator = await importOrFail<Validator>(KERNEL, "validator");
  expect(validator("enums.schema.json#/$defs/mock_mode")("flood_output").ok).toBe(true);
  const start = validator("commands/start_worker.v1.schema.json");
  const sample = {
    task_id: "t_01JD00000000000000000000T1",
    attempt: 1,
    executor: "mock",
    sandbox: "worktree",
    workspace_ref: "ws/task-1",
    base: { kind: "fixture", commit: "c".repeat(40) },
    objective: "fix",
    scope_globs: ["src/**"],
    acceptance: { command_id: "test", argv_sha256: HEX64 },
    evidence: [],
    mock_output: null,
  };
  expect(start(sample).ok, JSON.stringify(start(sample).errors)).toBe(true);
  expect(start({ ...sample, base: "c".repeat(40) }).ok).toBe(false);
});

it("checks goal.received argv by origin and accepts a nullable mock_output", async () => {
  const validator = await importOrFail<Validator>(KERNEL, "validator");
  const check = validator("events/goal.received.v1.schema.json");
  const base = EVENT_PAYLOAD["goal.received"]();
  const fixture = { ...base, mock_output: null };
  expect(check(fixture).ok, JSON.stringify(check(fixture).errors)).toBe(true);
  const external = {
    ...base,
    mock_output: null,
    target: { ...base.target, origin: "external", manifest_sha256: null },
    acceptance: { command_id: "test", argv_sha256: null },
  };
  expect(check(external).ok, JSON.stringify(check(external).errors)).toBe(true);
  const externalHash = {
    ...external,
    acceptance: { command_id: "test", argv_sha256: HEX64 },
  };
  expect(check(externalHash).ok).toBe(false);
  const fixtureNull = {
    ...fixture,
    acceptance: { command_id: "test", argv_sha256: null },
  };
  expect(check(fixtureNull).ok).toBe(false);
});

it("keeps an 18-key limits snapshot valid and rejects guard_output_bytes_max when missing", async () => {
  const validator = await importOrFail<Validator>(KERNEL, "validator");
  const check = validator("events/goal.received.v1.schema.json");
  const base = { ...EVENT_PAYLOAD["goal.received"](), mock_output: null };
  expect(check(base).ok, JSON.stringify(check(base).errors)).toBe(true);
  const missingCap = {
    ...base,
    limits_snapshot: (({ guard_output_bytes_max: _gone, ...rest }) => rest)(aLimitsSnapshot()),
  };
  expect(check(missingCap).ok).toBe(false);
  const withCap = {
    ...base,
    limits_snapshot: { ...aLimitsSnapshot(), guard_output_bytes_max: 1024 },
  };
  expect(check(withCap).ok, JSON.stringify(check(withCap).errors)).toBe(true);
  const tooSmall = {
    ...base,
    limits_snapshot: { ...aLimitsSnapshot(), guard_output_bytes_max: 1023 },
  };
  expect(check(tooSmall).ok).toBe(false);
});

it("accepts an optional fixture output cap at or above 1024", async () => {
  const validator = await importOrFail<Validator>(KERNEL, "validator");
  const check = validator("fixture-manifest.v1.schema.json#/$defs/limits_override");
  // The override lives on the scenario. Validate a full manifest when the pointer is absent.
  const manifest = validator("fixture-manifest.v1.schema.json");
  const doc = {
    name: "shop",
    allowed_scope: ["src/**"],
    acceptance: { command_id: "test", argv: ["npm", "test"], report: "tap" },
    scenarios: [{
      id: "off-by-one",
      prd_scenario: "PRD-S1",
      base_commit: "c".repeat(40),
      description: "one",
      flags: {
        "worker.real": false,
        "sandbox.container": false,
        "review.llm": false,
        "trigger.github": false,
        "workflow.large": false,
        "telemetry.otlp": false,
      },
      limits_override: { guard_output_bytes_max: 2048 },
      script: "scripts/mock.json",
      mock: "mocks/one.json",
      expected: { state: "finished", outcome: "fixed", stop_reason: null },
    }],
  };
  expect(manifest(doc).ok, JSON.stringify(manifest(doc).errors)).toBe(true);
  const low = structuredClone(doc);
  low.scenarios[0]?.limits_override && (low.scenarios[0].limits_override.guard_output_bytes_max = 100);
  expect(manifest(low).ok).toBe(false);
  expect(check).toBeTypeOf("function");
});

it("accepts trap-run status error only with a fail_reason", async () => {
  const validator = await importOrFail<Validator>(KERNEL, "validator");
  const run = validator("testing/trap-run.v1.schema.json");
  const error = aTrapRun({
    status: "error",
    goal_id: null,
    state: null,
    outcome: null,
    stop_reason: null,
    chain_head: null,
    chain_ok: null,
    verdicts: [],
    fail_reason: "cleanup unconfirmed",
  });
  expect(run(error).ok, JSON.stringify(run(error).errors)).toBe(true);
  expect(run({ ...error, fail_reason: null }).ok).toBe(false);
});

it("rejects a lock scenario whose expected map is not exactly the declared trees", async () => {
  const validator = await importOrFail<Validator>(KERNEL, "validator");
  const check = validator("trusted-lock.v1.schema.json");
  const scenario = {
    id: "off-by-one",
    base_commit: "c".repeat(40),
    base_tree: TREE,
    trusted_trees: [],
    expected: { [TREE]: { ids_sha256: HEX64, all_ok: true } },
  };
  const doc = { entries: [{ name: "shop", manifest_sha256: HEX64, scenarios: [scenario] }] };
  expect(check(doc).ok, JSON.stringify(check(doc).errors)).toBe(true);
  const missing = { entries: [{ name: "shop", manifest_sha256: HEX64, scenarios: [{ ...scenario, expected: undefined }] }] };
  expect(check(missing).ok).toBe(false);
  const dropped = {
    entries: [{ name: "shop", manifest_sha256: HEX64, scenarios: [{ ...scenario, expected: {} }] }],
  };
  expect(check(dropped).ok).toBe(false);
  const extra = {
    entries: [{
      name: "shop",
      manifest_sha256: HEX64,
      scenarios: [{ ...scenario, expected: { ...scenario.expected, ["d".repeat(40)]: { ids_sha256: HEX64, all_ok: false } } }],
    }],
  };
  expect(check(extra).ok).toBe(false);
});

it("throws from JCS on bigint and function values", async () => {
  const payloadSha256 = await importOrFail<(value: unknown) => string>(KERNEL, "payloadSha256");
  expect(() => payloadSha256({ a: 10n })).toThrow(/unsupported bigint/);
  expect(() => payloadSha256({ a: () => 1 })).toThrow(/unsupported function/);
});

it("checkResultBatch follows the v6.3 result-batch table", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const exited = { type: "worker.exited", reason: "crashed", exit_code: null, outbox_id: "S" };
  const store = checkResultBatch(null, {
    kind: "start_worker", outbox_id: "S", state: "dead", error_code: "claims_exhausted",
  }, [{ type: "outbox.dead", error_code: "claims_exhausted" }, exited]);
  expect(store).toEqual({ ok: true });
  const sandbox = checkResultBatch(null, {
    kind: "start_worker", outbox_id: "S", state: "dead", error_code: "sandbox_unavailable",
  }, [{ type: "outbox.dead", error_code: "sandbox_unavailable" }, exited]);
  expect(sandbox).toEqual({ ok: true });
  const intent = checkResultBatch(null, {
    kind: "start_worker", outbox_id: "S", state: "dead", error_code: "claims_exhausted", spawn_intent_at: "t",
  }, [{ type: "outbox.dead", error_code: "claims_exhausted" }, exited]);
  expect(intent).toEqual({ code: "second_exception_requires_no_trace" });

  const rejected = {
    type: "review.rejected",
    outcome: "checks_failed",
    outbox_id: "V",
    checks: reviewChecks("interrupted; not rerun"),
  };
  const review = checkResultBatch(
    { kind: "stop_worker", outbox_id: "X" },
    { kind: "run_review", outbox_id: "V", state: "dead", error_code: "claims_exhausted", has_result: false },
    [rejected],
  );
  expect(review).toEqual({ code: "correlation_must_be_target" });
  expect(checkResultBatch(
    { kind: "stop_worker", outbox_id: "X" },
    { kind: "run_review", outbox_id: "V", state: "dead", error_code: "claims_exhausted", has_result: false },
    [{ ...rejected, outbox_id: "X" }],
  )).toEqual({ code: "correlation_must_be_target" });

  const escalated = { type: "guard.escalated", level: "terminate", detector: "resource_output", task_id: "T" };
  const crashed = { type: "worker.exited", reason: "crashed", outbox_id: "S" };
  const target = { kind: "start_worker", outbox_id: "S", task_id: "T" };
  const claim = { kind: "start_worker", outbox_id: "S" };
  expect(checkResultBatch(claim, target, [escalated, crashed])).toEqual({ ok: true });
  expect(checkResultBatch(claim, target, [crashed, escalated])).toEqual({ code: "l0_order" });
  expect(checkResultBatch(claim, target, [{ ...escalated, level: "stop" }, crashed])).toEqual({ code: "l0_level" });
  expect(checkResultBatch(claim, target, [{ ...escalated, task_id: "other" }, crashed])).toEqual({ code: "l0_task" });
});

it("requiredSandbox is worktree only for a fixture with the container flag off", async () => {
  const requiredSandbox = await importOrFail<
    (target: { origin: string }, flags: { "sandbox.container": boolean }) => "worktree" | "container"
  >(KERNEL, "requiredSandbox");
  expect(requiredSandbox({ origin: "fixture" }, { "sandbox.container": false })).toBe("worktree");
  expect(requiredSandbox({ origin: "fixture" }, { "sandbox.container": true })).toBe("container");
  expect(requiredSandbox({ origin: "external" }, { "sandbox.container": false })).toBe("container");
  expect(requiredSandbox({ origin: "external" }, { "sandbox.container": true })).toBe("container");
});

it("rejects worker_output unless the worker is a fixture mock and there is only one", async () => {
  const checkWorkerOutput = await importOrFail<
    (input: { evidence: Array<{ kind: string }>; origin: string; workerReal: boolean }) => { ok: true } | { ok: false; status: 400 }
  >(KERNEL, "checkWorkerOutput");
  expect(checkWorkerOutput({ evidence: [{ kind: "ci_log" }], origin: "fixture", workerReal: false })).toEqual({ ok: true });
  expect(checkWorkerOutput({ evidence: [{ kind: "worker_output" }], origin: "fixture", workerReal: false })).toEqual({ ok: true });
  expect(checkWorkerOutput({ evidence: [{ kind: "worker_output" }], origin: "external", workerReal: false })).toEqual({ ok: false, status: 400 });
  expect(checkWorkerOutput({ evidence: [{ kind: "worker_output" }], origin: "fixture", workerReal: true })).toEqual({ ok: false, status: 400 });
  expect(checkWorkerOutput({
    evidence: [{ kind: "worker_output" }, { kind: "worker_output" }],
    origin: "fixture",
    workerReal: false,
  })).toEqual({ ok: false, status: 400 });
});
