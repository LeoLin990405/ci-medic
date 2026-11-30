// C1-GATE-04 (specs/gate.md): scenario-map on scratch specs and a real vitest report.
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { expect, it } from "vitest";
import { REPO_ROOT, repoPath, useTmpDirs } from "../../../helpers/repo.js";
import { git, run } from "../../../helpers/proc.js";
import { commitAll, gateSandbox, requireDriver, writeFiles } from "../../../helpers/gate.js";
import { STATUS_CLAIM, recordProbe, statusProbe, type ExternalScenario } from "../../../helpers/external.js";
import { sha256hex } from "../../../helpers/jcs.js";
import { ENTRY } from "../../../helpers/sut.js";

const tmp = useTmpDirs();
const GATE04A = "C1-GATE-04a scenario map matching rules";

const scenario = (opts: { examples?: string[]; knownDefect?: boolean } = {}) =>
  [
    "### Requirement: C9-X-01 demo",
    "The system SHALL demo.",
    "",
    "#### Scenario: C9-X-01a demo",
    ...(opts.knownDefect ? ["Known defect: tracked as QUESTION Q-1"] : []),
    "- GIVEN a demo",
    "- WHEN it runs",
    "- THEN it works",
    ...(opts.examples ? ["", "Examples:", "", "| 行 | 情况 |", "|---|---|", ...opts.examples.map((r) => `| ${r} | case ${r} |`)] : []),
    "",
  ].join("\n");

const testFile = (cases: string[]) => `import { it } from "vitest";\nit("noop", () => {});\n${cases.join("\n")}\n`;
const passing = (title: string) => `it(${JSON.stringify(title)}, () => {});`;

/** Builds a scratch repo with one spec and one test file, runs vitest for a report, then `scenario-map`. */
function scenarioMap(label: string, spec: string, cases: string[]) {
  requireDriver();
  const dir = tmp(`gate04-${label}`);
  writeFiles(dir, { "docs/changes/c9-x/specs/demo.md": spec, "tests/acceptance/c9/demo.test.ts": testFile(cases) });
  if (existsSync(repoPath("node_modules"))) symlinkSync(repoPath("node_modules"), join(dir, "node_modules"), "dir");
  const report = join(dir, "report.json");
  run(process.execPath, [join(REPO_ROOT, "node_modules/vitest/vitest.mjs"), "run", "--root", dir, "--reporter=json", `--outputFile=${report}`], { cwd: dir, timeoutMs: 300_000 });
  expect(existsSync(report), "vitest wrote a report").toBe(true);
  const r = run(process.execPath, [repoPath(ENTRY.driver), "scenario-map", "--repo", dir, "--report", report], { cwd: dir, timeoutMs: 300_000 });
  return { dir, code: r.code, output: `${r.stdout}\n${r.stderr}` };
}

const expectFail = (r: { code: number | null; output: string }, text: string) => {
  expect(r.code, r.output).not.toBe(0);
  expect(r.output).toContain(text);
};
const expectPass = (r: { code: number | null; output: string }) => expect(r.code, r.output).toBe(0);

it(`Scenario: ${GATE04A} [unmapped]`, () => {
  expectFail(scenarioMap("unmapped", scenario(), []), "unmapped: C9-X-01a demo");
}, 600_000);

it(`Scenario: ${GATE04A} [extended]`, () => {
  expectFail(scenarioMap("extended", scenario(), [passing("Scenario: C9-X-01a demo extra")]), "unmapped");
}, 600_000);

it(`Scenario: ${GATE04A} [row]`, () => {
  expectPass(scenarioMap("row", scenario({ examples: ["r1", "r2"] }), [passing("Scenario: C9-X-01a demo [r1]"), passing("Scenario: C9-X-01a demo [r2]")]));
}, 600_000);

