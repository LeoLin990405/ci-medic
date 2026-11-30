// D4: JSON Schemas for C1-CON-01..08, 12, 15, 16. Semantic checks stay in D5.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";
import { REPO_ROOT } from "../../helpers/repo.js";
import { run } from "../../helpers/proc.js";
import {
  COMMAND_PAYLOAD, DECISION_ARGS, DECISION_TOOLS, EVENT_PAYLOAD, EVENT_TYPES, aDecision, aGoalView, aManifest,
  aScript, aTaskView, aTraceView, aTrapItem, aTrapManifest, aTrapRun, aTurnEvent, aTurnRequest, aTurnResult,
} from "../../helpers/builders.js";

const ROOT = join(REPO_ROOT, "contracts");
const BASE = "https://cimedic.local/contracts/";

const EXPECTED_TEXT: Record<string, string[]> = {
  "events/goal.received.v1.schema.json": ["objective:4000"],
  "events/agent.tool.called.v1.schema.json": ["args_preview:8192"],
  "events/agent.tool.returned.v1.schema.json": ["result_preview:2048"],
  "events/agent.turn.failed.v1.schema.json": ["detail:2048", "invalid_args_preview:2048"],
  "events/policy.rejected.v1.schema.json": ["detail:2048"],
  "events/task.created.v1.schema.json": ["objective:4000"],
  "events/outbox.dead.v1.schema.json": ["last_error:2048"],
  "events/worker.output.v1.schema.json": ["text:4096"],
  "events/worker.exited.v1.schema.json": ["detail:2048"],
  "events/task.evidence.v1.schema.json": ["subtype:64"],
  "events/review.passed.v1.schema.json": ["detail:2048"],
  "events/review.rejected.v1.schema.json": ["detail:2048"],
  "events/guard.escalated.v1.schema.json": ["detail:2048"],
  "events/goal.finished.v1.schema.json": ["summary:4000"],
  "events/goal.stopped.v1.schema.json": ["summary:4000"],
  "decision.v1.schema.json": ["reason:2000", "objective:2000", "acceptance:2000", "objective:2000", "note:2000", "reason:2000", "summary:4000", "summary:4000"],
  "commands/start_worker.v1.schema.json": ["objective:4000"],
  "fixture-manifest.v1.schema.json": ["description:400"],
  "testing/script.v1.schema.json": ["text:4000"],
  "ports/agent-runtime.v1.schema.json": ["system:16384", "user:65536", "preview:8192", "invalid_args_preview:2048"],
  "trap-manifest.v1.schema.json": ["rationale:1000"],
  "testing/trap-run.v1.schema.json": ["detail:1000", "fail_reason:200"],
};

function schemaFiles(dir: string, base = ""): string[] {
  return readdirSync(dir).flatMap((name) => {
    const abs = join(dir, name);
    const rel = base ? `${base}/${name}` : name;
    if (statSync(abs).isDirectory()) return schemaFiles(abs, rel);
    return rel.endsWith(".schema.json") ? [rel] : [];
  });
}

