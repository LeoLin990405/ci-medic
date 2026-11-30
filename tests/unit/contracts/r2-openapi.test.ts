// R2: /readyz sandbox, Goal target/budget/spent, goal.received mock_output.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { parse } from "yaml";
import { expect, it } from "vitest";
import { EVENT_PAYLOAD } from "../../helpers/builders.js";
import { REPO_ROOT } from "../../helpers/repo.js";

const CONTRACTS = join(REPO_ROOT, "contracts");
const BASE = "https://cimedic.local/contracts/";

function schemaFiles(dir: string, base = ""): string[] {
  return readdirSync(dir).flatMap((name) => {
    const abs = join(dir, name);
    const rel = base ? `${base}/${name}` : name;
    if (statSync(abs).isDirectory()) return schemaFiles(abs, rel);
    return rel.endsWith(".schema.json") ? [rel] : [];
  });
}

function ajv(): Ajv2020 {
  const validator = new Ajv2020({ allErrors: true, strict: false });
  validator.addKeyword({ keyword: "x-text", schemaType: "boolean" });
  validator.addKeyword({ keyword: "x-max-bytes", schemaType: "number" });
  return validator;
}

function missing(validate: ValidateFunction, value: unknown): string[] {
  validate(value);
  return (validate.errors ?? [])
    .filter((error) => error.keyword === "required")
    .map((error) => String((error.params as { missingProperty?: string }).missingProperty));
}

function openapi(): {
  paths: Record<string, { get: { responses: Record<string, { content: { "application/json": { schema: { $ref: string } } } }> } }>;
  components: { schemas: Record<string, Record<string, unknown>> };
} {
  return parse(readFileSync(join(CONTRACTS, "openapi/v1.yaml"), "utf8"));
}

const GOAL_ID = "g_0123456789ABCDEFGHJKMNPQRS";
const TARGET = {
  kind: "local-fixture",
  origin: "fixture",
  fixture: "shop",
  scenario: null,
  base_commit: "a".repeat(40),
  allowed_scope: ["src/*"],
  manifest_sha256: null,
};
const BUDGET = { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 };
const SPENT = { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 };

it("R2 rejects readyz 200 and 503 bodies that omit sandbox", () => {
  const doc = openapi();
  const responses = doc.paths["/readyz"].get.responses;
  expect(responses["200"].content["application/json"].schema.$ref).toBe("#/components/schemas/Ready");
  expect(responses["503"].content["application/json"].schema.$ref).toBe("#/components/schemas/NotReady");
  const validator = ajv();
  const ready = validator.compile(doc.components.schemas.Ready);
  const notReady = validator.compile(doc.components.schemas.NotReady);
  expect(missing(ready, { ready: true })).toContain("sandbox");
  expect(ready({ ready: true, sandbox: { write_confinement: "seatbelt" } })).toBe(true);
  expect(ready({ ready: true, sandbox: { write_confinement: "bwrap" } })).toBe(true);
  expect(missing(notReady, { ready: false, failing: ["db"] })).toContain("sandbox");
  expect(notReady({ ready: false, failing: ["sandbox"], sandbox: { write_confinement: "none" } })).toBe(true);
});

it("R2 requires Goal target, budget, and spent to match the view", () => {
  const goalSchema = openapi().components.schemas.Goal;
  const validator = ajv();
  const goal = validator.compile(goalSchema);
  const bare = { id: GOAL_ID, state: "classify", outcome: null, stop_reason: null };
  expect(missing(goal, bare)).toEqual(expect.arrayContaining(["target", "budget", "spent"]));
  expect(goal({ ...bare, target: TARGET, budget: BUDGET, spent: SPENT })).toBe(true);
  const required = goalSchema.required as string[];
  expect(required).toEqual(expect.arrayContaining(["target", "budget", "spent"]));
  const properties = goalSchema.properties as Record<string, { required?: string[] }>;
  expect(properties.target.required).toEqual([
    "kind", "origin", "fixture", "scenario", "base_commit", "allowed_scope", "manifest_sha256",
  ]);
  expect(properties.budget.required).toEqual([
    "max_tokens", "max_agent_turns", "max_worker_runs", "max_wall_clock_s",
  ]);
  expect(properties.spent.required).toEqual(["tokens", "agent_turns", "worker_runs", "wall_clock_s"]);
});

it("R2 rejects a goal.received schema instance that omits mock_output", () => {
  const validator = ajv();
  for (const rel of schemaFiles(CONTRACTS)) {
    validator.addSchema(JSON.parse(readFileSync(join(CONTRACTS, rel), "utf8")));
  }
  const check = validator.getSchema(`${BASE}events/goal.received.v1.schema.json`);
  if (!check) throw new Error("goal.received schema missing");
  const dropped = EVENT_PAYLOAD["goal.received"]() as { mock_output?: unknown };
  delete dropped.mock_output;
  expect(missing(check, dropped)).toContain("mock_output");
  expect(check(EVENT_PAYLOAD["goal.received"]())).toBe(true);
  expect(check({ ...EVENT_PAYLOAD["goal.received"](), mock_output: null })).toBe(true);
  const generated = readFileSync(
    join(REPO_ROOT, "src/shared-kernel/contracts/generated/events/goal.received.ts"),
    "utf8",
  );
  expect(generated).toContain("mock_output: string | null;");
  expect(generated).not.toContain("mock_output?:");
  const lock = JSON.parse(readFileSync(join(CONTRACTS, "LOCK.json"), "utf8")) as Record<string, string>;
  for (const rel of ["contracts/openapi/v1.yaml", "contracts/events/goal.received.v1.schema.json"]) {
    const sha = createHash("sha256").update(readFileSync(join(REPO_ROOT, rel))).digest("hex");
    expect(lock[rel]).toBe(sha);
  }
});
