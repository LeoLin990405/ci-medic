// C1-GATE-03 (specs/gate.md)
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { useTmpDirs } from "../../../helpers/repo.js";
import { git, run } from "../../../helpers/proc.js";
import { sha256hex } from "../../../helpers/jcs.js";
import { FAILING_UNIT_TEST, GATE_CASE_TIMEOUT_MS, GATE_RUN_TIMEOUT_MS, commitAll, gateSandbox, lastLine, ulidAt, writeFiles, type GateSandbox } from "../../../helpers/gate.js";

const tmp = useTmpDirs();

// ---------- C1-GATE-03a ----------
const GATE03A = "C1-GATE-03a receipt header and runner copy";

it(`Scenario: ${GATE03A}`, () => {
  const box = gateSandbox(tmp("gate03a"));
  const sha = box.candidate(() => undefined, "clean candidate");
  const dir = join(box.repo, "reports", "gate", sha);
  expect(existsSync(dir)).toBe(false);
  box.gate(sha);
  const files = readdirSync(dir).sort();
  const txt = files.filter((f) => f.endsWith(".txt"));
  expect(txt).toHaveLength(1);
  const runId = (txt[0] as string).slice(0, -4);
  expect(files).toEqual([`${runId}.sbom.json`, `${runId}.txt`].sort());
  const receipt = readFileSync(join(dir, `${runId}.txt`), "utf8");
  const header = receipt.split("\n")[0] as string;
  for (const field of ["sha", "base", "run", "driver-tree", "started"]) expect(header, field).toMatch(new RegExp(`(^|\\s)${field}=\\S+`));
  expect(header).toContain(`sha=${sha}`);
  expect(header).toContain(`run=${runId}`);
  expect(header).toContain(`base=${git(box.repo, "merge-base", sha, "main")}`);
  const copy = join(box.runner, "runs", `${runId}.txt`);
  expect(existsSync(copy)).toBe(true);
  expect(readFileSync(copy).equals(readFileSync(join(dir, `${runId}.txt`)))).toBe(true);
  // v5 (#28): the runner also keeps the SBOM copy and a `.done` record holding both sha256 values.
  const sbomCopy = join(box.runner, "runs", `${runId}.sbom.json`);
  expect(readFileSync(sbomCopy).equals(readFileSync(join(dir, `${runId}.sbom.json`)))).toBe(true);
  const done = readFileSync(join(box.runner, "runs", `${runId}.done`), "utf8");
  expect(done).toContain(sha256hex(readFileSync(copy)));
  expect(done).toContain(sha256hex(readFileSync(sbomCopy)));
}, GATE_CASE_TIMEOUT_MS);

// ---------- C1-GATE-03b ----------
const GATE03B = "C1-GATE-03b invalid or untrusted receipts are rejected";

/** Commits the given report files (plus `extra` files) on top of S as evidence commit E. */
function evidenceCommit(box: GateSandbox, sha: string, extra: Record<string, string> = {}): string {
  git(box.repo, "checkout", "--quiet", sha);
  git(box.repo, "checkout", "--quiet", "-B", `evidence-${sha.slice(0, 8)}-${Date.now()}`);
  writeFiles(box.repo, extra);
  return commitAll(box.repo, "evidence");
}

function verify(box: GateSandbox, sha: string) {
  const r = box.driver(["verify-receipt", "--repo", ".", "--sha", sha], { quick: true });
  return { code: r.code, output: `${r.stdout}\n${r.stderr}` };
}