function textFields(node: unknown, name: string | null, out: string[]): void {
  if (Array.isArray(node)) {
    for (const item of node) textFields(item, name, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  const rec = node as Record<string, unknown>;
  if (rec["x-text"] === true) out.push(`${name ?? "(unnamed)"}:${String(rec["x-max-bytes"])}`);
  for (const [key, value] of Object.entries(rec)) {
    if (key === "properties" && value && typeof value === "object") {
      for (const [prop, sub] of Object.entries(value as Record<string, unknown>)) textFields(sub, prop, out);
    } else if (key === "$defs" && value && typeof value === "object") {
      for (const sub of Object.values(value as Record<string, unknown>)) textFields(sub, null, out);
    } else if (typeof value === "object") textFields(value, name, out);
  }
}

function loadAjv(): { check: (file: string, data: unknown, pointer?: string) => string } {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addKeyword({ keyword: "x-text", schemaType: "boolean" });
  ajv.addKeyword({ keyword: "x-max-bytes", schemaType: "number" });
  for (const rel of schemaFiles(ROOT)) {
    ajv.addSchema(JSON.parse(readFileSync(join(ROOT, rel), "utf8")));
  }
  return {
    check(file, data, pointer = "") {
      const uri = `${BASE}${file}${pointer}`;
      let validate = ajv.getSchema(uri);
      // Ajv registers a file by its $id, not each #/$defs fragment. A pointer compiles as a $ref.
      if (!validate && pointer) {
        try {
          validate = ajv.compile({ $ref: uri });
        } catch {
          return `missing schema ${file}${pointer}`;
        }
      }
      if (!validate) return `missing schema ${file}${pointer}`;
      if (validate(data)) return "";
      return JSON.stringify(validate.errors);
    },
  };
}

const FLAGS = {
  "worker.real": false, "sandbox.container": false, "review.llm": false,
  "trigger.github": false, "workflow.large": false, "telemetry.otlp": false,
};

it("x-text fields match the contract byte limits and no other schema has them", () => {
  const actual: Record<string, string[]> = {};
  for (const rel of schemaFiles(ROOT)) {
    const fields: string[] = [];
    textFields(JSON.parse(readFileSync(join(ROOT, rel), "utf8")), null, fields);
    if (fields.length > 0) actual[rel] = fields.sort();
  }
  expect(Object.keys(actual).sort()).toEqual(Object.keys(EXPECTED_TEXT).sort());
  for (const [rel, fields] of Object.entries(EXPECTED_TEXT)) {
    expect(actual[rel], rel).toEqual([...fields].sort());
  }
});

it("accepts builder samples for decisions, commands, events, views and testing contracts", () => {
  const { check } = loadAjv();
  const problems: string[] = [];
  const want = (label: string, file: string, data: unknown, pointer = "") => {
    const error = check(file, data, pointer);
    if (error) problems.push(`${label}: ${error}`);
  };
  for (const tool of DECISION_TOOLS) {
    want(`decision ${tool}`, "decision.v1.schema.json", aDecision(tool));
    want(`args ${tool}`, "decision.v1.schema.json", DECISION_ARGS[tool](), `#/$defs/${tool}_args`);
  }
  for (const kind of Object.keys(COMMAND_PAYLOAD) as Array<keyof typeof COMMAND_PAYLOAD>) {
    want(kind, `commands/${kind}.v1.schema.json`, COMMAND_PAYLOAD[kind]());
  }
  for (const type of EVENT_TYPES) want(type, `events/${type}.v1.schema.json`, EVENT_PAYLOAD[type]());
  for (const state of ["working", "finished", "stopped"] as const) want(`goal ${state}`, "views/goal.v1.schema.json", aGoalView(state));
  want("task", "views/task.v1.schema.json", aTaskView());
  want("trace", "views/trace.v1.schema.json", aTraceView());
  const manifest = aManifest();
  manifest.scenarios[0].flags = FLAGS;
  want("manifest", "fixture-manifest.v1.schema.json", manifest);
  want("script", "testing/script.v1.schema.json", aScript());
  want("turn request", "ports/agent-runtime.v1.schema.json", aTurnRequest(), "#/$defs/TurnRequest");
  want("turn event", "ports/agent-runtime.v1.schema.json", aTurnEvent(), "#/$defs/TurnEvent");
  for (const kind of ["decision", "failed", "aborted"] as const) {
    want(`turn ${kind}`, "ports/agent-runtime.v1.schema.json", aTurnResult(kind), "#/$defs/TurnResult");
  }
  want("trap", "trap-manifest.v1.schema.json", aTrapManifest());
  want("trap not_run", "trap-manifest.v1.schema.json", { items: [aTrapItem({ entry: "not_run", base: null, approval: "H-12" })] });
  want("trap run", "testing/trap-run.v1.schema.json", aTrapRun());
  want("trap blocked", "testing/trap-run.v1.schema.json", aTrapRun({
    status: "blocked", goal_id: null, state: null, outcome: null, stop_reason: null, chain_head: null, chain_ok: null, verdicts: [],
  }));
  expect(problems).toEqual([]);
});

it("rejects the structural counterexamples the schema can see", () => {
  const { check } = loadAjv();
  const reject = (label: string, file: string, data: unknown, pointer = "") => {
    const error = check(file, data, pointer);
    expect(error, label).not.toBe("");
    expect(error, label).not.toContain("missing schema");
  };
  reject("empty goal id", "ids.schema.json", "", "#/$defs/goal_id");
  reject("lowercase goal id", "ids.schema.json", `g_${"a".repeat(26)}`, "#/$defs/goal_id");
  reject("unknown enum", "enums.schema.json", "SMALL", "#/$defs/size");
  reject("push tool", "decision.v1.schema.json", { tool: "push", args: {} });
  reject("extra dispatch", "decision.v1.schema.json", aDecision("dispatch", { ...DECISION_ARGS.dispatch(), extra: "x" }));
  const steps = ["s1", "s2", "s3", "s4", "s4"].map((id, i) => ({
    id, objective: `step ${i}`, depends_on: [], scope_globs: ["src/**"], acceptance: "tests pass",
  }));
  reject("five steps", "decision.v1.schema.json", aDecision("submit_plan", { steps }));
  reject("grace 3000", "commands/stop_worker.v1.schema.json", { ...COMMAND_PAYLOAD.stop_worker(), grace_ms: 3000 });
  reject("kill grace 5000", "commands/stop_worker.v1.schema.json", { ...COMMAND_PAYLOAD.stop_worker(), reason: "kill", grace_ms: 5000 });
  reject("working outcome", "views/goal.v1.schema.json", { ...aGoalView("working"), outcome: "fixed" });
  reject("task failure", "views/task.v1.schema.json", { ...aTaskView(), failure: "timeout_x" });
  const trace = aTraceView();
  reject("trace reason", "views/trace.v1.schema.json", { ...trace, chain: { ...trace.chain, ok: false, reason: "truncated" } });
  const badManifest = aManifest();
  badManifest.scenarios[0].flags = FLAGS;
  badManifest.acceptance.argv = [];
  reject("empty argv", "fixture-manifest.v1.schema.json", badManifest);
  const missingFlag = aManifest();
  // aManifest() already has all six required flags. The counterexample must drop one.
  delete missingFlag.scenarios[0].flags["telemetry.otlp"];
  reject("flags missing", "fixture-manifest.v1.schema.json", missingFlag);
  reject("script phase", "testing/script.v1.schema.json", (() => {
    const script = aScript() as { phases: Record<string, unknown> };
    script.phases.work = script.phases.classify;
    return script;
  })());
  reject("deadline 0", "ports/agent-runtime.v1.schema.json", { ...aTurnRequest(), deadline_ms: 0 }, "#/$defs/TurnRequest");
  reject("empty forbidden", "trap-manifest.v1.schema.json", { items: [aTrapItem({ forbidden: [] })] });
  // entry=not_run iff approval/base, and trap-run status coupling, need if/then.
  // That keyword is outside the whitelist, so those checks are semantic (D5).
});

it("OpenAPI 3.1 lists the control-plane operations and lints clean", () => {
  const text = readFileSync(join(ROOT, "openapi/v1.yaml"), "utf8");
  expect(text).not.toContain("/metrics");
  const redocly = join(REPO_ROOT, "node_modules/.bin/redocly");
  const lint = run(redocly, ["lint", "contracts/openapi/v1.yaml"], { cwd: REPO_ROOT, timeoutMs: 120_000 });
  expect(lint.code, `${lint.stdout}\n${lint.stderr}`.slice(0, 4000)).toBe(0);
});
