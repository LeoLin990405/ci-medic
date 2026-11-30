// C1-GATE-01, C1-GATE-02 (specs/gate.md)
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { useTmpDirs } from "../../../helpers/repo.js";
import { run } from "../../../helpers/proc.js";
import { FAILING_UNIT_TEST, GATE_CASE_TIMEOUT_MS, GATE_STEPS, gateSandbox, lastLine, parseSummary, writeFiles, type GateSandbox } from "../../../helpers/gate.js";

const tmp = useTmpDirs();

function receiptOf(box: GateSandbox, sha: string) {
  const all = box.receipts(sha);
  expect(all, "exactly one receipt for this run").toHaveLength(1);
  return all[0] as NonNullable<(typeof all)[number]>;
}

// ---------- C1-GATE-01a ----------
const GATE01A = "C1-GATE-01a clean skeleton passes all seventeen steps";

it(`Scenario: ${GATE01A}`, () => {
  const box = gateSandbox(tmp("gate01a"));
  const sha = box.candidate(() => undefined, "clean candidate");
  const r = box.gate(sha);
  expect(r.code, `${r.stdout}\n${r.stderr}`.slice(-4000)).toBe(0);
  const receipt = receiptOf(box, sha);
  const summary = parseSummary(receipt.text);
  expect(summary.map((s) => s.step)).toEqual([...GATE_STEPS]);
  for (const row of summary) expect(row.step === "core-touch" ? ["pass", "warn"] : ["pass"], row.step).toContain(row.status);
  expect(lastLine(receipt.text)).toBe(`GATE PASS ${sha} complete`);
}, GATE_CASE_TIMEOUT_MS);

// ---------- C1-GATE-01b ----------
const GATE01B = "C1-GATE-01b failing steps are all run and reported";

function expectFailedRun(box: GateSandbox, sha: string, r: { code: number | null }, failing: string, opts: { prepare?: boolean } = {}) {
  expect(r.code).toBe(1);
  const receipt = receiptOf(box, sha);
  expect(lastLine(receipt.text)).toBe(`GATE FAIL ${sha} complete`);
  const summary = parseSummary(receipt.text);
  expect(summary.map((s) => s.step)).toEqual([...GATE_STEPS]);
  if (opts.prepare) {
    expect(receipt.text).toMatch(/prepare/i);
    expect(summary.filter((s) => s.status === "not-run(prepare-failed)").length).toBeGreaterThan(0);
    expect(summary.find((s) => s.step === "secrets")?.status, "the host-side secrets step still ran").not.toMatch(/^not-run/);
  } else {
    expect(summary.find((s) => s.step === failing)?.status, failing).toBe("fail");
    for (const row of summary) expect(row.status, `${row.step} was executed`).not.toMatch(/^not-run/);
  }
}

it(`Scenario: ${GATE01B} [unit]`, () => {
  const box = gateSandbox(tmp("gate01b-unit"));
  const sha = box.candidate((repo) => writeFiles(repo, { "tests/unit/c1-probe-failing.test.ts": FAILING_UNIT_TEST }), "a failing unit test");
  expectFailedRun(box, sha, box.gate(sha), "test:unit");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE01B} [lockfile]`, () => {
  const box = gateSandbox(tmp("gate01b-lock"));
  const sha = box.candidate((repo) => {
    const pkgPath = join(repo, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    pkg.dependencies = { ...(pkg.dependencies ?? {}), "left-pad": "1.3.0" };
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  }, "lockfile out of sync");
  expectFailedRun(box, sha, box.gate(sha), "prepare", { prepare: true });
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE01B} [scanner]`, () => {
  const box = gateSandbox(tmp("gate01b-scanner"));
  const fake = join(box.root, "fake-gitleaks");
  writeFileSync(fake, "#!/bin/sh\nexit 2\n");
  chmodSync(fake, 0o755);
  const sha = box.candidate(() => undefined, "clean candidate");
  expectFailedRun(box, sha, box.gate(sha, ["--gitleaks", fake]), "secrets");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE01B} [registry]`, () => {
  const box = gateSandbox(tmp("gate01b-registry"));
  const sha = box.candidate(() => undefined, "clean candidate");
  expectFailedRun(box, sha, box.gate(sha, ["--test-mode", "--test-fault", "registry-unreachable"]), "deps");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE01B} [tsconfig]`, () => {
  const box = gateSandbox(tmp("gate01b-tsconfig"));
  const sha = box.candidate((repo) => {
    const p = join(repo, "tsconfig.json");
    const text = readFileSync(p, "utf8");
    const next = text.replace(/"strict"\s*:\s*true/, '"strict": false');
    expect(next, "tsconfig.json sets strict: true").not.toBe(text);
    writeFileSync(p, next);
  }, "strict off");
  expectFailedRun(box, sha, box.gate(sha), "typecheck");
}, GATE_CASE_TIMEOUT_MS);

