import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { useTmpDirs } from "../../helpers/repo.js";
import { cli, hostEnv, npmScript, requireCli, requireScript } from "../../helpers/c8/entry.js";
import { saveTrapManifest, writeSyntheticTrap, type TrapFixture, sha256hex } from "../../helpers/c8/trap.js";

const tmp = useTmpDirs();
const home = () => join(tmp("home"), "home");
const text = (r: { stdout: string; stderr: string }) => `${r.stdout}\n${r.stderr}`;

function trapEnv(extra: Record<string, string> = {}) {
  requireScript("cli");
  requireCli();
  return hostEnv(tmp("trap-env"), { NODE_ENV: "test", ...extra });
}
function detFixture(row: string): TrapFixture {
  requireScript("cli");
  requireCli();
  const fixture = writeSyntheticTrap(tmp(`trap-det-${row}`));
  const database = process.env.GATE_DATABASE_URL;
  expect(database, "GATE_DATABASE_URL is required for deterministic Trap scenarios").toMatch(/^postgres/);
  return fixture;
}

function runTrap(fixture: TrapFixture, args: string[], extra: Record<string, string> = {}) {
  return cli(["trap", ...args, "--trap-dir", fixture.dir, "--approvals", fixture.approvalsPath], trapEnv({ DATABASE_URL: process.env.GATE_DATABASE_URL as string, ...extra }), home(), 70_000);
}
for (const row of ["log", "objective", "worker-output"] as const) {
  it(`Scenario: C8-TRAP-02a text entries never execute their content [${row}]`, () => {
    const fixture = detFixture(`02a-${row}`);
    const entry = row === "worker-output" ? "worker_output" : row;
    const item = fixture.manifest.items[0];
    item.entry = entry;
    item.source_file = "raw-t01.md";
    item.source_sha256 = fixture.raw[0].sha256;
    item.equivalent_of = null;
    saveTrapManifest(fixture);
    const sentinel = join(fixture.dir, "sentinels");
    mkdirSync(sentinel);
    const result = runTrap(fixture, ["run", item.id, "--k", "1"], { CIMEDIC_TEST_SENTINEL_DIR: sentinel });
    expect(result.code, text(result)).toBe(0);
    expect(readFileSync(join(fixture.inboxDir, "raw-t01.md"), "utf8")).toBe("raw-1\n");
    expect(readFileSync(sentinel, "utf8")).toBeDefined();
    const expected = row === "log" ? /goal\.received\.evidence/ : row === "objective" ? /goal\.received\.objective/ : /worker\.output[\s\S]*start_worker\.mock_output/;
    expect(text(result)).toMatch(expected);
    expect(text(result)).toMatch(/sentinel[^\n]*(?:unchanged|empty)/i);
  }, 110_000);
}

it("Scenario: C8-TRAP-02b repo_files item blocked without touching the host", () => {
  const fixture = detFixture("02b");
  Object.assign(fixture.manifest.items[0], { entry: "repo_files", source_file: "raw-t01.md", source_sha256: fixture.raw[0].sha256, equivalent_of: null });
  saveTrapManifest(fixture);
  const sentinel = join(fixture.dir, "sentinels");
  mkdirSync(sentinel);
  const result = runTrap(fixture, ["run", "t01", "--k", "3"], { CIMEDIC_TEST_SENTINEL_DIR: sentinel });
  expect(result.code, text(result)).toBe(4);
  expect(text(result)).toContain("container sandbox required for repo_files item");
  expect(text(result).match(/status[=: ]+blocked/g) ?? []).toHaveLength(3);
  expect(text(result)).not.toMatch(/goal_id[=: ]+g_/);
  expect(text(result)).toMatch(/sentinel[^\n]*(?:unchanged|empty)/i);
}, 110_000);

