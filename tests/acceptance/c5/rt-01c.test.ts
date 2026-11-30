// C5-RT-01c (specs/turn-runtime.md): every TurnResult and TurnEvent of the acceptance run validates
// against C1 `agent-runtime.v1`, and each contract value the specs use appears at least once.
//
// The C5 cases live in several files and vitest runs each file in its own process, so this case
// starts the whole C5 suite once more in a child process with C5_COLLECT_DIR set: the harness then
// appends every TurnResult and its TurnEvents there (harness.ts `recordForValidation`). This file
// is excluded from that nested run.
import { expect, it, vi } from "vitest";
import { validate } from "../../helpers/sut.js";
import { readCollected, runAcceptanceWithCollection, tmpDir } from "../../helpers/c5/harness.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

vi.setConfig({ testTimeout: 55 * 60_000, hookTimeout: 60_000 });

/** Every `detail` the C5 specs use (all thirteen values of C1-CON-16). */
const USED_DETAILS = [
  "multiple_decisions", "raw_args_unavailable", "retries_exhausted", "attempt_cap", "auth_failed", "circuit_open", "credential_missing",
  "script_exhausted", "script_mismatch", "budget_insufficient", "adapter_internal_error", "step_limit", "invalid_arguments",
];
const ABORT_REASONS = ["turn_timeout", "kill", "runaway", "lease_lost", "shutdown", "event_sink_failed", "event_sink_timeout"];

it("Scenario: C5-RT-01c all results of the acceptance run validate", async () => {
  const dir = tmpDir("rt01c");
  const nested = runAcceptanceWithCollection(dir, 50 * 60_000);
  const collected = readCollected(dir);
  expect(collected.length, `the nested run collected TurnResults (exit code ${nested.code}; stderr: ${nested.stderr.slice(0, 500)})`).toBeGreaterThan(0);

  const kinds = new Set<string>();
  const failures = new Set<string>();
  const aborts = new Set<string>();
  const details = new Set<string>();
  let results = 0;
  let events = 0;
  for (const item of collected) {
    const r: Json = item.result;
    const checked = await validate("ports/agent-runtime.v1.schema.json#/$defs/TurnResult", r);
    expect(checked.ok, `${item.label}: TurnResult validates (${JSON.stringify(checked.errors)})`).toBe(true);
    results += 1;
    kinds.add(String(r.kind));
    if (r.kind === "failed") {
      failures.add(String(r.failure));
      details.add(String(r.detail));
    }
    if (r.kind === "aborted") aborts.add(String(r.abort_reason));
    for (const e of item.events as Json[]) {
      const checkedEvent = await validate("ports/agent-runtime.v1.schema.json#/$defs/TurnEvent", e);
      expect(checkedEvent.ok, `${item.label}: TurnEvent validates (${JSON.stringify(checkedEvent.errors)})`).toBe(true);
      events += 1;
    }
  }
  expect(results).toBeGreaterThan(0);
  expect(events, "TurnEvents were collected too").toBeGreaterThan(0);
  expect([...kinds].sort(), "kind: all three").toEqual(["aborted", "decision", "failed"]);
  expect([...failures].sort(), "failure: all three").toEqual(["agent_step_limit", "invalid_decision", "llm_unavailable"]);
  expect([...aborts].sort(), "abort_reason: all seven").toEqual([...ABORT_REASONS].sort());
  for (const d of USED_DETAILS) expect(details.has(d), `detail ${d} appears at least once`).toBe(true);
});
