// C1-GATE-06 (specs/gate.md)
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { REPO_ROOT, useTmpDirs } from "../../../helpers/repo.js";
import { git, run } from "../../../helpers/proc.js";
import {
  GATE_CASE_TIMEOUT_MS, GATE_RUN_TIMEOUT_MS, commitAll, gateSandbox, lastLine, readReceipts, requireDriver, writeFiles, type GateSandbox,
} from "../../../helpers/gate.js";

const tmp = useTmpDirs();
const GATE06A = "C1-GATE-06a red-green rules";
const FEATURE = "src/shared-kernel/c1-probe-feature.ts";
const TEST = "tests/acceptance/c1-probe/feature.test.ts";

const STUB = `export function probeFeature(): number {\n  throw new Error("NotImplemented: probeFeature");\n}\n`;
const IMPL = `export function probeFeature(): number {\n  return 42;\n}\n`;
const header = `import { expect, it } from "vitest";\nimport { importOrFail } from "../../helpers/importOrFail.js";\n`;
const caseA = `it("Scenario: C9-RG-01a existing case", () => {\n  expect(1).toBe(1);\n});\n`;
const caseB = `it("Scenario: C9-RG-01b probe feature", async () => {\n  const probeFeature = await importOrFail("${FEATURE}", "probeFeature");\n  expect(probeFeature()).toBe(42);\n});\n`;
const caseC = `it("Scenario: C9-RG-01c probe feature is stable", async () => {\n  const probeFeature = await importOrFail("${FEATURE}", "probeFeature");\n  expect(probeFeature()).toBe(probeFeature());\n});\n`;

/** Adds a commit on `main` (the baseline every candidate branches from). */
function onMain(box: GateSandbox, files: Record<string, string>, message: string): string {
  git(box.repo, "checkout", "--quiet", "main");
  writeFiles(box.repo, files);
  const sha = commitAll(box.repo, message);
  git(box.runner, "pull", "--quiet", "--ff-only", box.repo, "main");
  return sha;
}

function redGreen(box: GateSandbox, sha: string) {
  const r = box.driver(["red-green", "--repo", box.repo, "--sha", sha]);
  return { code: r.code, output: `${r.stdout}\n${r.stderr}` };
}

