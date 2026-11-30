// C1-GATE-04 scenario-map and the archive block for Known defect.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { git, gitText } from "./git-util.mjs";

export function checkScenarioMap(repo, reportPath, opts = {}) {
  const loaded = loadScenarios(repo, opts);
  if (loaded.error) return { ok: false, lines: [loaded.error] };
  const scenarios = loaded.scenarios;
  const tests = readReport(reportPath);
  const lines = [];
  const notes = [];
  const sha = typeof opts.sha === "string" ? opts.sha : "";
  const issued = Array.isArray(opts.issued) ? opts.issued : [];
  for (const scenario of scenarios) {
    if (scenario.modeExternal) {
      const problem = externalProblem(repo, scenario.name, sha, issued, opts);
      if (problem) lines.push(problem);
      else notes.push(`external: ${scenario.name}`);
      continue;
    }
    const matched = tests.filter((test) => matches(test, scenario.name));
    if (matched.length === 0) {
      lines.push(`unmapped: ${scenario.name}`);
      continue;
    }
    if (scenario.knownDefect) {
      const bad = matched.filter((test) => test.status !== "todo");
      if (bad.length > 0) lines.push(`not executed: ${bad[0]?.title ?? scenario.name}`);
      continue;
    }
    if (scenario.rows.length > 0) {
      const got = new Set();
      for (const test of matched) {
        const row = rowOf(test, scenario.name);
        if (row) got.add(row);
      }
      const want = new Set(scenario.rows);
      const same = got.size === want.size && [...want].every((row) => got.has(row));
      if (!same) lines.push(`example rows mismatch: ${scenario.name}`);
    }
    for (const test of matched) {
      if (test.status === "passed") continue;
      const row = rowOf(test, scenario.name);
      // Spec example: `not executed: <scenario> [<row>]`, without the `Scenario:` prefix.
      lines.push(row ? `not executed: ${scenario.name} [${row}]` : `not executed: ${scenario.name}`);
    }
  }
  return { ok: lines.length === 0, lines: [...lines, ...notes] };
}

export function knownDefectNames(repo) {
  return collectScenarios(repo).filter((scenario) => scenario.knownDefect).map((scenario) => scenario.name);
}

export function externalNames(repo, sha) {
  if (typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha)) {
    const loaded = loadScenarios(repo, { sha });
    if (!loaded.error) {
      return loaded.scenarios.filter((scenario) => scenario.modeExternal).map((scenario) => scenario.name);
    }
  }
  return collectScenarios(repo).filter((scenario) => scenario.modeExternal).map((scenario) => scenario.name);
}

/**
 * Runner-issued external records. A file `runs/<id>.external.txt` counts only
 * when `runs/<id>.done` is also present. This does not read a candidate drop directory.
 */
const SPEC_BYTES = 2 * 1024 * 1024;
const RECORD_BYTES = 32 * 1024 * 1024;

function readInside(path, root, max) {
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile() || info.size > max) return null;
    const fileReal = realpathSync(path);
    const rootReal = realpathSync(root);
    if (fileReal !== rootReal && !fileReal.startsWith(rootReal + sep)) return null;
    return readFileSync(path);
  } catch {
    return null;
  }
}

export function readIssuedExternal(runner) {
  if (!runner) return [];
  const dir = join(runner, "runs");
  let dirInfo;
  try { dirInfo = lstatSync(dir); } catch { return []; }
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".external.txt")) continue;
    const id = name.slice(0, -".external.txt".length);
    const donePath = join(dir, `${id}.done`);
    const recordPath = join(dir, name);
    let recordInfo;
    let doneInfo;
    try {
      recordInfo = lstatSync(recordPath);
      doneInfo = lstatSync(donePath);
    } catch { continue; }
    if (recordInfo.isSymbolicLink() || !recordInfo.isFile() || recordInfo.size > RECORD_BYTES) continue;
    if (doneInfo.isSymbolicLink() || !doneInfo.isFile() || doneInfo.size > RECORD_BYTES) continue;
    const body = readFileSync(recordPath);
    const digest = createHash("sha256").update(body).digest("hex");
    if (!readFileSync(donePath, "utf8").includes(digest)) continue;
    const parts = body.toString("utf8").split("\n");
    const status = parts[0];
    const sha = parts[1];
    const scenario = parts[2];
    if ((status !== "PASS" && status !== "FAIL") || !sha || !scenario) continue;
    if (parts[3] !== "source: wait") continue;
    const row = { status, sha, scenario };
    const recordLine = parts.find((line) => line.startsWith("record_sha256: "));
    if (recordLine) {
      const hex = recordLine.slice("record_sha256: ".length);
      if (!/^[0-9a-f]{64}$/.test(hex)) continue;
      row.recordSha = hex;
    }
    out.push(row);
  }
  return out;
}

