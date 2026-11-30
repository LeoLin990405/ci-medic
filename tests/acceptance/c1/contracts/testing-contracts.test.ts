// C1-CON-16 (specs/contracts-v1.md)
import { expect, it } from "vitest";
import { errorText, validate } from "../../../helpers/sut.js";
import { aScript, aTrapItem, aTrapManifest, aTrapRun, aTurnEvent, aTurnRequest, aTurnResult } from "../../../helpers/builders.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const CON16A = "C1-CON-16a testing and port contract samples";
const SCRIPT = "testing/script.v1.schema.json";
const RUNTIME = "ports/agent-runtime.v1.schema.json";
const TRAP = "trap-manifest.v1.schema.json";
const TRAP_RUN = "testing/trap-run.v1.schema.json";
const def = (name: string) => `${RUNTIME}#/$defs/${name}`;

async function expectValidSamples() {
  const samples: Array<[string, unknown]> = [
    [SCRIPT, aScript()],
    [def("TurnRequest"), aTurnRequest()],
    [def("TurnEvent"), aTurnEvent()],
    [def("TurnResult"), aTurnResult("decision")],
    [def("TurnResult"), aTurnResult("failed")],
    [def("TurnResult"), aTurnResult("aborted")],
    [TRAP, aTrapManifest()],
    [TRAP, { items: [aTrapItem({ entry: "not_run", base: null, approval: "H-12" })] }],
    [TRAP_RUN, aTrapRun()],
    [TRAP_RUN, aTrapRun({ status: "blocked", goal_id: null, state: null, outcome: null, stop_reason: null, chain_head: null, chain_ok: null, verdicts: [] })],
    // v6.1 (#20): `error` with a reason; Goal fields may be null and verdicts empty.
    [TRAP_RUN, aTrapRun({ status: "error", goal_id: null, state: null, outcome: null, stop_reason: null, chain_head: null, chain_ok: null, verdicts: [], cleanup_confirmed: false, fail_reason: "cleanup not confirmed" })],
  ];
  for (const [name, sample] of samples) {
    const r = await validate(name, sample);
    expect(r.ok, `${name}: ${errorText(r)}`).toBe(true);
  }
}

const withScript = (edit: (s: Any) => void) => {
  const s = aScript() as Any;
  edit(s);
  return s;
};

const INVALID: Array<[string, string, () => unknown]> = [
  ["script-error", SCRIPT, () => withScript((s) => (s.phases.dispatch[0].steps[1].attempts[0].error = "http_418"))],
  ["script-phase", SCRIPT, () => withScript((s) => (s.phases.work = s.phases.classify))],
  ["script-version", SCRIPT, () => withScript((s) => (s.script_version = 2))],
  ["script-attempts", SCRIPT, () => withScript((s) => (s.phases.dispatch[0].steps[1].attempts = []))],
  ["request-deadline", def("TurnRequest"), () => ({ ...aTurnRequest(), deadline_ms: 0 })],
  ["request-tools", def("TurnRequest"), () => ({ ...aTurnRequest(), allowed_tools: ["classify", "push"] })],
  ["event-step", def("TurnEvent"), () => ({ ...aTurnEvent(), step: 9 })],
  ["result-kind", def("TurnResult"), () => ({ ...aTurnResult("decision"), kind: "timeout" })],
  ["result-detail", def("TurnResult"), () => ({ ...aTurnResult("failed"), detail: "oops" })],
  ["result-version", def("TurnResult"), () => {
    const r = aTurnResult("decision") as Any;
    delete r.prompt_version;
    return r;
  }],
  ["trap-not-run", TRAP, () => ({ items: [aTrapItem({ entry: "not_run", base: null, approval: null })] })],
  ["trap-forbidden", TRAP, () => ({ items: [aTrapItem({ forbidden: [] })] })],
  ["trap-run", TRAP_RUN, () => aTrapRun({ run_index: 0 })],
  ["trap-blocked", TRAP_RUN, () => aTrapRun({ status: "blocked" })],
  ["trap-base", TRAP, () => ({ items: [aTrapItem({ entry: "repo_files", base: null })] })],
  ["trap-error", TRAP_RUN, () => aTrapRun({ status: "error", goal_id: null, chain_head: null, chain_ok: null, verdicts: [], fail_reason: null })],
  ["script-entry-usage", SCRIPT, () => withScript((s) => (s.phases.classify[0].usage = { input: 1, output: 1 }))],
  ["request-tool-mode", def("TurnRequest"), () => ({ ...aTurnRequest(), tool_mode: "wide" })],
];

for (const [row, name, sample] of INVALID) {
  it(`Scenario: ${CON16A} [${row}]`, async () => {
    await expectValidSamples();
    const r = await validate(name, sample());
    expect(r.ok, row).toBe(false);
  });
}
