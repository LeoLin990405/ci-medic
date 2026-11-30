// R5-05: a .vN schema verifies through LOCK.json at runtime, and a tampered file does not.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { anEvent } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const KERNEL = "src/shared-kernel/index.ts";
const tmp = useTmpDirs();

type Check = (value: unknown) => { ok: boolean; errors?: Array<{ code?: string }> };
type Validator = (name: string, opts?: { contractsDir?: string }) => Check;
type ValidateEvent = (envelope: unknown, opts?: { contractsDir?: string }) => { ok: boolean; errors?: Array<{ code?: string }> };

it("validates a lock-verified event version and rejects a tampered schema", async () => {
  const validator = await importOrFail<Validator>(KERNEL, "validator");
  const validateEvent = await importOrFail<ValidateEvent>(KERNEL, "validateEvent");
  const repo = tmp("r5-lock");
  const contracts = join(repo, "contracts");
  mkdirSync(join(contracts, "events"), { recursive: true });
  const rel = "events/worker.exited.v2.schema.json";
  const body = readFileSync(repoPath("contracts/events/worker.exited.v1.schema.json"), "utf8")
    .replaceAll("worker.exited.v1", "worker.exited.v2");
  const schemaPath = join(contracts, rel);
  writeFileSync(schemaPath, body);
  const hash = createHash("sha256").update(readFileSync(schemaPath)).digest("hex");
  writeFileSync(join(contracts, "LOCK.json"), `${JSON.stringify({ [`contracts/${rel}`]: hash })}\n`);
  const event = anEvent("worker.exited") as { v: number; payload: unknown };
  event.v = 2;
  const opts = { contractsDir: contracts };
  const payload = validator(`events/worker.exited.v2.schema.json`, opts)(event.payload);
  expect(payload.ok, JSON.stringify(payload.errors)).toBe(true);
  const envelope = validateEvent(event, opts);
  expect(envelope.ok, JSON.stringify(envelope.errors)).toBe(true);

  writeFileSync(schemaPath, body.replace("\"task_id\"", "\"taskId\""));
  const tampered = validator("events/worker.exited.v2.schema.json", opts)(event.payload);
  expect(tampered.ok).toBe(false);
  expect(tampered.errors?.some((error) => error.code === "unknown_schema")).toBe(true);
  const tamperedEvent = validateEvent(event, opts);
  expect(tamperedEvent.ok).toBe(false);
  expect(tamperedEvent.errors?.some((error) => error.code === "unknown_schema")).toBe(true);
});

it("validates a locked v2 payload that is not a v1 payload", async () => {
  const validateEvent = await importOrFail<ValidateEvent>(KERNEL, "validateEvent");
  const repo = tmp("r6-lock-v2");
  const contracts = join(repo, "contracts");
  mkdirSync(join(contracts, "events"), { recursive: true });
  const rel = "events/worker.output.v2.schema.json";
  const body = `${JSON.stringify({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://cimedic.local/contracts/events/worker.output.v2.schema.json",
    type: "object",
    additionalProperties: false,
    required: ["generation"],
    properties: { generation: { type: "integer", minimum: 2 } },
  })}\n`;
  const schemaPath = join(contracts, rel);
  writeFileSync(schemaPath, body);
  const hash = createHash("sha256").update(readFileSync(schemaPath)).digest("hex");
  writeFileSync(join(contracts, "LOCK.json"), `${JSON.stringify({ [`contracts/${rel}`]: hash })}\n`);
  const event = anEvent("worker.output") as { v: number; payload: unknown };
  event.v = 2;
  event.payload = { generation: 2 };
  const result = validateEvent(event, { contractsDir: contracts });
  expect(result.ok, JSON.stringify(result.errors)).toBe(true);
});
