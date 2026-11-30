// Q-C7-D-20 (H-38 B-1/G-6): the OpenAPI `Goal` schema carries `target`, `budget`, `spent`, and the
// canonical goal view the HTTP layer serializes conforms to it POSITIVELY. The C7 HTTP handler is
// not part of this rehearsal's merge set, so conformance is asserted against the shared canonical
// goal view builder (tests/helpers/builders.ts aGoalView) that the C7 skeleton serves.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";
import { REPO_ROOT } from "../../helpers/repo.js";
import { aGoalView } from "../../helpers/builders.js";
import { pointer, yamlLib } from "../../helpers/openapi.js";

async function goalSchema(): Promise<Record<string, unknown>> {
  const { parse } = await yamlLib();
  const doc = parse(readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8"));
  const schema = pointer(doc, "#/components/schemas/Goal");
  expect(schema).toBeDefined();
  return schema as Record<string, unknown>;
}

it("Q-C7-D-20: Goal requires target, budget and spent", async () => {
  const schema = await goalSchema();
  const required = schema["required"] as string[];
  for (const field of ["target", "budget", "spent"]) {
    expect(required).toContain(field);
    expect((schema["properties"] as Record<string, unknown>)[field]).toBeDefined();
  }
});

it("Q-C7-D-20: the canonical goal view conforms to the OpenAPI Goal schema (positive)", async () => {
  const schema = await goalSchema();
  const ajv = new Ajv2020({ strict: false });
  const validate = ajv.compile(schema);
  const goal = aGoalView();
  expect(validate(goal), JSON.stringify(validate.errors)).toBe(true);
});

it("Q-C7-D-20: dropping target, budget or spent breaks conformance", async () => {
  const schema = await goalSchema();
  const ajv = new Ajv2020({ strict: false });
  const validate = ajv.compile(schema);
  for (const field of ["target", "budget", "spent"] as const) {
    const partial: Record<string, unknown> = { ...aGoalView() };
    delete partial[field];
    expect(validate(partial), `missing ${field} must fail`).toBe(false);
  }
});