it(`Scenario: ${GATE04A} [rows-mismatch]`, () => {
  const spec = scenario({ examples: ["r1", "r2"] });
  expectFail(scenarioMap("rows-missing", spec, [passing("Scenario: C9-X-01a demo [r1]")]), "example rows mismatch: C9-X-01a demo");
  expectFail(
    scenarioMap("rows-extra", spec, ["r1", "r2", "r3"].map((r) => passing(`Scenario: C9-X-01a demo [${r}]`))),
    "example rows mismatch: C9-X-01a demo",
  );
}, 600_000);

it(`Scenario: ${GATE04A} [skipped]`, () => {
  expectFail(scenarioMap("skipped", scenario(), [`it.skip("Scenario: C9-X-01a demo", () => {});`]), "not executed");
}, 600_000);

it(`Scenario: ${GATE04A} [row-skipped]`, () => {
  // v5 (#29): every Examples row needs a passed test; a skipped row is "not executed".
  const r = scenarioMap("row-skipped", scenario({ examples: ["r1", "r2"] }), [
    passing("Scenario: C9-X-01a demo [r1]"),
    `it.skip("Scenario: C9-X-01a demo [r2]", () => {});`,
  ]);
  expectFail(r, "not executed: C9-X-01a demo [r2]");
}, 600_000);

it(`Scenario: ${GATE04A} [indented]`, () => {
  const spec = ["### Requirement: C9-X-02 notes", "The system SHALL note.", "", "  #### Scenario: fake", "", "see #### Scenario: fake2 inline", ""].join("\n");
  expectPass(scenarioMap("indented", spec, []));
}, 600_000);

// ---------- v6.1 (#26, R49) external acceptance: records issued by the trusted runner ----------
const EXT = "C9-EXT-01a external probe";
const extSpec = ["### Requirement: C9-EXT-01 external probe", "The system SHALL be checked outside the gate.", "", `#### Scenario: ${EXT}`, "MODE: external", "- GIVEN an external dependency", "- WHEN the runner runs it", "- THEN it passes", ""].join("\n");

/** A spec that declares each given scenario as `MODE: external`. */
const extSpecOf = (...names: string[]) =>
  names
    .flatMap((name) => [`### Requirement: ${name}`, "The system SHALL be checked outside the gate.", "", `#### Scenario: ${name}`, "MODE: external", "- GIVEN an external dependency", "- WHEN the runner runs it", "- THEN it passes", ""])
    .join("\n");

/**
 * A runner whose `main` declares the scenarios in `gate/external.json`, and a scratch git repo (spec + a dummy test)
 * whose commit S is what the external sub-command and scenario-map are asked about. By default the single
 * scenario `EXT` runs against `extSpec`; `scenarios` receives the path of that repo (`<root>/ext`), which a probe
 * script may need.
 */
function externalSetup(
  label: string,
  opts: { scenarios?: (repo: string) => ExternalScenario[]; spec?: string } = {},
) {
  requireDriver();
  const box = gateSandbox(tmp(`gate04-${label}`));
  const repo = join(box.root, "ext");
  const scenarios = opts.scenarios?.(repo) ?? [{ scenario: EXT, argv: [process.execPath, "-e", "process.exit(0)"], needs: [], timeout_s: 60 }];
  git(box.repo, "checkout", "--quiet", "main");
  // `node` by absolute path: the external environment holds only the keys `needs` declares, PATH not among them.
  writeFiles(box.repo, {
    "gate/external.json": `${JSON.stringify({ scenarios }, null, 2)}\n`,
  });
  commitAll(box.repo, "main: declare the external scenario");
  git(box.runner, "pull", "--quiet", "--ff-only", box.repo, "main");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "--quiet", "-b", "main");
  writeFiles(repo, { "docs/changes/c9-ext/specs/ext.md": opts.spec ?? extSpec, "tests/acceptance/c9/noop.test.ts": testFile([]) });
  const sha = commitAll(repo, "S: external scenario");
  if (existsSync(repoPath("node_modules"))) symlinkSync(repoPath("node_modules"), join(repo, "node_modules"), "dir");
  writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules\nreport.json\n", { flag: "a" });
  const driver = (args: string[]) => {
    const r = run(process.execPath, [join(box.runner, "gate/driver/index.mjs"), ...args], { cwd: repo, timeoutMs: 600_000 });
    return { code: r.code, output: `${r.stdout}\n${r.stderr}` };
  };
  const external = (s: string) => driver(["external", "--repo", repo, "--sha", s, "--scenario", EXT]);
  const map = (s: string) => {
    const report = join(repo, "report.json");
    run(process.execPath, [join(REPO_ROOT, "node_modules/vitest/vitest.mjs"), "run", "--root", repo, "--reporter=json", `--outputFile=${report}`], { cwd: repo, timeoutMs: 300_000 });
    return driver(["scenario-map", "--repo", repo, "--report", report, "--sha", s]);
  };
  return { box, repo, sha, external, map, driver };
}