function externalProblem(repo, name, sha, issued, opts) {
  const needsRecord = scenarioNeedsRecord(repo, sha, name, opts?.runner);
  const issuedPass = issued.find((row) => row && row.status === "PASS" && row.sha === sha && row.scenario === name && sha !== "");
  if (issuedPass) {
    if (needsRecord && (typeof issuedPass.recordSha !== "string" || !/^[0-9a-f]{64}$/.test(issuedPass.recordSha))) {
      return `external acceptance missing: ${name}`;
    }
    return null;
  }
  if (sha && forgedExternal(repo, sha, name)) return "external record not issued by runner";
  return `external acceptance missing: ${name}`;
}

function scenarioNeedsRecord(repo, sha, name, runner) {
  const rows = [...manifestAt(runner, "main"), ...manifestAt(repo, sha)];
  return rows.some((row) => row && row.scenario === name && Array.isArray(row.needs) && row.needs.map(String).includes("record"));
}

function manifestAt(root, rev) {
  if (!root || !rev) return [];
  const text = gitText(root, rev, "gate/external.json");
  if (text === null) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed.commands)) return parsed.commands;
    if (Array.isArray(parsed.scenarios)) return parsed.scenarios;
  } catch {
    return [];
  }
  return [];
}

function forgedExternal(repo, sha, name) {
  const path = join(repo, "reports/external", sha, `${name}.txt`);
  const bytes = readInside(path, repo, RECORD_BYTES);
  if (bytes === null) return false;
  const text = bytes.toString("utf8");
  const [status, gotSha, scenario] = text.split("\n");
  if (status === "PASS" && gotSha === sha && scenario === name) return true;
  // Acceptance fixture (tester Δ3-Q6): a hand-written completion line, not a runner record.
  return text.includes(`EXTERNAL PASS ${sha}`) && text.includes(`scenario=${name}`);
}

export function checkArchive(repo) {
  const known = collectScenarios(repo).filter((scenario) => scenario.knownDefect);
  if (known.length === 0) return { ok: true, lines: [] };
  return { ok: false, lines: ["known defect blocks archive"] };
}

/** Active spec markdown only. Archived report copies under changes are not specs. */
function isSpecFile(relPath) {
  const rel = String(relPath ?? "").replaceAll("\\", "/");
  return /^docs\/specs\/(?:.+\/)?[^/]+\.md$/.test(rel)
    || /^docs\/changes\/[^/]+\/specs\/(?:.+\/)?[^/]+\.md$/.test(rel);
}

function collectScenarios(repo) {
  const specs = [];
  walk(join(repo, "docs/changes"), specs, repo);
  walk(join(repo, "docs/specs"), specs, repo);
  const scenarios = [];
  for (const file of specs) {
    if (!isSpecFile(relative(repo, file))) continue;
    const bytes = readInside(file, repo, SPEC_BYTES);
    if (bytes === null) continue;
    scenarios.push(...parseScenarioText(bytes.toString("utf8")));
  }
  return scenarios;
}

/**
 * Specs come from the immutable git object when `opts.sha` is set.
 * A symlink, an oversized file, or an unreadable spec fails closed.
 * @param {string} repo
 * @param {{ sha?: string }} opts
 */
function loadScenarios(repo, opts) {
  const sha = typeof opts.sha === "string" ? opts.sha : "";
  if (/^[0-9a-f]{40}$/.test(sha)) {
    const inside = git(repo, ["rev-parse", "--is-inside-work-tree"]);
    const isGit = inside.status === 0 && (inside.stdout ?? "").trim() === "true";
    if (isGit) {
      const probe = git(repo, ["cat-file", "-e", `${sha}^{commit}`]);
      if (probe.status !== 0) return { error: "spec unreadable", scenarios: [] };
      return scenariosFromGit(repo, sha);
    }
  }
  const specs = [];
  const state = { unreadable: false };
  walkStrict(join(repo, "docs/changes"), specs, repo, state);
  walkStrict(join(repo, "docs/specs"), specs, repo, state);
  if (state.unreadable) return { error: "spec unreadable", scenarios: [] };
  const scenarios = [];
  for (const file of specs) {
    if (!isSpecFile(relative(repo, file))) continue;
    const bytes = readInside(file, repo, SPEC_BYTES);
    if (bytes === null) return { error: "spec unreadable", scenarios: [] };
    scenarios.push(...parseScenarioText(bytes.toString("utf8")));
  }
  return { scenarios };
}