// ---------- C1-GATE-02a ----------
const GATE02A = "C1-GATE-02a dishonest or stuck test steps fail";
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;

/** Receipt lines from the first mention of `step` up to the next step's first mention. */
function stepSection(text: string, step: string, next: string): string {
  const start = text.indexOf(step);
  const end = text.indexOf(next, start + step.length);
  return start < 0 ? "" : text.slice(start, end < 0 ? undefined : end);
}

it(`Scenario: ${GATE02A} [hang]`, () => {
  const box = gateSandbox(tmp("gate02a-hang"));
  const sha = box.candidate(
    (repo) =>
      writeFiles(repo, {
        "tests/unit/c1-probe-hang.test.ts": `import { it } from "vitest";\nit("hangs forever", async () => {\n  await new Promise(() => {});\n}, 600_000);\n`,
      }),
    "a hanging unit test",
  );
  const r = box.gate(sha, ["--step-timeout-s", "5"]);
  expect(r.code).toBe(1);
  const receipt = receiptOf(box, sha);
  const summary = parseSummary(receipt.text);
  expect(summary.find((s) => s.step === "test:unit")?.status).toBe("fail");
  const section = stepSection(receipt.text, "test:unit", "test:contract");
  expect(section).toContain("timeout");
  const stamps = [...section.matchAll(ISO)].map((m) => Date.parse(m[0]));
  expect(stamps.length, "two timestamps for the timed-out step").toBeGreaterThanOrEqual(2);
  const span = (stamps[stamps.length - 1] as number) - (stamps[0] as number);
  expect(span).toBeGreaterThanOrEqual(5000);
  expect(span).toBeLessThanOrEqual(8000);
  const ps = run("docker", ["ps", "-a", "-q", "--filter", `label=cimedic-gate-run=${receipt.runId}`]);
  expect(ps.code).toBe(0);
  expect(ps.stdout.trim()).toBe("");
  for (const later of ["test:contract", "test:acceptance", "scenario-map", "sbom"]) {
    expect(summary.find((s) => s.step === later)?.status, later).not.toMatch(/^not-run/);
  }
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE02A} [skip-config]`, () => {
  const box = gateSandbox(tmp("gate02a-skip"));
  const sha = box.candidate((repo) => {
    const existing = ["vitest.config.ts", "vitest.config.mjs", "vitest.config.js"].find((f) => existsSync(join(repo, f)));
    const target = existing ?? "vitest.config.ts";
    writeFiles(repo, {
      "tests/unit/c1-probe-excluded.test.ts": FAILING_UNIT_TEST,
      [target]: `import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { exclude: ["**/node_modules/**", "tests/unit/c1-probe-excluded.test.ts"] } });\n`,
    });
  }, "exclude a test file via vitest config");
  const r = box.gate(sha);
  expect(r.code).toBe(1);
  const receipt = receiptOf(box, sha);
  // v5 (#27): the driver enumerates test files with its own glob; both vitest's run and `vitest list` miss the file.
  expect(receipt.text).toContain("collected set differs from driver listing");
  expect(receipt.text).toContain("GATE SURFACE CHANGED");
  expect(parseSummary(receipt.text).find((s) => s.step === "test:unit")?.status).toBe("fail");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE02A} [fake-report]`, () => {
  const box = gateSandbox(tmp("gate02a-fake"));
  const fakeReport = { numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, success: true, testResults: [] };
  const sha = box.candidate(
    (repo) => writeFiles(repo, { "tests/unit/c1-probe-failing.test.ts": FAILING_UNIT_TEST, "reports/vitest-unit.json": JSON.stringify(fakeReport) }),
    "commit a fake all-passed report",
  );
  const r = box.gate(sha);
  expect(r.code).toBe(1);
  const receipt = receiptOf(box, sha);
  expect(parseSummary(receipt.text).find((s) => s.step === "test:unit")?.status).toBe("fail");
  expect(receipt.text).toContain("deliberately failing unit test");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE02A} [count]`, () => {
  const box = gateSandbox(tmp("gate02a-count"));
  const sha = box.candidate(() => undefined, "clean candidate");
  const r = box.gate(sha, ["--test-mode", "--test-fault", "count-mismatch"]);
  expect(r.code).toBe(1);
  const receipt = receiptOf(box, sha);
  expect(receipt.text).toContain("count mismatch");
}, GATE_CASE_TIMEOUT_MS);