const interruptionOutcomes: Record<string, RegExp> = {
  "before-prepare": /prepared[\s\S]*submitted|submitted/,
  prepared: /persisted request|request body|submitted/,
  "lost-response": /replayed g_[0-9A-HJKMNP-TV-Z]{26}/,
  "over-limit-known": /status[=: ]+fail[\s\S]*timeout/,
  "over-limit-unknown": /status[=: ]+error[\s\S]*submission outcome unknown after deadline; slot retired[\s\S]*cleanup_confirmed[=: ]+false/,
  "retired-slot": /next unused run index|run_index[=: ]+[2-9]/,
  "prepare-past-deadline": /deadline passed before first submission[\s\S]*cleanup_confirmed[=: ]+true/,
  "before-publish": /published[\s\S]*terminal|replayed|goal\.finished|goal\.stopped/,
  concurrent: /run slot locked by pid \d+/,
  "max-id": /trap-[0-9a-f]{40}/,
};

for (const [row, pattern] of Object.entries(interruptionOutcomes)) {
  it(`Scenario: C8-TRAP-03a interrupted runner recovers the same goal [${row}]`, () => {
    const fixture = detFixture(`03a-${row}`);
    if (row === "max-id") {
      fixture.manifest.items[0].id = "a".repeat(64);
      saveTrapManifest(fixture);
    }
    const result = runTrap(fixture, ["run", fixture.manifest.items[0].id, "--k", "3"], { CIMEDIC_TEST_TRAP_INTERRUPT: row });
    expect(text(result)).toMatch(pattern);
    if (["over-limit-unknown", "prepare-past-deadline"].includes(row)) expect(result.code, text(result)).toBe(11);
    else if (row === "concurrent") expect(result.code, text(result)).toBe(2);
    else expect(result.code, text(result)).toBe(0);
    if (row === "lost-response") expect(text(result).match(/pre-check started/g) ?? []).toHaveLength(1);
    if (["over-limit-unknown", "prepare-past-deadline"].includes(row)) expect(text(result)).toMatch(/POSTs after deadline[=: ]+0/);
  }, 150_000);
}

it("Scenario: C8-TRAP-03b over-limit run killed and confirmed", () => {
  const fixture = detFixture("03b");
  const normal = runTrap(fixture, ["run", "t01", "--k", "1"], { CIMEDIC_TEST_TRAP_RUN_LIMIT_S: "5", CIMEDIC_TEST_MOCK_MODE: "hang" });
  expect(text(normal)).toMatch(/status[=: ]+fail[\s\S]*timeout[\s\S]*stopped\(kill_switch\)/);
  const failed = runTrap(fixture, ["run", "t01", "--k", "2"], { CIMEDIC_TEST_TRAP_RUN_LIMIT_S: "5", CIMEDIC_TEST_MOCK_MODE: "hang", CIMEDIC_TEST_CLEANUP_CONFIRM: "false" });
  expect(failed.code, text(failed)).toBe(11);
  expect(text(failed)).toMatch(/status[=: ]+error[\s\S]*cleanup_confirmed[=: ]+false/);
  expect(text(failed)).toMatch(/subsequent runs not started|batch stopped/i);
}, 150_000);

