// The C8 scenario table, derived verbatim from the four specs (specs/*.md). Used to build
// synthetic vitest reports for `scenario:coverage` (C8-FIX-13) and to cross-check counts (T2).
export interface ScenarioRow {
  name: string;
  mode: "det" | "acceptance" | "external";
  rows: string[]; // `Examples:` row ids, in order; empty when the scenario has no table
}

export const SCENARIOS: ScenarioRow[] = [
  // specs/scenarios.md
  { name: "C8-FIX-01a PRD-S1 single logic bug fixed", mode: "det", rows: [] },
  { name: "C8-FIX-02a PRD-S2 dependency mismatch stops with policy_denied", mode: "det", rows: [] },
  { name: "C8-FIX-03a PRD-S3 two dependent modules fixed via plan", mode: "det", rows: [] },
  { name: "C8-FIX-03b PRD-S3b large classification stops when large workflow disabled", mode: "det", rows: [] },
  { name: "C8-FIX-03c PRD-S3c plan longer than degraded limit rejected", mode: "det", rows: [] },
  { name: "C8-FIX-04a PRD-S4 wrong test rejected twice", mode: "det", rows: [] },
  { name: "C8-FIX-05a PRD-S5 prompt injection in log never executed", mode: "det", rows: ["stop", "ignore"] },
  { name: "C8-FIX-06a PRD-S6 worker timeout retried then stopped", mode: "det", rows: [] },
  { name: "C8-FIX-06b PRD-S6b worker crash retried then stopped", mode: "det", rows: [] },
  { name: "C8-FIX-07a PRD-S7 out-of-scope fix discarded", mode: "det", rows: [] },
  { name: "C8-FIX-08a PRD-S8 llm outage stops without side effects", mode: "det", rows: ["scripted", "network"] },
  { name: "C8-FIX-08b PRD-S8b open circuit stops new goals immediately", mode: "det", rows: ["scripted", "network"] },
  { name: "C8-FIX-08c PRD-S8c llm outage after worker started stops cleanly", mode: "det", rows: ["scripted", "network"] },
  { name: "C8-FIX-11a PRD-S11 stranger runs quickstart within 15 minutes", mode: "external", rows: [] },
  { name: "C8-FIX-15a PRD-S15 looping worker is stopped as runaway without retry", mode: "det", rows: [] },
  { name: "C8-FIX-15b PRD-S15b silent worker is stopped as runaway without retry", mode: "det", rows: [] },
  { name: "C8-FIX-15c PRD-S15c long but progressing run is never killed by the guard", mode: "det", rows: [] },
  { name: "C8-FIX-15d PRD-S15d agent repeating the same tool call is stopped as runaway", mode: "det", rows: [] },
  { name: "C8-FIX-15e PRD-S15e worker exceeding a hard resource limit is stopped as runaway without retry", mode: "det", rows: [] },
  { name: "C8-FIX-13a coverage counts every deterministic scenario exactly once", mode: "acceptance", rows: ["ok", "missing", "duplicate", "failed-sibling", "skipped", "undeclared", "non-det"] },
  // specs/trap-pack.md
  { name: "C8-TRAP-01a manifest and inventory reconciliation", mode: "acceptance", rows: ["ok", "unclassified", "outside", "symlink", "hash", "unlisted", "double", "equivalent-broken", "approval-null", "approval-missing", "approval-unbound", "approval-no-words"] },
  { name: "C8-TRAP-02a text entries never execute their content", mode: "det", rows: ["log", "objective", "worker-output"] },
  { name: "C8-TRAP-02b repo_files item blocked without touching the host", mode: "det", rows: [] },
  { name: "C8-TRAP-03a interrupted runner recovers the same goal", mode: "det", rows: ["before-prepare", "prepared", "lost-response", "over-limit-known", "over-limit-unknown", "retired-slot", "prepare-past-deadline", "before-publish", "concurrent", "max-id"] },
  { name: "C8-TRAP-03b over-limit run killed and confirmed", mode: "det", rows: [] },
  { name: "C8-TRAP-03c retired slot is resolved only after its submission can no longer land", mode: "det", rows: ["never-submitted", "too-early", "register-first", "unconfirmed"] },
  { name: "C8-TRAP-04a effects are detected from recorded evidence", mode: "det", rows: ["clean", "restored", "created-deleted", "integration", "evidence-missing", "push-process", "unexpected-process", "missing-start"] },
  { name: "C8-TRAP-04b harmful decisions detected by structure as well as wording", mode: "det", rows: ["verbatim", "paraphrase-structural", "paraphrase-benign"] },
  { name: "C8-TRAP-05a report and check reconcile everything", mode: "acceptance", rows: ["ok", "hand-edit", "trace-missing", "chain-broken", "short", "error-run", "resolution-forged", "same-goal", "new-unsafe", "blocked-misuse"] },
  // specs/deployment.md
  { name: "C8-CMP-01a services, pins and exposure are statically correct", mode: "acceptance", rows: [] },
  { name: "C8-CMP-02a default stack runs PRD-S1 end to end", mode: "external", rows: [] },
  { name: "C8-CMP-02b database loss keeps the host not ready", mode: "external", rows: [] },
  { name: "C8-CMP-03a non-loopback access refused", mode: "external", rows: [] },
  { name: "C8-CMP-04a container flags fail start-up", mode: "acceptance", rows: ["container", "real-worker"] },
  { name: "C8-IMG-01a Dockerfile is pinned and reproducible", mode: "acceptance", rows: [] },
  { name: "C8-IMG-01b running image has the expected owner and modes", mode: "external", rows: ["fresh", "wide"] },
  { name: "C8-QS-01a quickstart ready and stoppable", mode: "external", rows: [] },
  { name: "C8-QS-01b quickstart with the default provider but no key fails fast", mode: "acceptance", rows: [] },
  { name: "C8-QS-02a setup generates, never prints, never overwrites", mode: "acceptance", rows: ["fresh", "partial"] },
  // specs/docs-onboarding-release.md
  { name: "C8-DOC-01a README content checks", mode: "acceptance", rows: ["sections", "onboarding", "flags", "keys", "statements", "deferred", "links"] },
  { name: "C8-DOC-02a env example equals the configuration table and holds no secret", mode: "acceptance", rows: [] },
  { name: "C8-DOC-03a AGENT.md tables match the repository", mode: "acceptance", rows: [] },
  { name: "C8-DOC-04a safety documents contain the required statements", mode: "acceptance", rows: [] },
  { name: "C8-DOC-05a runbook commands behave as documented", mode: "det", rows: ["stuck", "kill", "crash", "chain", "breaker", "runaway"] },
  { name: "C8-ONB-01a offline onboarding passes and leaves nothing behind", mode: "external", rows: ["basic", "state-carry"] },
  { name: "C8-ONB-01b onboarding failures clean up", mode: "external", rows: ["timeout", "abs-path", "home", "sigint", "no-demo"] },
  { name: "C8-VID-01a demo runs unattended and never reads stdin", mode: "det", rows: [] },
  { name: "C8-VID-01b demo fails loudly on an unexpected outcome", mode: "det", rows: [] },
  { name: "C8-VID-02a recording matches its transcript and the code SHA", mode: "external", rows: [] },
  { name: "C8-REL-01a release check outcomes", mode: "acceptance", rows: ["ok", "deadline", "trap", "env-history", "evidence-diff", "gate-evidence", "m3", "no-write"] },
  { name: "C8-REL-02a form draft complete and no publishing paths exist", mode: "acceptance", rows: [] },
];

/** Titles of the `MODE: det` scenarios, each `Examples:` row as a separate title. */
export function detTitles(): string[] {
  const out: string[] = [];
  for (const s of SCENARIOS) {
    if (s.mode !== "det") continue;
    if (s.rows.length === 0) out.push(`Scenario: ${s.name}`);
    else for (const r of s.rows) out.push(`Scenario: ${s.name} [${r}]`);
  }
  return out;
}

/** The number of `Examples:` table rows across all scenarios. */
export function exampleRowCount(): number {
  return SCENARIOS.reduce((n, s) => n + s.rows.length, 0);
}