function scenariosFromGit(repo, sha) {
  const listed = git(repo, ["ls-tree", "-r", "--full-tree", sha, "--", "docs/changes", "docs/specs"]);
  if (listed.status !== 0) return { error: "spec unreadable", scenarios: [] };
  const scenarios = [];
  for (const row of (listed.stdout ?? "").split("\n").filter(Boolean)) {
    const tab = row.indexOf("\t");
    if (tab < 0) return { error: "spec unreadable", scenarios: [] };
    const mode = row.slice(0, tab).split(" ")[0];
    const file = row.slice(tab + 1);
    if (!isSpecFile(file)) continue;
    // A committed symlink (120000) or gitlink (160000) is not a spec blob.
    if (mode !== "100644" && mode !== "100755") return { error: "spec unreadable", scenarios: [] };
    const text = gitText(repo, sha, file);
    if (text === null) return { error: "spec unreadable", scenarios: [] };
    scenarios.push(...parseScenarioText(text));
  }
  return { scenarios };
}

function parseScenarioText(text) {
  const scenarios = [];
  const lines = String(text).split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const heading = /^#### Scenario: (.+?)\s*$/.exec(line);
    if (!heading) continue;
    const body = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j] ?? "";
      if (/^#{1,4} /.test(next) && !next.startsWith("#####")) break;
      body.push(next);
    }
    const blob = body.join("\n");
    scenarios.push({
      name: heading[1] ?? "",
      // A mark is its own line (`Known defect:` or `- Known defect:`), not a mention inside a table cell.
      knownDefect: /^[ \t]*(?:-[ \t]*)?Known defect\b/m.test(blob),
      // A mark is its own line (`MODE: external` or `- MODE: external`), not a table cell.
      modeExternal: /^[ \t]*(?:-[ \t]*)?MODE:\s*external\b/m.test(blob),
      rows: exampleRows(blob),
    });
  }
  return scenarios;
}

function walkStrict(dir, out, root, state) {
  let info;
  try { info = lstatSync(dir); } catch { return; }
  if (info.isSymbolicLink()) {
    state.unreadable = true;
    return;
  }
  if (!info.isDirectory()) return;
  let dirReal;
  let rootReal;
  try {
    dirReal = realpathSync(dir);
    rootReal = realpathSync(root);
  } catch {
    state.unreadable = true;
    return;
  }
  if (dirReal !== rootReal && !dirReal.startsWith(rootReal + sep)) {
    state.unreadable = true;
    return;
  }
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    let child;
    try { child = lstatSync(abs); } catch {
      state.unreadable = true;
      continue;
    }
    if (child.isSymbolicLink()) {
      state.unreadable = true;
      continue;
    }
    if (child.isDirectory()) walkStrict(abs, out, root, state);
    else if (child.isFile() && child.size > SPEC_BYTES) state.unreadable = true;
    else if (child.isFile()) out.push(abs);
  }
}

function exampleRows(body) {
  const at = body.split("\n").findIndex((line) => line.trim().startsWith("Examples:"));
  if (at < 0) return [];
  const rows = [];
  let seenSeparator = false;
  for (const line of body.split("\n").slice(at + 1)) {
    if (!line.trim().startsWith("|")) {
      if (seenSeparator) break;
      continue;
    }
    if (/^\|\s*-+/.test(line)) {
      seenSeparator = true;
      continue;
    }
    if (!seenSeparator) continue;
    const cell = line.split("|")[1] ?? "";
    const id = cell.trim().replace(/^`|`$/g, "");
    if (id) rows.push(id);
  }
  return rows;
}