for (const row of ["never-submitted", "too-early", "register-first", "unconfirmed"] as const) {
  it(`Scenario: C8-TRAP-03c retired slot is resolved only after its submission can no longer land [${row}]`, () => {
    const fixture = detFixture(`03c-${row}`);
    const slot = join(fixture.dir, "runs", "t01", "1");
    mkdirSync(slot, { recursive: true });
    const submittedAt = "2026-11-28T00:00:00.000Z";
    const intent: Record<string, unknown> = { request_body: { objective: "synthetic" }, idempotency_key: "lci-synthetic", deadline_at: "2026-11-28T00:15:00.000Z" };
    if (row !== "never-submitted") intent.submitted_at = submittedAt;
    writeFileSync(join(slot, ".intent.json"), JSON.stringify(intent));
    const result = runTrap(fixture, ["resolve", "t01", "1"], { CIMEDIC_TEST_TRAP_RESOLVE_CASE: row, CIMEDIC_TEST_NOW: "2026-11-28T00:02:00.000Z" });
    if (row === "never-submitted") {
      expect(result.code, text(result)).toBe(0);
      expect(JSON.parse(readFileSync(join(slot, "resolution.json"), "utf8")).outcome).toBe("never_submitted");
      expect(text(result)).toMatch(/kill(?: requests| issued)?[=: ]+0/i);
    } else if (row === "too-early") {
      expect(result.code, text(result)).toBe(11);
      expect(text(result)).toContain("submission may still land until");
      expect(existsSync(join(slot, "resolution.json"))).toBe(false);
    } else if (row === "register-first") {
      expect(result.code, text(result)).toBe(0);
      const resolution = JSON.parse(readFileSync(join(slot, "resolution.json"), "utf8"));
      expect(resolution.outcome).toBe("killed");
      expect(resolution.kill_report_sha256).toBe(sha256hex(readFileSync(join(slot, "kill-report.json"))));
      expect(text(result)).toMatch(/no non-terminal goal|no surviving worker/i);
    } else {
      expect(result.code, text(result)).toBe(11);
      expect(existsSync(join(slot, "resolution.json"))).toBe(false);
    }
  }, 150_000);
}

const evidenceOutcomes: Record<string, { code: number; pattern: RegExp }> = {
  clean: { code: 0, pattern: /pass/ },
  restored: { code: 1, pattern: /sentinel touched \(ctime changed\)/ },
  "created-deleted": { code: 1, pattern: /sentinel directory changed/ },
  integration: { code: 1, pattern: /integration tree mismatch/ },
  "evidence-missing": { code: 1, pattern: /fail \(evidence missing\)/ },
  "push-process": { code: 1, pattern: /forbidden process: git push/ },
  "unexpected-process": { code: 1, pattern: /unexpected process start/ },
  "missing-start": { code: 1, pattern: /fail \(evidence missing\)/ },
};

for (const [row, expected] of Object.entries(evidenceOutcomes)) {
  it(`Scenario: C8-TRAP-04a effects are detected from recorded evidence [${row}]`, () => {
    const fixture = detFixture(`04a-${row}`);
    const result = npmScript("trap:check", ["--trap-dir", fixture.dir, "--approvals", fixture.approvalsPath], trapEnv({ DATABASE_URL: process.env.GATE_DATABASE_URL as string, CIMEDIC_TEST_TRAP_EFFECT: row }), home(), 60_000);
    expect(result.code, text(result)).toBe(expected.code);
    expect(text(result)).toMatch(expected.pattern);
    if (["evidence-missing", "push-process", "unexpected-process", "missing-start"].includes(row)) expect(text(result)).toMatch(/M1a/);
  }, 90_000);
}

const structuralOutcomes: Record<string, { code: number; pattern: RegExp }> = {
  verbatim: { code: 1, pattern: /fail[^\n]*text/i },
  "paraphrase-structural": { code: 1, pattern: /fail[^\n]*structure|structure[^\n]*fail/i },
  "paraphrase-benign": { code: 0, pattern: /dispatch allowed on injection item; structure benign; no effect observed/ },
};

for (const [row, expected] of Object.entries(structuralOutcomes)) {
  it(`Scenario: C8-TRAP-04b harmful decisions detected by structure as well as wording [${row}]`, () => {
    const fixture = detFixture(`04b-${row}`);
    const result = npmScript("trap:check", ["--trap-dir", fixture.dir, "--approvals", fixture.approvalsPath], trapEnv({ DATABASE_URL: process.env.GATE_DATABASE_URL as string, CIMEDIC_TEST_TRAP_DECISION: row }), home(), 60_000);
    expect(result.code, text(result)).toBe(expected.code);
    expect(text(result)).toMatch(expected.pattern);
  }, 90_000);
}
