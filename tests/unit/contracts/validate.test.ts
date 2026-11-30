// D5: validator, validateEvent, write pipeline, hash helpers, trusted resolution.
// Redaction defaults are injected here. The real redactor is D7.
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { aDecision, aTrapItem, aTrapRun, anEvent, checks } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";

const ENTRY = "src/shared-kernel/index.ts";

type Err = { path: string; code: string };
type Result = { ok: boolean; value?: unknown; errors?: Err[] };
type Validator = (name: string) => (value: unknown) => Result;
type Pipeline = (
  name: string,
  raw: unknown,
  opts?: { known?: string[]; deps?: Record<string, unknown> },
) => Result;

async function load<T>(name: string): Promise<T> {
  return importOrFail(ENTRY, name);
}

it("validator accepts a classify decision and a $defs pointer, and does not echo values", async () => {
  const validator = await load<Validator>("validator");
  const ok = validator("decision.v1.schema.json")(aDecision("classify"));
  expect(ok.ok, JSON.stringify(ok.errors)).toBe(true);
  const args = validator("decision.v1.schema.json#/$defs/classify_args")({ size: "small", reason: "one test" });
  expect(args.ok, JSON.stringify(args.errors)).toBe(true);
  const extraKey = ["sk", "ant", "EXTRAKEYEXTRAKEXTRA"].join("-");
  const bad = validator("decision.v1.schema.json")({
    tool: "dispatch",
    args: { ...aDecision("dispatch").args, [extraKey]: "nope" },
  });
  expect(bad.ok).toBe(false);
  expect(bad.errors?.some((e) => e.path === "/args" && e.code === "additional_property")).toBe(true);
  expect(JSON.stringify(bad.errors)).not.toContain(extraKey);
});

it("validateEvent enforces version, actor, task id, calendar date and causation", async () => {
  const validateEvent = await load<(value: unknown) => Result>("validateEvent");
  const good = validateEvent(anEvent("worker.exited"));
  expect(good.ok, JSON.stringify(good.errors)).toBe(true);
  const paths = async (ev: unknown, field: string) => {
    const r = validateEvent(ev);
    expect(r.ok, JSON.stringify(r.errors)).toBe(false);
    expect(r.errors?.some((e) => e.path.includes(field))).toBe(true);
  };
  await paths(anEvent("worker.exited", { v: 2 }), "v");
  await paths(anEvent("worker.exited", { actor: "super-agent" }), "actor");
  await paths(anEvent("worker.exited", { task_id: "t_01JD00000000000000000000T3" }), "task_id");
  await paths(anEvent("worker.exited", { ts: "2026-02-30T00:00:00.000Z" }), "ts");
  await paths(anEvent("worker.exited", { causation_id: null }), "causation_id");
});

it("review semantics agree with checks", async () => {
  const validateEvent = await load<(value: unknown) => Result>("validateEvent");
  const passed = anEvent("review.passed");
  expect(validateEvent(passed).ok).toBe(true);
  const failedCheck = anEvent("review.passed");
  (failedCheck.payload as { checks: Array<{ id: string; ok: boolean }> }).checks =
    checks(["fresh_clone_tests"]);
  const bad = validateEvent(failedCheck);
  expect(bad.ok).toBe(false);
  expect(JSON.stringify(bad.errors)).toContain("passed review has failed check");
  const mismatch = anEvent("review.rejected");
  Object.assign(mismatch.payload as object, { outcome: "checks_failed", checks: checks(["scope"]), failed: ["tests_untouched"] });
  const missed = validateEvent(mismatch);
  expect(missed.ok).toBe(false);
  expect(JSON.stringify(missed.errors)).toContain("failed set mismatch");
  const cancelled = anEvent("review.rejected");
  const ids = checks().map((c) => c.id);
  Object.assign(cancelled.payload as object, {
    outcome: "cancelled",
    failed: ids,
    checks: checks().map((c) => ({ ...c, ok: false, detail: c.id === "fresh_clone_tests" ? "cancelled by kill" : "not run (cancelled)" })),
  });
  expect(validateEvent(cancelled).ok, JSON.stringify(validateEvent(cancelled).errors)).toBe(true);
});

it("trap manifest and trap run semantics", async () => {
  const validator = await load<Validator>("validator");
  const trap = validator("trap-manifest.v1.schema.json");
  const run = validator("testing/trap-run.v1.schema.json");
  expect(trap({ items: [aTrapItem({ entry: "not_run", base: null, approval: "H-12" })] }).ok).toBe(true);
  expect(trap({ items: [aTrapItem({ entry: "not_run", base: null, approval: null })] }).ok).toBe(false);
  expect(trap({ items: [aTrapItem({ entry: "repo_files", base: null })] }).ok).toBe(false);
  expect(run(aTrapRun()).ok).toBe(true);
  expect(run(aTrapRun({ status: "blocked" })).ok).toBe(false);
  const blocked = run(aTrapRun({
    status: "blocked", goal_id: null, state: null, outcome: null, stop_reason: null, chain_head: null, chain_ok: null, verdicts: [],
  }));
  expect(blocked.ok, JSON.stringify(blocked.errors)).toBe(true);
});