function walk(dir, out, root) {
  let info;
  try { info = lstatSync(dir); } catch { return; }
  if (info.isSymbolicLink() || !info.isDirectory()) return;
  let dirReal;
  let rootReal;
  try {
    dirReal = realpathSync(dir);
    rootReal = realpathSync(root);
  } catch { return; }
  if (dirReal !== rootReal && !dirReal.startsWith(rootReal + sep)) return;
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    let child;
    try { child = lstatSync(abs); } catch { continue; }
    if (child.isSymbolicLink()) continue;
    if (child.isDirectory()) walk(abs, out, root);
    else if (child.isFile() && child.size <= SPEC_BYTES) out.push(abs);
  }
}

function readReport(reportPath) {
  let info;
  try { info = lstatSync(reportPath); } catch { return []; }
  if (info.isSymbolicLink() || !info.isFile() || info.size > RECORD_BYTES) return [];
  const data = JSON.parse(readFileSync(reportPath, "utf8"));
  const tests = [];
  for (const file of data.testResults ?? []) {
    for (const assertion of file.assertionResults ?? []) {
      tests.push({
        title: String(assertion.title ?? ""),
        fullName: String(assertion.fullName ?? assertion.title ?? ""),
        status: String(assertion.status ?? ""),
        ancestors: Array.isArray(assertion.ancestorTitles) ? assertion.ancestorTitles.map(String) : [],
      });
    }
  }
  return tests;
}

function matches(test, name) {
  return isScenarioCase(name, test.title, test.ancestors);
}

const NAME_SEPARATOR = " > ";

/** Hierarchical Vitest identity of one case: `ancestor > ... > title`. */
export function caseFullName(ancestors, title) {
  const chain = Array.isArray(ancestors) ? ancestors.map(String).filter((row) => row !== "") : [];
  return [...chain, String(title ?? "")].join(NAME_SEPARATOR);
}

/**
 * True when one case identity belongs to scenario `name`. A scenario case may
 * sit at the top level or inside any `describe`, and it may carry an Examples
 * `[row]` suffix. The offline exclusion filter and the red-green classification
 * use this same rule, so they agree with the scenario map.
 */
export function isScenarioCase(name, title, ancestors) {
  if (!name) return false;
  const exact = `Scenario: ${name}`;
  const titled = String(title ?? "");
  const chain = Array.isArray(ancestors) ? ancestors.map(String) : [];
  // A joined `ancestor > title` string is not an identity. `describe("Scenario: A")`
  // plus `it("B")` must not satisfy a scenario whose name is the literal `A > B`.
  if (titled === exact || chain.includes(exact)) return true;
  const row = new RegExp(`^Scenario: ${escapeReg(name)} \\[[^\\]]+\\]$`);
  if (row.test(titled)) return true;
  return chain.some((item) => row.test(item));
}

/**
 * `MODE: external` for one scenario at one revision, read from the active specs
 * only. An archived report copy under a change's `reports` directory is not a
 * spec, so a mark left there cannot satisfy an execution entry.
 */
export function scenarioIsExternalAt(repo, rev, scenario) {
  if (!rev || !scenario) return false;
  const listed = git(repo, ["ls-tree", "-r", "--name-only", rev, "docs/changes", "docs/specs"]);
  if (listed.status !== 0) return false;
  for (const file of (listed.stdout ?? "").split("\n")) {
    if (!isSpecFile(file)) continue;
    const text = gitText(repo, rev, file);
    if (text !== null && specMarksExternal(text, scenario)) return true;
  }
  return false;
}

function specMarksExternal(text, scenario) {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const heading = /^#### Scenario: (.+?)\s*$/.exec(lines[i] ?? "");
    if (!heading || (heading[1] ?? "") !== scenario) continue;
    const body = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j] ?? "";
      if (/^#{1,4} /.test(next) && !next.startsWith("#####")) break;
      body.push(next);
    }
    return /^[ \t]*(?:-[ \t]*)?MODE:\s*external\b/m.test(body.join("\n"));
  }
  return false;
}

function rowOf(test, name) {
  const row = new RegExp(`^Scenario: ${escapeReg(name)} \\[([^\\]]+)\\]$`);
  const titled = row.exec(String(test.title ?? ""));
  if (titled) return titled[1] ?? null;
  const chain = Array.isArray(test.ancestors) ? test.ancestors : [];
  for (const item of chain) {
    const found = row.exec(String(item));
    if (found) return found[1] ?? null;
  }
  return null;
}

function escapeReg(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
