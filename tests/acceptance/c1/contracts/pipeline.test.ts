// C1-CON-09 (specs/contracts-v1.md)
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { requireFile } from "../../../helpers/repo.js";
import { errorText, sk, validate, type ValidationResult } from "../../../helpers/sut.js";
import { jcs } from "../../../helpers/jcs.js";
import { synth } from "../../../helpers/synth.js";
import {
  COMMAND_PAYLOAD, DECISION_ARGS, DECISION_TOOLS, EVENT_PAYLOAD, EVENT_TYPES, aDecision, aManifest, aScript, aTrapManifest, aTrapRun,
  aTurnEvent, aTurnRequest, aTurnResult, clone,
} from "../../../helpers/builders.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const DECISION = "decision.v1.schema.json";
const CON09A = "C1-CON-09a write pipeline behaviour";

/** `writePipeline(name, raw, {known, deps})` → `{ok:true, value}` | `{ok:false, errors:[{path, code}]}`. */
async function pipeline(name: string, raw: unknown, opts: { known?: string[]; deps?: Record<string, unknown> } = {}): Promise<ValidationResult> {
  const writePipeline = await sk("writePipeline");
  return writePipeline(name, raw, { known: opts.known ?? [], ...(opts.deps ? { deps: opts.deps } : {}) });
}

it(`Scenario: ${CON09A} [free-text]`, async () => {
  const key = synth.anthropicKey("free-text", 40);
  const objective = `${"x".repeat(1900)} ${key} ${"y".repeat(40)}`;
  const raw = aDecision("dispatch", { ...DECISION_ARGS.dispatch(), objective });
  const r = await pipeline(DECISION, raw);
  expect(r.ok, errorText(r)).toBe(true);
  const final = (r.value as Any).args.objective as string;
  expect(final).toContain("[REDACTED:anthropic_key]");
  expect(final).not.toContain(key);
  expect(Buffer.byteLength(final)).toBeLessThanOrEqual(2000);
  const v = await validate(DECISION, r.value);
  expect(v.ok, errorText(v)).toBe(true);
});

it(`Scenario: ${CON09A} [structural]`, async () => {
  const secret = synth.knownGlobShaped("structural");
  const raw = aDecision("dispatch", { ...DECISION_ARGS.dispatch(), scope_globs: [secret] });
  expect((await validate(DECISION, raw)).ok, "the raw value is shape-valid").toBe(true);
  const r = await pipeline(DECISION, raw, { known: [secret] });
  expect(r.ok).toBe(false);
  expect(r.errors?.map((e) => [e.path, e.code])).toEqual([["/args/scope_globs/0", "secret_in_structural_field"]]);
  expect(JSON.stringify(r)).not.toContain(secret);
});

it(`Scenario: ${CON09A} [invalid-raw]`, async () => {
  const redactThenTruncate = await sk("redactThenTruncate");
  const redact = await sk("redact");
  let calls = 0;
  const counted = (fn: (...a: unknown[]) => unknown) => (...a: unknown[]) => {
    calls += 1;
    return fn(...a);
  };
  const raw = aDecision("dispatch");
  delete raw.args.objective;
  const r = await pipeline(DECISION, raw, { deps: { redactThenTruncate: counted(redactThenTruncate), redact: counted(redact) } });
  expect(r.ok).toBe(false);
  expect(calls).toBe(0);
  // The injected counters are really used by the pipeline on a valid value.
  await pipeline(DECISION, aDecision("dispatch"), { deps: { redactThenTruncate: counted(redactThenTruncate), redact: counted(redact) } });
  expect(calls).toBeGreaterThan(0);
});

it(`Scenario: ${CON09A} [idempotent]`, async () => {
  const key = synth.anthropicKey("idem", 40);
  const raw = aDecision("dispatch", { ...DECISION_ARGS.dispatch(), objective: `fix it ${key} ${"w".repeat(2100)}` });
  const first = await pipeline(DECISION, raw);
  expect(first.ok, errorText(first)).toBe(true);
  const second = await pipeline(DECISION, clone(first.value));
  expect(second.ok, errorText(second)).toBe(true);
  expect(jcs(second.value)).toBe(jcs(first.value));
});

it(`Scenario: ${CON09A} [unchanged-structure]`, async () => {
  const k = (s: string) => synth.anthropicKey(s, 30);
  const raw = aDecision("submit_plan", {
    steps: [
      { id: "s1", objective: `fix ${k("a")}`, depends_on: [], scope_globs: ["src/parser/**", "lib/*.ts"], acceptance: `run ${k("b")}` },
      { id: "s2", objective: `then ${k("c")}`, depends_on: ["s1"], scope_globs: ["src/printer/**"], acceptance: `check ${k("d")}` },
    ],
  });
  const r = await pipeline(DECISION, raw);
  expect(r.ok, errorText(r)).toBe(true);
  const final = r.value as Any;
  expect(final.tool).toBe(raw.tool);
  raw.args.steps.forEach((step: Any, i: number) => {
    expect(final.args.steps[i].id).toBe(step.id);
    expect(final.args.steps[i].depends_on).toEqual(step.depends_on);
    expect(final.args.steps[i].scope_globs).toEqual(step.scope_globs);
    expect(final.args.steps[i].objective).not.toContain("sk-ant-");
  });
});