it(`Scenario: ${GATE06A} [ok]`, () => {
  const box = gateSandbox(tmp("gate06-ok"));
  onMain(box, { [FEATURE]: STUB }, "baseline: stub only");
  const sha = box.candidate((repo) => writeFiles(repo, { [FEATURE]: IMPL, [TEST]: header + caseB }), "feature and its acceptance case");
  const r = redGreen(box, sha);
  expect(r.code, r.output).toBe(0);
  expect(r.output).toContain("new 1: not_implemented");
  expect(r.output).toContain("head: all passed");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE06A} [green-base]`, () => {
  const box = gateSandbox(tmp("gate06-green"));
  onMain(box, { [FEATURE]: IMPL }, "baseline already has the feature");
  const sha = box.candidate((repo) => writeFiles(repo, { [TEST]: header + caseB }), "a new case that is already green");
  const r = redGreen(box, sha);
  expect(r.code).not.toBe(0);
  expect(r.output).toContain("green on baseline:");
  expect(r.output).toContain("C9-RG-01b probe feature");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE06A} [collection]`, () => {
  const box = gateSandbox(tmp("gate06-collection"));
  onMain(box, { [FEATURE]: STUB }, "baseline: stub only");
  const staticImport = `import { expect, it } from "vitest";\nimport { probeMissing } from "../../../src/shared-kernel/c1-probe-missing.js";\nit("Scenario: C9-RG-01c static import", () => {\n  expect(probeMissing()).toBe(1);\n});\n`;
  const sha = box.candidate(
    (repo) => writeFiles(repo, { "src/shared-kernel/c1-probe-missing.ts": "export const probeMissing = (): number => 1;\n", [TEST]: staticImport }),
    "a new case importing a module the baseline lacks",
  );
  const r = redGreen(box, sha);
  expect(r.code).not.toBe(0);
  expect(r.output).toContain("unclean red (collection error)");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE06A} [mixed]`, () => {
  const box = gateSandbox(tmp("gate06-mixed"));
  onMain(box, { [FEATURE]: STUB, [TEST]: header + caseA }, "baseline: stub and an existing passing case");
  const sha = box.candidate((repo) => writeFiles(repo, { [FEATURE]: IMPL, [TEST]: header + caseA + caseB }), "add case B to the same file");
  const r = redGreen(box, sha);
  expect(r.code, r.output).toBe(0);
  expect(r.output).toContain("new 1: not_implemented");
  expect(r.output).toContain("head: all passed");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE06A} [bootstrap]`, () => {
  // v5 (#31): base I has only README and LICENSE; B0 adds the acceptance tests and vitest without src/;
  // S adds the implementation with the same case names. N is computed against I; the red run is on B0.
  requireDriver();
  const repo = join(tmp("gate06-bootstrap"), "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "--quiet", "-b", "main");
  writeFiles(repo, { "README.md": "# placeholder\n", LICENSE: "MIT License\n" });
  commitAll(repo, "I: initial commit");
  const firstPkg = git(REPO_ROOT, "log", "--diff-filter=A", "--format=%H", "--reverse", "--", "package.json").split("\n")[0] as string;
  git(repo, "checkout", "--quiet", "-b", "c1");
  writeFiles(repo, {
    "package.json": `${JSON.stringify({ dependencies: { vitest: "5.1.2" } }, null, 2)}\n`,
    "package-lock.json": git(REPO_ROOT, "show", `${firstPkg}:package-lock.json`),
    "tests/helpers/importOrFail.ts": readFileSync(join(REPO_ROOT, "tests/helpers/importOrFail.ts"), "utf8"),
    "tests/helpers/repo.ts": readFileSync(join(REPO_ROOT, "tests/helpers/repo.ts"), "utf8"),
    [TEST]: header + caseB + caseC,
  });
  const b0 = commitAll(repo, "B0: tests only");
  writeFiles(repo, { [FEATURE]: IMPL });
  const sha = commitAll(repo, "S: implementation");
  const r = run(process.execPath, [join(REPO_ROOT, "gate/driver/index.mjs"), "red-green", "--repo", repo, "--sha", sha], { cwd: repo, timeoutMs: GATE_RUN_TIMEOUT_MS });
  const output = `${r.stdout}\n${r.stderr}`;
  expect(r.code, output).toBe(0);
  expect(output).toContain(`red-base ${b0}`);
  expect(output).toMatch(/new 2: (not_implemented|missing_export|missing_module|assertion)/);
  expect(output).toContain("head: all passed");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE06A} [bootstrap-merged]`, () => {
  // v6 (#16): I (README + LICENSE) on main; B0 = tests only; S = the delivered tree. S is merged into main with
  // --no-ff, so B0 sits on M's second parent. The formal bootstrap run on M with the recorded surface hash passes.
  requireDriver();
  const root = tmp("gate06-bootstrap-merged");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "--quiet", "-b", "main");
  writeFiles(repo, { "README.md": "# placeholder\n", LICENSE: "MIT License\n" });
  const initial = commitAll(repo, "I: initial commit");
  writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules\n", { flag: "a" });

  git(repo, "checkout", "--quiet", "-b", "c1");
  const firstPkg = git(REPO_ROOT, "log", "--diff-filter=A", "--format=%H", "--reverse", "--", "package.json").split("\n")[0] as string;
  const delivered = join(root, "delivered.tar");
  git(REPO_ROOT, "archive", "--format=tar", "-o", delivered, "HEAD");
  const testsOnly = join(root, "tests-only");
  mkdirSync(testsOnly, { recursive: true });
  expect(run("tar", ["-xf", delivered, "-C", testsOnly, "tests"]).code).toBe(0);
  cpSync(join(testsOnly, "tests"), join(repo, "tests"), { recursive: true });
  writeFiles(repo, {
    "package.json": `${JSON.stringify({ dependencies: { vitest: "5.1.2" } }, null, 2)}\n`,
    "package-lock.json": `${git(REPO_ROOT, "show", `${firstPkg}:package-lock.json`)}\n`,
  });
  const b0 = commitAll(repo, "B0: tests only");
  expect(run("tar", ["-xf", delivered, "-C", repo]).code).toBe(0);
  commitAll(repo, "S: implementation");
  git(repo, "checkout", "--quiet", "main");
  git(repo, "merge", "--quiet", "--no-ff", "-m", "merge C1", "c1");
  const merge = git(repo, "rev-parse", "HEAD");
  expect(git(repo, "rev-parse", `${merge}^1`)).toBe(initial);

  // The PM loads the driver from `git archive M gate/driver gate/tools` (C1-GATE-05).
  const paths = ["gate/driver", ...(existsSync(join(repo, "gate/tools")) ? ["gate/tools"] : [])];
  const extracted = join(root, "runner");
  mkdirSync(extracted, { recursive: true });
  git(repo, "archive", "--format=tar", "-o", `${extracted}.tar`, merge, ...paths);
  expect(run("tar", ["-xf", `${extracted}.tar`, "-C", extracted]).code).toBe(0);
  const driver = join(extracted, "gate/driver/index.mjs");
  const audited = git(repo, "rev-parse", `${merge}:gate/driver`);

  // A self-check reports the surface-diff hash that the auditors record (C1-GATE-05, v6).
  run(process.execPath, [driver, "--repo", repo, "--sha", merge, "--self-check"], { cwd: repo, timeoutMs: GATE_RUN_TIMEOUT_MS });
  const selfCheck = readReceipts(repo, merge)[0];
  const surface = /surface[-_ ]sha256[=: ]+([0-9a-f]{64})/.exec(selfCheck?.text ?? "")?.[1];
  expect(surface, "the self-check receipt records the surface diff hash").toBeTruthy();
  rmSync(join(repo, "reports"), { recursive: true, force: true });

  const r = run(process.execPath, [driver, "--repo", repo, "--sha", merge, "--bootstrap-tree", audited, "--approve-surface", surface as string], {
    cwd: repo,
    timeoutMs: GATE_RUN_TIMEOUT_MS,
  });
  const receipt = readReceipts(repo, merge)[0];
  expect(receipt, `a receipt was written: ${r.stderr.slice(-1000)}`).toBeTruthy();
  expect(receipt?.header.base).toBe(initial);
  expect(receipt?.text).toContain(`red-base ${b0}`);
  expect(lastLine(receipt?.text ?? "")).toBe(`GATE PASS ${merge} complete`);
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE06A} [known-defect]`, () => {
  // v6 (#17): cases of a `Known defect` scenario are `todo`, stay out of N and the pass requirement, and block archiving.
  const box = gateSandbox(tmp("gate06-known-defect"));
  const name = "C9-KD-01a known defect probe";
  const spec = ["### Requirement: C9-KD-01 probe", "The system SHALL probe.", "", `#### Scenario: ${name}`, "Known defect: tracked as QUESTION Q-KD", "- GIVEN a probe", "- WHEN it runs", "- THEN it is still broken", ""].join("\n");
  const sha = box.candidate(
    (repo) =>
      writeFiles(repo, {
        "docs/changes/c9-kd/specs/kd.md": spec,
        "tests/acceptance/c9-kd/kd.test.ts": `import { it } from "vitest";\nit.todo(${JSON.stringify(`Scenario: ${name}`)});\n`,
      }),
    "a known-defect scenario",
  );
  const r = redGreen(box, sha);
  expect(r.code, r.output).toBe(0);
  expect(r.output).toContain(`known-defect: ${name}`);
  expect(r.output).not.toContain("green on baseline");
  const archive = box.driver(["verify-archive", "--repo", box.repo], { quick: true });
  expect(archive.code).not.toBe(0);
  expect(archive.stdout + archive.stderr).toContain("known defect blocks archive");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE06A} [merge]`, () => {
  const box = gateSandbox(tmp("gate06-merge"));
  onMain(box, { [FEATURE]: STUB }, "baseline: stub only");
  git(box.repo, "checkout", "--quiet", "-B", "topic", "main");
  writeFiles(box.repo, { [FEATURE]: IMPL, [TEST]: header + caseB });
  commitAll(box.repo, "topic: feature and case");
  git(box.repo, "checkout", "--quiet", "-B", "integration", "main");
  writeFiles(box.repo, { "docs/c1-probe-note.md": "integration branch note\n" });
  const first = commitAll(box.repo, "integration: unrelated note");
  git(box.repo, "merge", "--quiet", "--no-ff", "-m", "merge topic", "topic");
  const sha = git(box.repo, "rev-parse", "HEAD");
  expect(git(box.repo, "rev-parse", `${sha}^1`)).toBe(first);
  box.gate(sha);
  const receipt = box.receipts(sha)[0];
  expect(receipt, "a receipt was written").toBeTruthy();
  expect(receipt?.header.base).toBe(first);
}, GATE_CASE_TIMEOUT_MS);