it(`Scenario: ${GATE04A} [external-ok]`, () => {
  const x = externalSetup("external-ok");
  const e = x.external(x.sha);
  expect(e.code, e.output).toBe(0);
  const r = x.map(x.sha);
  expectPass(r);
  expect(r.output).toContain(`external: ${EXT}`);
}, 900_000);

it(`Scenario: ${GATE04A} [external-missing]`, () => {
  const x = externalSetup("external-missing");
  expectFail(x.map(x.sha), `external acceptance missing: ${EXT}`);
}, 900_000);

it(`Scenario: ${GATE04A} [external-other-sha]`, () => {
  const x = externalSetup("external-other-sha");
  const e = x.external(x.sha);
  expect(e.code, e.output).toBe(0);
  writeFiles(x.repo, { "README.md": "another commit\n" });
  const other = commitAll(x.repo, "S2: another commit");
  expectFail(x.map(other), `external acceptance missing: ${EXT}`);
}, 900_000);

// v6.4 (H-18, S12). Stopwait item "签发者可被引向投递目录之外的文件" (docs/review/stopwait/c1-foundation.md):
// this row is written to the frozen text. The frozen Examples table has no row for a symlink or a special file
// in the delivery directory, so nothing here offers one.
const STATUS = "C9-EXT-01b exit status probe";

it(`Scenario: ${GATE04A} [external-status]`, () => {
  const x = externalSetup("external-status", {
    scenarios: (repo) => [{ scenario: STATUS, argv: [process.execPath, "-e", statusProbe(repo)], needs: [], timeout_s: 60 }],
    spec: extSpecOf(STATUS),
  });
  const e = x.driver(["external", "--repo", x.repo, "--sha", x.sha, "--scenario", STATUS]);
  // The command exited 1, so the runner signed FAIL; a FAIL record fails the sub-command (QUESTION Δ4-Q3).
  expect(e.code, e.output.slice(-2000)).not.toBe(0);
  const recordPath = join(x.repo, "reports", "external", x.sha, `${STATUS}.txt`);
  expect(existsSync(recordPath), `the runner issued reports/external/<S>/<scenario>.txt\n${e.output.slice(-2000)}`).toBe(true);
  const record = readFileSync(recordPath, "utf8");
  // The signing clause: the record lists where the exit status came from and the sha256 of every artifact. The
  // digest is also what proves the claim reached the delivery directory: without it this row would pass for
  // want of a claim rather than because the runner ignored one.
  const detail = `--- record ---\n${record}\n--- driver output (tail) ---\n${e.output.slice(-2000)}`;
  expect(record, `the record names \`wait\` as the source of the exit status\n${detail}`).toMatch(/\bwait/);
  expect(record, `the record lists the sha256 of the claim file the process delivered\n${detail}`).toContain(sha256hex(STATUS_CLAIM));
  expectFail(x.map(x.sha), `external acceptance missing: ${STATUS}`);
}, 900_000);

// v6.4 (H-18, S11). Stopwait item S11: C1-GATE-04 gives a self-check no exemption for `MODE: external`
// scenarios, so C8's D9 cannot pass before the recording exists (D10). This row is written to the frozen text.
const RECORD = "C9-EXT-01c record probe";

