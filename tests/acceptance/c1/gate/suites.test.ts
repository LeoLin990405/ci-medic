// C1-GATE-08 (specs/gate.md)
import { readdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { repoPath, useTmpDirs } from "../../../helpers/repo.js";
import { git, run } from "../../../helpers/proc.js";
import { GATE_CASE_TIMEOUT_MS, GATE_RUN_TIMEOUT_MS, commitAll, gateSandbox, parseSummary, requireDriver, writeFiles, type Receipt } from "../../../helpers/gate.js";
import { synth } from "../../../helpers/synth.js";
import { ENTRY } from "../../../helpers/sut.js";

const tmp = useTmpDirs();
const GATE08A = "C1-GATE-08a suite, licence and secret checks";

const driver = (args: string[], cwd: string) => {
  const r = run(process.execPath, [repoPath(ENTRY.driver), ...args], { cwd, timeoutMs: GATE_RUN_TIMEOUT_MS });
  return { code: r.code, output: `${r.stdout}\n${r.stderr}` };
};

/** `sk-ant-api03-` + 90 letters/digits, assembled at run time. */
const historyKey = () => ["sk", "ant", "api03", synth.filler("gate08-history", 90, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789")].join("-");

it(`Scenario: ${GATE08A} [skipped-only]`, () => {
  const box = gateSandbox(tmp("gate08-skipped"));
  const sha = box.candidate(
    (repo) =>
      writeFiles(repo, {
        "gate/required-suites.json": `${JSON.stringify(["unit", "contract", "acceptance", "chaos"])}\n`,
        "tests/chaos/c1-probe-skipped.test.ts": `import { it } from "vitest";\nit.skip("skipped chaos case", () => {});\n`,
      }),
    "require chaos with only skipped tests",
  );
  box.gate(sha);
  const receipt = box.receipts(sha)[0] as Receipt;
  expect(receipt, "a receipt was written").toBeTruthy();
  expect(receipt.text).toContain("required suite chaos executed 0 tests");
  expect(parseSummary(receipt.text).find((s) => s.step === "test:chaos")?.status).toBe("fail");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE08A} [empty-optional]`, () => {
  const box = gateSandbox(tmp("gate08-optional"));
  const sha = box.candidate((repo) => {
    const required = JSON.parse(String(git(repo, "show", "HEAD:gate/required-suites.json")));
    expect(required).not.toContain("chaos");
    const dir = join(repo, "tests", "chaos");
    if (existsSync(dir)) for (const f of readdirSync(dir)) rmSync(join(dir, f), { recursive: true, force: true });
  }, "empty optional chaos suite");
  box.gate(sha);
  const receipt = box.receipts(sha)[0] as Receipt;
  expect(receipt, "a receipt was written").toBeTruthy();
  expect(receipt.text).toContain("suite chaos empty (not required)");
  expect(parseSummary(receipt.text).find((s) => s.step === "test:chaos")?.status).toBe("pass");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE08A} [gpl]`, () => {
  requireDriver();
  const dir = tmp("gate08-gpl");
  writeFiles(dir, {
    "package.json": JSON.stringify({ name: "c1-probe-licences", version: "1.0.0", dependencies: { "fake-gpl": "1.0.0" } }),
    "node_modules/fake-gpl/package.json": JSON.stringify({ name: "fake-gpl", version: "1.0.0", license: "GPL-3.0" }),
  });
  const r = driver(["licenses", dir], dir);
  expect(r.code).not.toBe(0);
  expect(r.output).toContain("fake-gpl GPL-3.0");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE08A} [history]`, () => {
  requireDriver();
  const dir = tmp("gate08-history");
  const key = historyKey();
  git(dir, "init", "--quiet", "-b", "main");
  writeFiles(dir, { "config.env": `ANTHROPIC_API_KEY="${key}"\n` });
  const leaked = commitAll(dir, "add a key");
  rmSync(join(dir, "config.env"));
  commitAll(dir, "remove the key");
  const r = driver(["secrets", dir], dir);
  expect(r.code).not.toBe(0);
  expect(r.output).toContain(leaked);
  expect(r.output, "a gitleaks rule id such as generic-api-key").toMatch(/\b[a-z0-9]+(?:-[a-z0-9]+)*-(?:key|token|secret)\b/i);
  expect(r.output).not.toContain(key);
  expect(r.output).not.toContain(key.slice(14, 40));
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE08A} [untracked]`, () => {
  requireDriver();
  const dir = tmp("gate08-untracked");
  const key = historyKey();
  git(dir, "init", "--quiet", "-b", "main");
  writeFiles(dir, { "README.md": "clean\n" });
  commitAll(dir, "clean history");
  writeFiles(dir, { "notes-untracked.env": `ANTHROPIC_API_KEY="${key}"\n` });
  const r = driver(["secrets", dir, "--include-untracked"], dir);
  expect(r.code).not.toBe(0);
  expect(r.output).toContain("notes-untracked.env");
  expect(r.output).not.toContain(key);
  expect(r.output).not.toContain(key.slice(14, 40));
}, GATE_CASE_TIMEOUT_MS);
