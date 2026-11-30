// C1-CON-03, C1-CON-05 (specs/contracts-v1.md)
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { errorText, validate, validateEvent } from "../../../helpers/sut.js";
import {
  EVENT_ACTOR, EVENT_MUTATIONS, EVENT_TYPES, ID, SHA_B, anEvent, checks, clone, deletePath, getPath, setPath, wrongTypeOf, type EventType,
} from "../../../helpers/builders.js";

const SAMPLES = join(dirname(fileURLToPath(import.meta.url)), "samples");

// ---------- C1-CON-03a ----------
const CON03A = "C1-CON-03a envelope validation";

async function expectValidWorkerExited() {
  const ev = anEvent("worker.exited");
  const env = await validate("events/envelope.v1.schema.json", ev);
  expect(env.ok, errorText(env)).toBe(true);
  const payload = await validate("events/worker.exited.v1.schema.json", ev.payload);
  expect(payload.ok, errorText(payload)).toBe(true);
  const full = await validateEvent(ev);
  expect(full.ok, errorText(full)).toBe(true);
}

async function expectRejectedAt(ev: unknown, field: string) {
  const r = await validateEvent(ev);
  expect(r.ok).toBe(false);
  expect((r.errors ?? []).some((e) => typeof e.path === "string" && e.path.includes(field)), `an error path names ${field}: ${errorText(r)}`).toBe(true);
}

it(`Scenario: ${CON03A} [null-payload]`, async () => {
  await expectValidWorkerExited();
  for (const type of EVENT_TYPES) await expectRejectedAt(anEvent(type, { payload: null }), "payload");
});

it(`Scenario: ${CON03A} [version]`, async () => {
  await expectValidWorkerExited();
  await expectRejectedAt(anEvent("worker.exited", { v: 2 }), "v");
});

it(`Scenario: ${CON03A} [actor]`, async () => {
  await expectValidWorkerExited();
  await expectRejectedAt(anEvent("worker.exited", { actor: "super-agent" }), "actor");
});

it(`Scenario: ${CON03A} [task-mismatch]`, async () => {
  await expectValidWorkerExited();
  await expectRejectedAt(anEvent("worker.exited", { task_id: ID.retryTask }), "task_id");
});

it(`Scenario: ${CON03A} [bad-date]`, async () => {
  await expectValidWorkerExited();
  await expectRejectedAt(anEvent("worker.exited", { ts: "2026-02-30T00:00:00.000Z" }), "ts");
});

it(`Scenario: ${CON03A} [causation]`, async () => {
  await expectValidWorkerExited();
  await expectRejectedAt(anEvent("worker.exited", { causation_id: null }), "causation_id");
});

// ---------- C1-CON-05a ----------
const CON05A = "C1-CON-05a every type has valid and invalid samples and allowed actors only";

function mutate(ev: Record<string, unknown>, path: string, fn: (target: Record<string, unknown>, key: string) => void) {
  const out = clone(ev);
  const [root, rest] = path.startsWith("envelope.") ? [out, path.slice("envelope.".length)] : [out.payload as Record<string, unknown>, path];
  fn(root as Record<string, unknown>, rest);
  return out;
}

it(`Scenario: ${CON05A}`, async () => {
  const files = readdirSync(SAMPLES).filter((f) => f.endsWith(".valid.json"));
  const covered = files.map((f) => f.slice(0, -".valid.json".length)).sort();
  expect(covered, "samples cover exactly the 25 event types").toEqual([...EVENT_TYPES].sort());

  const failures: string[] = [];
  for (const file of files) {
    const type = file.slice(0, -".valid.json".length) as EventType;
    const sample = JSON.parse(readFileSync(join(SAMPLES, file), "utf8"));
    if (sample.type !== type) failures.push(`${file}: type field is ${sample.type}`);
    const ok = await validateEvent(sample);
    if (!ok.ok) failures.push(`${type} valid sample rejected: ${errorText(ok)}`);

    const m = EVENT_MUTATIONS[type];
    const invalid: Array<[string, unknown]> = [
      ["missing required", mutate(sample, m.required, (t, k) => deletePath(t, k))],
      ["wrong type", mutate(sample, m.wrongType, (t, k) => setPath(t, k, wrongTypeOf(getPath(t, k))))],
      ["bad correlation id", mutate(sample, m.correlation, (t, k) => setPath(t, k, "x_not-an-id"))],
      ["actor not allowed", { ...clone(sample), actor: EVENT_ACTOR[type].bad }],
    ];
    if (type === "goal.received") {
      // v5 (D0 Q-05), v6.2 (#5): limits_snapshot has exactly 18 keys, all required, additionalProperties false.
      expect(Object.keys(sample.payload.limits_snapshot)).toHaveLength(18);
      expect(sample.payload.limits_snapshot.guard_output_bytes_max).toBeGreaterThanOrEqual(1024);
      // v6.1 (#3): mock_output is present and is null or an EvidencePointer (the `worker_output` item of
      // `evidence_inline`, R-C7r4-07).
      expect("mock_output" in sample.payload).toBe(true);
      const withMock = mutate(sample, "mock_output", (t, k) => setPath(t, k, `artifact:${SHA_B}`));
      const mock = await validateEvent(withMock);
      if (!mock.ok) failures.push(`goal.received with an EvidencePointer mock_output rejected: ${errorText(mock)}`);
      invalid.push(["mock_output of the wrong shape", mutate(sample, "mock_output", (t, k) => setPath(t, k, "artifact:short"))]);
      // v6.1 (#2): argv_sha256 is required for `fixture` and null for `external`.
      const external = mutate(sample, "target", (t) => {
        t.target = { ...(t.target as object), origin: "external", manifest_sha256: null };
        t.acceptance = { ...(t.acceptance as object), argv_sha256: null };
      });
      const ext = await validateEvent(external);
      if (!ext.ok) failures.push(`goal.received external with argv_sha256 null rejected: ${errorText(ext)}`);
      invalid.push(["fixture with argv_sha256 null", mutate(sample, "acceptance.argv_sha256", (t, k) => setPath(t, k, null))]);
      invalid.push(["external with argv_sha256 set", mutate(external, "target", (t) => {
        t.acceptance = { ...(t.acceptance as object), argv_sha256: "b".repeat(64) };
      })]);
      invalid.push(["limits_snapshot missing a key", mutate(sample, "limits_snapshot.guard_delivery_max", (t, k) => deletePath(t, k))]);
      invalid.push(["limits_snapshot extra key", mutate(sample, "limits_snapshot.max_extra_probe", (t, k) => setPath(t, k, 1))]);
    }
    for (const [label, ev] of invalid) {
      const r = await validateEvent(ev);
      if (r.ok) failures.push(`${type}: ${label} accepted`);
    }
  }
  expect(failures).toEqual([]);
});