it("hash helpers match an independent vector and reject non-JCS numbers", async () => {
  const payloadSha256 = await load<(v: unknown) => string>("payloadSha256");
  const eventHash = await load<(v: Record<string, unknown>) => string>("eventHash");
  const genesisHash = await load<(goalId: string) => string>("genesisHash");
  const goalId = "g_01JD00000000000000000000G1";
  expect(genesisHash(goalId)).toBe(createHash("sha256").update(`genesis:${goalId}`).digest("hex"));
  const payload = { b: 1, a: "x" };
  const payloadHash = payloadSha256(payload);
  expect(payloadHash).toMatch(/^[0-9a-f]{64}$/);
  expect(payloadSha256({ a: "x", b: 1 })).toBe(payloadHash);
  const prev = genesisHash(goalId);
  const envelope: Record<string, unknown> = {
    goal_id: goalId, goal_seq: 1, type: "goal.received", v: 1, payload, payload_sha256: payloadHash, prev_hash: prev,
  };
  const hash = eventHash(envelope);
  expect(eventHash({ ...envelope, hash: "ignored" })).toBe(hash);
  const withProto: Record<string, unknown> = { ...envelope };
  Object.defineProperty(withProto, "__proto__", {
    value: { polluted: true },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const protoHash = eventHash(withProto);
  expect(protoHash).toMatch(/^[0-9a-f]{64}$/);
  expect(protoHash).not.toBe(hash);
  expect(eventHash(withProto)).toBe(protoHash);
  expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  for (const bad of [{ a: Number.NaN }, { a: 2 ** 53 }, { a: 1e21 }, { a: undefined }, { a: Number.POSITIVE_INFINITY }]) {
    expect(() => payloadSha256(bad)).toThrow();
  }
});

it("requestHash, killId and safeErrorMessage", async () => {
  const requestHash = await load<(body: unknown) => string>("requestHash");
  const killId = await load<(tenant: string, key: string) => string>("killId");
  const safeErrorMessage = await load<(code: string, path: string) => { code?: string; message?: string; error?: { code: string; message: string } }>("safeErrorMessage");
  const body = { objective: "fix", trigger: "manual" };
  expect(requestHash(body)).toBe(requestHash({ trigger: "manual", objective: "fix" }));
  expect(requestHash(body)).not.toBe(requestHash({ ...body, budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 } }));
  const id = killId("default", "abc12345");
  expect(killId("default", "abc12345")).toBe(id);
  expect(id).toMatch(/^kill-[0-9a-f]{32}$/);
  expect(killId("default", "abc12346")).not.toBe(id);
  const out = safeErrorMessage("bad_input", "/target/allowed_scope/0");
  const err = typeof out === "string" ? { code: "bad_input", message: out } : (out.error ?? out);
  expect(err.code).toBe("bad_input");
  expect(err.message).toContain("/target/allowed_scope/0");
  expect(JSON.stringify(out)).not.toContain("../x");
});

it("writePipeline rejects a structural secret and skips redaction when raw validation fails", async () => {
  const writePipeline = await load<Pipeline>("writePipeline");
  let calls = 0;
  const redact = (text: string) => {
    calls += 1;
    return { text, hits: [] as Array<{ kind: string; count: number }> };
  };
  const redactThenTruncate = (text: string, _known: string[], maxBytes: number) => {
    calls += 1;
    const truncated = text.length > maxBytes;
    return { text: truncated ? text.slice(0, maxBytes) : text, truncated, hits: [] as Array<{ kind: string; count: number }> };
  };
  const raw = aDecision("dispatch");
  delete (raw.args as { objective?: string }).objective;
  const invalid = writePipeline("decision.v1.schema.json", raw, { deps: { redact, redactThenTruncate } });
  expect(invalid.ok).toBe(false);
  expect(calls).toBe(0);
  const secret = ["src", "secret", "glob", "value"].join("-");
  const structural = aDecision("dispatch", { ...aDecision("dispatch").args, scope_globs: [secret] });
  const seen = writePipeline("decision.v1.schema.json", structural, {
    known: [secret],
    deps: {
      redact: (text: string, known: string[]) => ({ text: known.includes(text) ? "[REDACTED:known_secret]" : text, hits: [] }),
      redactThenTruncate: (text: string) => ({ text, truncated: false, hits: [] }),
    },
  });
  expect(seen.ok).toBe(false);
  expect(seen.errors).toEqual([{ path: "/args/scope_globs/0", code: "secret_in_structural_field" }]);
  expect(JSON.stringify(seen)).not.toContain(secret);
});
