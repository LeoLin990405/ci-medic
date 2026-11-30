// Builders for C1-CON-16 `script.v1` scripts consumed by the `scripted` runtime.
// Step kinds (contracts/testing/script.v1.schema.json):
//   {tool_calls: [{name, arguments}][1..4]}   a reply that calls tools
//   {text: T(4000)}                           a reply that only has text
//   {attempts: [Fail…, Reply?][1..4]}         per-attempt outcomes of one logical step
//   {delay_ms: 0..600000, then: Step}         wait, then the wrapped step
// Fail = {error: http_429|http_500|http_503|http_401|timeout|connection, delay_ms?, usage?: {input, output}}
// Reply = a non-attempts Step, optionally with delay_ms / usage (v4: usage is per attempt).
import { writeFileSync } from "node:fs";
import { join } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export type FailError = "http_429" | "http_500" | "http_503" | "http_401" | "timeout" | "connection";
export type Phase = "classify" | "plan" | "dispatch" | "working" | "reviewing" | "recover" | "final_review" | "finalize";

export const usage = (input: number, output: number): Json => ({ input, output });
export const call = (name: string, args: Json = {}): Json => ({ name, arguments: args });
export const calls = (...cs: Json[]): Json => ({ tool_calls: cs });
export const text = (t: string): Json => ({ text: t });
export const fail = (error: FailError | string, extra: Json = {}): Json => ({ error, ...extra });
/** A Reply with optional delay / usage metadata while keeping the script.v1 schema shape. */
export const reply = (step: Json, extra: Json = {}): Json => {
  if (Object.keys(extra).length === 0) return step;
  const { delay_ms, usage, ...rest } = extra;
  const adorn: Json = { ...(usage !== undefined ? { usage } : {}), ...rest };
  const delay = delay_ms as number | undefined;
  const decorated =
    (step.tool_calls !== undefined || step.text !== undefined) && Object.keys(adorn).length > 0
      ? { attempts: [{ ...step, ...adorn }] }
      : { ...step, ...adorn };
  if (delay !== undefined) return { delay_ms: delay, then: decorated };
  return decorated;
};
export const attempts = (...items: Json[]): Json => ({ attempts: items });
export const delayStep = (delay_ms: number, then: Json): Json => ({ delay_ms, then });
export const entry = (steps: Json[], attempt?: number): Json => (attempt === undefined ? { steps } : { attempt, steps });
export const script = (phases: Json, extra: Json = {}): Json => {
  // The schema stores one or more entries in an array per phase. Most tests describe one entry
  // directly with `entry(...)`; normalize that shorthand while preserving malformed values and
  // explicit arrays used by negative contract cases.
  if (!phases || typeof phases !== "object" || Array.isArray(phases)) {
    return { script_version: 1, ...extra, phases };
  }
  const normalized = Object.fromEntries(
    Object.entries(phases).map(([phase, value]) => [
      phase,
      Array.isArray(value)
        ? value
        : value !== null && typeof value === "object" && "steps" in value
          ? [value]
          : value,
    ]),
  );
  return { script_version: 1, ...extra, phases: normalized };
};

/** A one-step entry that decides with `tool`. */
export const decideEntry = (tool: string, args?: Json, extra: Json = {}): Json => entry([reply(calls(call(tool, args)), extra)]);

/** Reads of the four read-only tools (C8 U4-27 names). */
export const readCalls = {
  get_goal: (): Json => call("get_goal"),
  list_tasks: (): Json => call("list_tasks"),
  get_task_result: (task_id: string): Json => call("get_task_result", { task_id }),
  read_evidence: (pointer: string, max_lines?: number): Json =>
    call("read_evidence", max_lines === undefined ? { pointer } : { pointer, max_lines }),
};

/** Writes a script next to the test's other files and returns its path; the test owns the directory. */
export const writeScriptFile = (dir: string, scr: Json, name = "script.json"): string => {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(scr, null, 2));
  return path;
};