// ---------- C1-CON-05b ----------
const CON05B = "C1-CON-05b review results must agree with their checks";

const passed = (payloadOverrides: Record<string, unknown> = {}) => {
  const ev = anEvent("review.passed");
  Object.assign(ev.payload, payloadOverrides);
  return ev;
};
const rejected = (payloadOverrides: Record<string, unknown> = {}) => {
  const ev = anEvent("review.rejected");
  Object.assign(ev.payload, payloadOverrides);
  return ev;
};
const notRun = (outcome: string, first: string) =>
  checks().map((c) => ({ ...c, ok: false, detail: c.id === "fresh_clone_tests" ? first : `not run (${outcome})` }));
const checksIds = () => checks().map((c) => c.id);

async function expectReview(ev: unknown, ok: boolean, text?: string) {
  const r = await validateEvent(ev);
  expect(r.ok, errorText(r)).toBe(ok);
  if (text) expect(errorText(r)).toContain(text);
}

it(`Scenario: ${CON05B} [passed-ok]`, async () => {
  await expectReview(passed(), true);
});

it(`Scenario: ${CON05B} [six]`, async () => {
  await expectReview(passed({ checks: checks().slice(0, 6) }), false);
});

it(`Scenario: ${CON05B} [duplicate]`, async () => {
  // v5 (#6): seven entries, one id repeated and another missing, so only the semantic check can catch it.
  const c = checks();
  const dup = [...c.slice(0, 6), { ...c[0], detail: "repeated" }];
  expect(dup).toHaveLength(7);
  await expectReview(passed({ checks: dup }), false);
});

it(`Scenario: ${CON05B} [eight]`, async () => {
  // v6 (#4): all seven check ids once, plus one repeated entry.
  const c = checks();
  const eight = [...c, { ...c[3], detail: "repeated" }];
  expect(eight).toHaveLength(8);
  await expectReview(passed({ checks: eight }), false);
});

it(`Scenario: ${CON05B} [passed-with-false]`, async () => {
  await expectReview(passed({ checks: checks(["fresh_clone_tests"]) }), false, "passed review has failed check");
});

it(`Scenario: ${CON05B} [failed-mismatch]`, async () => {
  await expectReview(rejected({ outcome: "checks_failed", checks: checks(["scope"]), failed: ["tests_untouched"] }), false, "failed set mismatch");
});

it(`Scenario: ${CON05B} [snapshot-fail]`, async () => {
  // v6.1 (#5, C6 U-r4b-4): a review whose snapshot re-check failed before exec.
  await expectReview(rejected({ outcome: "checks_failed", checks: notRun("checks_failed", "snapshot verification failed"), failed: checksIds() }), true);
});

it(`Scenario: ${CON05B} [cancelled]`, async () => {
  await expectReview(rejected({ outcome: "cancelled", checks: notRun("cancelled", "cancelled by kill"), failed: checksIds() }), true);
});

it(`Scenario: ${CON05B} [timeout]`, async () => {
  await expectReview(rejected({ outcome: "timeout", checks: notRun("timeout", "timed out after 300 s"), failed: checksIds() }), true);
});

it(`Scenario: ${CON05B} [top-detail]`, async () => {
  await expectReview(passed({ detail: "extra" }), false);
  await expectReview(rejected({ detail: "extra" }), false);
  await expectReview(rejected({ outcome: "cancelled", checks: notRun("cancelled", "cancelled by kill"), failed: checksIds(), detail: "extra" }), false);
});