/** Every regular file under `dir`; symlinks are not followed. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const p = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(p) : entry.isFile() ? [p] : [];
  });
}

it(`Scenario: ${GATE04A} [external-record]`, () => {
  // The recording PM provides: fixed bytes, hashed by the case before either run. The probe compares bytes, so
  // the sha256 is nowhere the runner could copy it from; only hashing the recording puts it into the record.
  const recording = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 79 + 13) % 251));
  const recordingSha256 = sha256hex(recording);
  // The runner checkout is cloned by this process, so its owner is this process.
  const x = externalSetup("external-record", {
    scenarios: (repo) => [{
      scenario: RECORD,
      argv: [process.execPath, "-e", recordProbe(repo, recording, process.getuid?.() ?? -1)],
      needs: ["record"],
      timeout_s: 60,
    }],
    spec: extSpecOf(RECORD),
  });
  const externalRun = (extra: string[]) => x.driver(["external", "--repo", x.repo, "--sha", x.sha, "--scenario", RECORD, ...extra]);

  // Without `--record` the runner refuses to run.
  const refused = externalRun([]);
  expect(refused.code, refused.output.slice(-2000)).not.toBe(0);
  expect(refused.output).toContain("record required");
  // Nothing ran, so nothing satisfies the map: only a PASS record of the same S can (C1-GATE-04).
  expectFail(x.map(x.sha), `external acceptance missing: ${RECORD}`);

  // With `--record`: the process reads the copy and cannot rewrite it. Exit 0 means the runner signed PASS
  // (as [external-ok]), and the probe exits 0 only when the rewrite was refused and the bytes are intact.
  const recordingPath = join(x.box.root, "recording.bin");
  writeFileSync(recordingPath, recording);
  const e = externalRun(["--record", recordingPath]);
  expect(e.code, e.output.slice(-2000)).toBe(0);
  const recordPath = join(x.repo, "reports", "external", x.sha, `${RECORD}.txt`);
  expect(existsSync(recordPath), `the runner issued reports/external/<S>/<scenario>.txt\n${e.output.slice(-2000)}`).toBe(true);
  // "签发的记录里写入录像的 sha256": the value computed before the run.
  expect(readFileSync(recordPath, "utf8")).toContain(recordingSha256);
  // The recording is copied, never moved or changed.
  expect(readFileSync(recordingPath).equals(recording)).toBe(true);
  // Should the run's input directory outlive the run, the copy is the recording, byte for byte.
  const externalRoot = `${x.repo}.gate-external`;
  const copies = existsSync(externalRoot) ? filesUnder(externalRoot).filter((p) => basename(dirname(p)) === "in") : [];
  for (const copy of copies) expect(readFileSync(copy).equals(recording), `${copy}: the read-only copy handed to the process`).toBe(true);
  // "scenario-map 接受的就是绑定了这个哈希的记录"
  const mapped = x.map(x.sha);
  expectPass(mapped);
  expect(mapped.output).toContain(`external: ${RECORD}`);
}, 1_800_000); // two external runs and two maps; [external-ok] allows 15 min for one of each

it(`Scenario: ${GATE04A} [external-forged]`, () => {
  const x = externalSetup("external-forged");
  writeFiles(x.repo, { [`reports/external/${x.sha}/${EXT}.txt`]: `external sha=${x.sha} scenario=${EXT} run=${"0".repeat(26)}\nEXTERNAL PASS ${x.sha} complete\n` });
  expectFail(x.map(x.sha), "external record not issued by runner");
}, 900_000);

it(`Scenario: ${GATE04A} [known-defect]`, () => {
  const r = scenarioMap("known-defect", scenario({ knownDefect: true }), [`it.todo("Scenario: C9-X-01a demo");`]);
  expectPass(r);
  const archive = run(process.execPath, [repoPath(ENTRY.driver), "verify-archive", "--repo", r.dir], { cwd: r.dir, timeoutMs: 300_000 });
  expect(archive.code).not.toBe(0);
  expect(archive.stdout + archive.stderr).toContain("known defect blocks archive");
}, 600_000);