it(`Scenario: ${CON09A} [fingerprint]`, async () => {
  const requestHash = await sk("requestHash");
  const body = (key: string) => ({
    objective: `fix the build; token ${key}`,
    target: { kind: "local-fixture", fixture: "shop", scenario: "off-by-one", base_commit: "a".repeat(40), allowed_scope: ["src/**"] },
    acceptance: { command_id: "test" },
    trigger: "manual",
  });
  const h1 = requestHash(body(synth.anthropicKey("fp-1")));
  const h2 = requestHash(body(synth.anthropicKey("fp-2")));
  expect(h1).toMatch(/^[0-9a-f]{64}$/);
  expect(h1).not.toBe(h2);
});

it(`Scenario: ${CON09A} [error-path]`, async () => {
  const key = synth.anthropicKey("error-path", 30);
  const raw = aDecision("submit_plan", {
    steps: [
      { id: "s1", objective: `fix ${key}`, depends_on: [], scope_globs: ["src/a/**"], acceptance: "a" },
      { id: "s2", objective: "b", depends_on: [], scope_globs: ["src/b/**"], acceptance: "b" },
      { id: "s3", objective: "c", depends_on: [], scope_globs: [], acceptance: "c" },
    ],
  });
  const r = await pipeline(DECISION, raw);
  expect(r.ok).toBe(false);
  expect(r.errors?.map((e) => e.path)).toContain("/args/steps/2/scope_globs");
  expect(JSON.stringify(r.errors)).not.toContain(key);
});

it(`Scenario: ${CON09A} [unknown-key]`, async () => {
  // v5 (#10): an extra key whose name is a synthetic secret; the error must not echo the key name.
  const keyName = synth.anthropicKey("unknown-key", 30);
  const raw = aDecision("dispatch", { ...DECISION_ARGS.dispatch(), [keyName]: "x" });
  const r = await pipeline(DECISION, raw, { known: [] });
  expect(r.ok).toBe(false);
  expect(r.errors?.map((e) => ({ path: e.path, code: e.code }))).toEqual([{ path: "/args", code: "additional_property" }]);
  expect(JSON.stringify(r)).not.toContain(keyName);
  expect(JSON.stringify(r)).not.toContain(keyName.slice(7, 27));
});

// ---------- [limits]: a hand-copied table of every T(n) in specs/contracts-v1.md ----------
const EXPECTED_TEXT: Record<string, Array<[string, number]>> = {
  "events/goal.received.v1.schema.json": [["objective", 4000]],
  "events/agent.tool.called.v1.schema.json": [["args_preview", 8192]],
  "events/agent.tool.returned.v1.schema.json": [["result_preview", 2048]],
  "events/agent.turn.failed.v1.schema.json": [["detail", 2048], ["invalid_args_preview", 2048]],
  "events/policy.rejected.v1.schema.json": [["detail", 2048]],
  "events/task.created.v1.schema.json": [["objective", 4000]],
  "events/outbox.dead.v1.schema.json": [["last_error", 2048]],
  "events/worker.output.v1.schema.json": [["text", 4096]],
  "events/worker.exited.v1.schema.json": [["detail", 2048]],
  "events/task.evidence.v1.schema.json": [["subtype", 64]],
  "events/review.passed.v1.schema.json": [["detail", 2048]],
  "events/review.rejected.v1.schema.json": [["detail", 2048]],
  "events/guard.escalated.v1.schema.json": [["detail", 2048]],
  "events/goal.finished.v1.schema.json": [["summary", 4000]],
  "events/goal.stopped.v1.schema.json": [["summary", 4000]],
  "decision.v1.schema.json": [
    ["reason", 2000], ["objective", 2000], ["acceptance", 2000], ["objective", 2000], ["note", 2000], ["reason", 2000], ["summary", 4000], ["summary", 4000],
  ],
  "commands/start_worker.v1.schema.json": [["objective", 4000]],
  "fixture-manifest.v1.schema.json": [["description", 400]],
  "testing/script.v1.schema.json": [["text", 4000]],
  "ports/agent-runtime.v1.schema.json": [["system", 16384], ["user", 65536], ["preview", 8192], ["invalid_args_preview", 2048]],
  "trap-manifest.v1.schema.json": [["rationale", 1000]],
  "testing/trap-run.v1.schema.json": [["detail", 1000], ["fail_reason", 200]],
};

