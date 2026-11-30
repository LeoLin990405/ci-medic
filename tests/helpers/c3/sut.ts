// The stable entry points the C3 acceptance tests call (tasks.md「公开入口」):
// `src/orchestration/index.ts` and `src/shared-kernel/scope/index.ts`. Every load goes
// through importOrFail, so a missing module or export fails inside the case.
import { createHash } from "node:crypto";
import { importAllOrFail, importOrFail } from "../importOrFail.js";
import { ENTRY, validate, validateEvent, type ValidationResult } from "../sut.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export const ORCH_EXPORTS = [
  "Goal", "step", "projection", "allowedTools", "emergencyStop", "check", "scanOverreach",
  "detectRunaway", "mergeBudget", "deriveId", "Budget", "Spent",
] as const;
export const SCOPE_EXPORTS = ["ScopeGlob", "Scope", "matches"] as const;

/** An export of `src/orchestration/index.ts`. */
export function orch(name: (typeof ORCH_EXPORTS)[number]): Promise<Any> {
  return importOrFail(ENTRY.orchestration, name);
}

/** An export of `src/shared-kernel/scope/index.ts`. */
export function scope(name: (typeof SCOPE_EXPORTS)[number]): Promise<Any> {
  return importOrFail(ENTRY.scope, name);
}

/** The state-machine functions every harness run needs. */
export interface Machine {
  Goal: { create: (cmd: Any, deps: Any) => Any; rehydrate: (events: Any[], deps: Any) => Any };
  step: (state: Any, event: Any, deps: Any) => { state: Any; effects: Any[] };
  projection: (state: Any) => Any;
  allowedTools: (state: Any) => string[];
  check: (state: Any, decision: Any, ctx: Any) => Any;
  detectRunaway: (state: Any, limits: Any, nowTs: string) => Any;
}

export async function loadMachine(): Promise<Machine> {
  return importAllOrFail<Machine>(ENTRY.orchestration, ["Goal", "step", "projection", "allowedTools", "check", "detectRunaway"]);
}

/** Test sha256 (`node:crypto`), the only injected dependency (design.md §4). */
export const sha256hex = (utf8: string): string => createHash("sha256").update(utf8, "utf8").digest("hex");
export const DEPS = Object.freeze({ hash: sha256hex });

/** C1 `validator("command:<kind>")`: the command's payload against `contracts/commands/<kind>.v1.schema.json`. */
export function validateCommand(kind: "start_worker" | "stop_worker" | "run_review", payload: unknown): Promise<ValidationResult> {
  return validate(`commands/${kind}.v1.schema.json`, payload);
}

export { validate, validateEvent };
export type { ValidationResult };