it(`Scenario: ${GATE03B} [ok]`, () => {
  const box = gateSandbox(tmp("gate03b-ok"));
  const sha = box.candidate(() => undefined, "clean candidate");
  box.gate(sha);
  expect(lastLine(box.receipts(sha)[0]?.text ?? "")).toBe(`GATE PASS ${sha} complete`);
  evidenceCommit(box, sha);
  const v = verify(box, sha);
  expect(v.code, v.output).toBe(0);
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE03B} [dirty]`, () => {
  const box = gateSandbox(tmp("gate03b-dirty"));
  const sha = box.candidate(() => undefined, "clean candidate");
  writeFileSync(join(box.repo, "README.md"), "dirty\n", { flag: "a" });
  const r = box.gate(sha);
  expect(r.code).not.toBe(0);
  expect(r.stdout + r.stderr).toContain("dirty working tree");
  expect(box.receipts(sha)).toEqual([]);
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE03B} [concurrent]`, async () => {
  const box = gateSandbox(tmp("gate03b-concurrent"));
  const sha = box.candidate(() => undefined, "clean candidate");
  await Promise.all([box.gateAsync(sha), box.gateAsync(sha)]);
  const receipts = box.receipts(sha);
  expect(receipts).toHaveLength(2);
  expect(receipts[0]?.runId).not.toBe(receipts[1]?.runId);
  for (const r of receipts) expect(existsSync(r.sbomPath)).toBe(true);
  // v5 (#28): each receipt is verified on its own evidence commit.
  const held = join(box.root, "held");
  mkdirSync(held, { recursive: true });
  for (const r of receipts) {
    renameSync(r.path, join(held, `${r.runId}.txt`));
    renameSync(r.sbomPath, join(held, `${r.runId}.sbom.json`));
  }
  const dir = join(box.repo, "reports", "gate", sha);
  for (const r of receipts) {
    git(box.repo, "checkout", "--quiet", "--force", sha);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    copyFileSync(join(held, `${r.runId}.txt`), join(dir, `${r.runId}.txt`));
    copyFileSync(join(held, `${r.runId}.sbom.json`), join(dir, `${r.runId}.sbom.json`));
    evidenceCommit(box, sha);
    const v = verify(box, sha);
    expect(v.code, `${r.runId}: ${v.output}`).toBe(0);
  }
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE03B} [half-published]`, () => {
  const box = gateSandbox(tmp("gate03b-half"));
  const sha = box.candidate(() => undefined, "clean candidate");
  // v5 (#28): the driver is killed after the runner copies and `.done`, before the repository's .sbom.json.
  const r = box.gate(sha, ["--test-mode", "--test-fault", "sigkill-before-repo-sbom"]);
  expect(r.code === 0, "the driver did not finish normally").toBe(false);
  const done = existsSync(join(box.runner, "runs")) ? readdirSync(join(box.runner, "runs")).filter((f) => f.endsWith(".done")) : [];
  expect(done, "the runner side was completed first").toHaveLength(1);
  for (const receipt of box.receipts(sha)) expect(existsSync(receipt.sbomPath)).toBe(false);
  evidenceCommit(box, sha);
  const v = verify(box, sha);
  expect(v.code).not.toBe(0);
  expect(v.output).toContain("no complete PASS receipt");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE03B} [self-check]`, () => {
  const box = gateSandbox(tmp("gate03b-self"));
  const sha = box.candidate(() => undefined, "clean candidate");
  // v5 (#28, #30, D0 Q-08): the developer runs the candidate's own driver directly as a self-check.
  const r = run(process.execPath, [join(box.repo, "gate/driver/index.mjs"), "--repo", box.repo, "--sha", sha, "--self-check"], {
    cwd: box.repo,
    timeoutMs: GATE_RUN_TIMEOUT_MS,
  });
  const receipt = box.receipts(sha)[0];
  expect(receipt, `a self-check receipt was written: ${r.stderr.slice(-1000)}`).toBeTruthy();
  expect(receipt?.lines[1]).toBe("bootstrap: unaudited");
  expect(receipt?.text).toContain(git(box.repo, "rev-parse", `${sha}:gate/driver`));
  expect(lastLine(receipt?.text ?? "")).toBe(`GATE PASS ${sha} self-check`);
  evidenceCommit(box, sha);
  const v = verify(box, sha);
  expect(v.code).not.toBe(0);
  expect(v.output).toContain("no complete PASS receipt");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE03B} [interrupted]`, async () => {
  const box = gateSandbox(tmp("gate03b-interrupted"));
  const sha = box.candidate(() => undefined, "clean candidate");
  // Step 7 is `closed-surface`; SIGKILL the driver as soon as it reports starting it.
  const r = await box.gateAsync(sha, [], { until: (out, err) => /closed-surface/.test(out + err), killSignal: "SIGKILL" });
  expect(r.signal).toBe("SIGKILL");
  for (const receipt of box.receipts(sha)) expect(lastLine(receipt.text)).not.toMatch(/ complete$/);
  evidenceCommit(box, sha);
  const v = verify(box, sha);
  expect(v.code).not.toBe(0);
  expect(v.output).toContain("no complete PASS receipt");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE03B} [forged]`, () => {
  const box = gateSandbox(tmp("gate03b-forged"));
  const sha = box.candidate(() => undefined, "clean candidate");
  box.gate(sha);
  const real = box.receipts(sha)[0];
  expect(real, "a real receipt to imitate").toBeTruthy();
  // Hand-written copy: a new run id, otherwise byte-for-byte the same format; the runner never issued it.
  const forgedId = ulidAt(Date.now());
  const dir = join(box.repo, "reports", "gate", sha);
  writeFileSync(join(dir, `${forgedId}.txt`), (real?.text ?? "").split(real?.runId ?? "").join(forgedId));
  copyFileSync(real?.sbomPath ?? "", join(dir, `${forgedId}.sbom.json`));
  renameSync(real?.path ?? "", join(box.root, "moved-real.txt"));
  renameSync(real?.sbomPath ?? "", join(box.root, "moved-real.sbom.json"));
  evidenceCommit(box, sha);
  const v = verify(box, sha);
  expect(v.code).not.toBe(0);
  expect(v.output).toContain("receipt not issued by runner");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE03B} [non-evidence]`, () => {
  const box = gateSandbox(tmp("gate03b-non-evidence"));
  const sha = box.candidate(() => undefined, "clean candidate");
  box.gate(sha);
  evidenceCommit(box, sha, { "src/c1-probe-extra.ts": "export const extra = 1;\n" });
  const v = verify(box, sha);
  expect(v.code).not.toBe(0);
  expect(v.output).toContain("evidence commit touches non-report paths");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${GATE03B} [fail]`, () => {
  const box = gateSandbox(tmp("gate03b-fail"));
  const sha = box.candidate((repo) => writeFiles(repo, { "tests/unit/c1-probe-failing.test.ts": FAILING_UNIT_TEST }), "a failing unit test");
  box.gate(sha);
  expect(lastLine(box.receipts(sha)[0]?.text ?? "")).toBe(`GATE FAIL ${sha} complete`);
  evidenceCommit(box, sha);
  const v = verify(box, sha);
  expect(v.code).not.toBe(0);
  expect(v.output).toContain("no complete PASS receipt");
}, GATE_CASE_TIMEOUT_MS);