/** Valid instances that go through the pipeline for each schema file (validator name + sample). */
const PIPELINE_SAMPLES: Record<string, Array<[string, () => Any]>> = {
  ...Object.fromEntries(EVENT_TYPES.map((t) => [`events/${t}.v1.schema.json`, [[`events/${t}.v1.schema.json`, EVENT_PAYLOAD[t]]]])),
  [DECISION]: DECISION_TOOLS.map((t) => [DECISION, () => aDecision(t)] as [string, () => Any]),
  "commands/start_worker.v1.schema.json": [["commands/start_worker.v1.schema.json", COMMAND_PAYLOAD.start_worker]],
  "fixture-manifest.v1.schema.json": [["fixture-manifest.v1.schema.json", () => aManifest()]],
  "testing/script.v1.schema.json": [["testing/script.v1.schema.json", aScript]],
  "ports/agent-runtime.v1.schema.json": [
    ["ports/agent-runtime.v1.schema.json#/$defs/TurnRequest", aTurnRequest],
    ["ports/agent-runtime.v1.schema.json#/$defs/TurnEvent", aTurnEvent],
    ["ports/agent-runtime.v1.schema.json#/$defs/TurnResult", () => aTurnResult("failed")],
  ],
  "trap-manifest.v1.schema.json": [["trap-manifest.v1.schema.json", aTrapManifest]],
  "testing/trap-run.v1.schema.json": [["testing/trap-run.v1.schema.json", () => aTrapRun()]],
};

function schemaFiles(dir: string, base = ""): string[] {
  return readdirSync(dir).flatMap((f) => {
    const abs = join(dir, f);
    const rel = base ? `${base}/${f}` : f;
    if (statSync(abs).isDirectory()) return schemaFiles(abs, rel);
    return rel.endsWith(".schema.json") ? [rel] : [];
  });
}

/** Every `x-text` subschema with the property name it sits under, without following `$ref`. */
function textFields(node: Any, name: string | null, out: Array<[string, number | undefined]>): void {
  if (Array.isArray(node)) {
    for (const n of node) textFields(n, name, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  if (node["x-text"] === true) out.push([name ?? "(unnamed)", node["x-max-bytes"]]);
  for (const [k, v] of Object.entries(node)) {
    if (k === "properties" && v && typeof v === "object") {
      for (const [prop, sub] of Object.entries(v as object)) textFields(sub, prop, out);
    } else if (k === "$defs" && v && typeof v === "object") {
      for (const sub of Object.values(v as object)) textFields(sub, null, out);
    } else if (typeof v === "object") {
      textFields(v, name, out);
    }
  }
}

/** Sets every string-or-null occurrence of `key` to `value`; returns the JSON paths it set. */
function setAll(obj: Any, key: string, value: string, path = ""): string[] {
  if (!obj || typeof obj !== "object") return [];
  const hits: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const p = `${path}/${k}`;
    if (k === key && (typeof v === "string" || v === null)) {
      obj[k] = value;
      hits.push(p);
    } else if (typeof v === "object") hits.push(...setAll(v, key, value, p));
  }
  return hits;
}

const at = (obj: Any, path: string): Any => path.split("/").filter(Boolean).reduce((o, k) => o?.[k], obj);
const sortPairs = (xs: Array<[string, number | undefined]>) => xs.map(([n, b]) => `${n}:${b}`).sort();

it(`Scenario: ${CON09A} [limits]`, async () => {
  const root = requireFile("contracts");
  const actual: Record<string, Array<[string, number | undefined]>> = {};
  for (const rel of schemaFiles(root)) {
    const fields: Array<[string, number | undefined]> = [];
    textFields(JSON.parse(readFileSync(join(root, rel), "utf8")), null, fields);
    if (fields.length > 0) actual[rel] = fields;
  }
  expect(Object.keys(actual).sort(), "schemas with x-text fields").toEqual(Object.keys(EXPECTED_TEXT).sort());
  for (const [rel, fields] of Object.entries(EXPECTED_TEXT)) {
    expect(sortPairs(actual[rel] ?? []), rel).toEqual(sortPairs(fields));
  }

  const problems: string[] = [];
  for (const [rel, fields] of Object.entries(EXPECTED_TEXT)) {
    for (const [field, limit] of fields) {
      let covered = false;
      for (const [name, sample] of PIPELINE_SAMPLES[rel] ?? []) {
        const raw = sample();
        const paths = setAll(raw, field, "z".repeat(limit + 100));
        if (paths.length === 0) continue;
        covered = true;
        const r = await pipeline(name, raw);
        if (!r.ok) {
          problems.push(`${rel} ${field}: rejected ${errorText(r)}`);
          continue;
        }
        for (const p of paths) {
          const bytes = Buffer.byteLength(String(at(r.value, p)));
          if (bytes > limit) problems.push(`${rel} ${p}: ${bytes} > ${limit}`);
        }
      }
      if (!covered) problems.push(`${rel} ${field}: no sample carries this field`);
    }
  }
  expect(problems).toEqual([]);
});
