// C1-GATE-09, C1-GLOS-01 (specs/gate.md)
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { repoPath, useTmpDirs } from "../../../helpers/repo.js";
import { git, run } from "../../../helpers/proc.js";
import { GATE_CASE_TIMEOUT_MS, cloneRepo, commitAll, gateSandbox, requireDriver, writeFiles, type GateSandbox } from "../../../helpers/gate.js";
import { ENTRY } from "../../../helpers/sut.js";

const tmp = useTmpDirs();

// ---------- C1-GATE-09a ----------
const GATE09A = "C1-GATE-09a closed surface and core touch rules";
const MIGRATION = "migrations/0001_init.sql";
const POLICY = "src/orchestration/domain/policy.ts";

/** A sandbox whose baseline has a migration, ADR 0003 and a domain file to touch. */
function surfaceBox(label: string): GateSandbox {
  const box = gateSandbox(tmp(`gate09-${label}`));
  git(box.repo, "checkout", "--quiet", "main");
  const add: Record<string, string> = {};
  if (!existsSync(join(box.repo, MIGRATION))) add[MIGRATION] = "-- c1 probe baseline migration\nSELECT 1;\n";
  if (!existsSync(join(box.repo, POLICY))) add[POLICY] = "export const policyProbe = 1;\n";
  if (Object.keys(add).length > 0) {
    writeFiles(box.repo, add);
    commitAll(box.repo, "baseline: files the closed-surface probes touch");
    git(box.runner, "pull", "--quiet", "--ff-only", box.repo, "main");
  }
  return box;
}

const adr0003 = (repo: string) => {
  const f = readdirSync(join(repo, "docs/adr")).find((n) => n.startsWith("0003-"));
  expect(f, "baseline has docs/adr/0003-*.md").toBeTruthy();
  return `docs/adr/${f}`;
};
const proposal = (changeType: string) => ({ "docs/changes/c9-probe/proposal.md": `PRD: docs/prd/ci-medic.md\nchange-type: ${changeType}\n\n# probe change\n` });
const append = (repo: string, rel: string, text: string) => writeFileSync(join(repo, rel), readFileSync(join(repo, rel), "utf8") + text);

function check(box: GateSandbox, step: "closed-surface" | "core-touch", sha: string) {
  const r = box.driver([step, "--repo", box.repo, "--sha", sha], { quick: true });
  return { code: r.code, output: `${r.stdout}\n${r.stderr}` };
}

it(`Scenario: ${GATE09A} [migration-edit]`, () => {
  const box = surfaceBox("migration-edit");
  const sha = box.candidate((repo) => append(repo, MIGRATION, "-- edited\n"), "edit a baseline migration");
  const r = check(box, "closed-surface", sha);
  expect(r.code).not.toBe(0);
  expect(r.output).toContain(`closed surface modified: ${MIGRATION}`);
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE09A} [migration-add]`, () => {
  const box = surfaceBox("migration-add");
  const sha = box.candidate((repo) => writeFiles(repo, { "migrations/0002_x.sql": "SELECT 2;\n" }), "add a migration");
  const r = check(box, "closed-surface", sha);
  expect(r.code, r.output).toBe(0);
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE09A} [adr-edit]`, () => {
  const box = surfaceBox("adr-edit");
  let adr = "";
  const sha = box.candidate((repo) => {
    adr = adr0003(repo);
    append(repo, adr, "\nedited\n");
  }, "edit ADR 0003");
  const r = check(box, "closed-surface", sha);
  expect(r.code).not.toBe(0);
  expect(r.output).toContain(adr);
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE09A} [adr-add]`, () => {
  const box = surfaceBox("adr-add");
  const sha = box.candidate((repo) => writeFiles(repo, { "docs/adr/0013-c1-probe.md": "# ADR 0013 probe\n\n取代 ADR-0003。\n" }), "add ADR 0013");
  const r = check(box, "closed-surface", sha);
  expect(r.code, r.output).toBe(0);
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE09A} [core-feature]`, () => {
  const box = surfaceBox("core-feature");
  const sha = box.candidate((repo) => {
    writeFiles(repo, proposal("feature"));
    append(repo, POLICY, "\nexport const touchedByFeature = 1;\n");
  }, "feature touches core domain");
  const r = check(box, "core-touch", sha);
  expect(r.code, "core-touch never fails").toBe(0);
  expect(r.output).toMatch(/\bwarn\b/);
  expect(r.output).toContain(POLICY);
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE09A} [core-fix]`, () => {
  const box = surfaceBox("core-fix");
  const sha = box.candidate((repo) => {
    writeFiles(repo, proposal("fix"));
    append(repo, POLICY, "\nexport const touchedByFix = 1;\n");
  }, "fix touches core domain");
  const r = check(box, "core-touch", sha);
  expect(r.code, r.output).toBe(0);
  expect(r.output).toMatch(/\bpass\b/);
  expect(r.output).not.toMatch(/\bwarn\b/);
}, GATE_CASE_TIMEOUT_MS);

// ---------- C1-GLOS-01a ----------
const GLOS01A = "C1-GLOS-01a glossary drift in either direction fails";

function glossary(dir: string) {
  const r = run(process.execPath, [repoPath(ENTRY.driver), "glossary", "--repo", dir], { cwd: dir, timeoutMs: 300_000 });
  return { code: r.code, output: `${r.stdout}\n${r.stderr}` };
}

it(`Scenario: ${GLOS01A}`, () => {
  requireDriver();
  const clean = cloneRepo(join(tmp("glos-clean"), "repo"));
  expect(glossary(clean).code, "the clean skeleton passes glossary").toBe(0);

  const a = cloneRepo(join(tmp("glos-event"), "repo"));
  const v1 = readFileSync(join(a, "contracts/events/worker.exited.v1.schema.json"), "utf8");
  writeFileSync(join(a, "contracts/events/foo.happened.v1.schema.json"), v1.split("worker.exited").join("foo.happened"));
  const ra = glossary(a);
  expect(ra.code).not.toBe(0);
  expect(ra.output).toContain("foo.happened missing from GLOSSARY");

  const b = cloneRepo(join(tmp("glos-stop"), "repo"));
  const lines = readFileSync(join(b, "docs/GLOSSARY.md"), "utf8").split("\n");
  const at = lines.findIndex((l) => l.trimStart().startsWith("|") && l.includes("`kill_switch`"));
  expect(at, "GLOSSARY has a StopReason table row for kill_switch").toBeGreaterThanOrEqual(0);
  lines.splice(at + 1, 0, "| `timeout` | probe row that is not a stop_reason |");
  writeFileSync(join(b, "docs/GLOSSARY.md"), lines.join("\n"));
  const rb = glossary(b);
  expect(rb.code).not.toBe(0);
  expect(rb.output).toContain("timeout not in contracts");
}, GATE_CASE_TIMEOUT_MS);
