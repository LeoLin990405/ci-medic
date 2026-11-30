// The stable entry points the C1 acceptance tests call. Every module path here is either
// named by the C1 specs or is a context's public `index.ts`; the export names are the
// ones the specs use. Assumptions beyond the specs are listed in the tester report
// (docs/changes/c1-foundation/reports/tester-T2-*.md, QUESTION section).
import { importOrFail } from "./importOrFail.js";

export const ENTRY = {
  sharedKernel: "src/shared-kernel/index.ts",
  scope: "src/shared-kernel/scope/index.ts",
  fakes: "src/shared-kernel/testing/fakes/index.ts",
  infra: "src/infra/index.ts",
  orchestration: "src/orchestration/index.ts",
  hostMain: "src/main.ts",
  cliMain: "src/cli-main.ts",
  driver: "gate/driver/index.mjs",
} as const;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** An export of `src/shared-kernel/index.ts` (redaction, hash chain, contracts helpers, factory helper). */
export function sk(name: string): Promise<Any> {
  return importOrFail(ENTRY.sharedKernel, name);
}

/** An export of `src/infra/index.ts` (config, secrets, flags, logger, telemetry, C1 port factories). */
export function infra(name: string): Promise<Any> {
  return importOrFail(ENTRY.infra, name);
}

/** An export of `src/shared-kernel/testing/fakes/index.ts` (C1-PORT-01). */
export function fakes(name: string): Promise<Any> {
  return importOrFail(ENTRY.fakes, name);
}

export interface ValidationResult {
  ok: boolean;
  value?: unknown;
  errors?: Array<{ path: string; code: string; message?: string }>;
}

/**
 * `validator(name)(value)` from C1-CON-09. `name` is the schema path under `contracts/`,
 * optionally followed by a JSON pointer (`ids.schema.json#/$defs/goal_id`). The returned
 * function runs the schema and the contract's semantic checks (C1-CON-10).
 */
export async function validate(name: string, value: unknown): Promise<ValidationResult> {
  const validator = await sk("validator");
  return (validator(name) as (v: unknown) => ValidationResult)(value);
}

/** `validateEvent(envelope)`: envelope schema + payload schema + semantic checks. */
export async function validateEvent(envelope: unknown): Promise<ValidationResult> {
  const fn = await sk("validateEvent");
  return fn(envelope) as ValidationResult;
}

/** Text of a validation failure, for `toContain` checks on codes, paths and messages. */
export function errorText(result: ValidationResult): string {
  return JSON.stringify(result.errors ?? []);
}
