// Evidence reporter for the C5 acceptance suite (T2 verification): a line-oriented companion to
// vitest's JSON report, so that "clean red" can be checked without any tool but `npx vitest`.
//
//   npx vitest run tests/acceptance/c5 --reporter=json                      # writes .vitest/json/output.json
//   npx vitest run tests/acceptance/c5 --reporter=tests/helpers/c5/evidence-reporter.ts
//
// The second run does not use the JSON reporter, so it summarizes the file the first run left
// behind (with its size and sha256) and cross-checks it against its own live results. It prints one
// `CASE` line per test with its failure category (not_implemented | missing_export | missing_module
// | assertion | other), per-file counts, and the spec ↔ test map (every `#### Scenario:` of
// docs/changes/c5-reasoning/specs/*.md, and for scenarios with an `Examples:` table the row set).
// It writes nothing: not into the repository, not anywhere else.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export type Category = "not_implemented" | "missing_export" | "missing_module" | "assertion" | "other";

export function categoryOf(message: string): Category {
  if (message.includes("NotImplemented: ")) return "not_implemented";
  if (message.includes("missing export ")) return "missing_export";
  if (message.includes("missing module ") || message.includes("Cannot find module") || message.includes("ERR_MODULE_NOT_FOUND")) return "missing_module";
  if (/^AssertionError\b|AssertionError:/.test(message)) return "assertion";
  return "other";
}

const firstLine = (s: string, max = 160): string => {
  const line = (s ?? "").split("\n")[0] ?? "";
  return line.length > max ? `${line.slice(0, max)}…` : line;
};

export interface SpecScenario {
  file: string;
  name: string;
  rows: string[];
}

/** Every `#### Scenario:` of the specs, with the row names of its `Examples:` table when it has one. */
export function readScenarios(specDir: string): SpecScenario[] {
  const out: SpecScenario[] = [];
  if (!existsSync(specDir)) return out;
  for (const f of readdirSync(specDir).filter((x) => x.endsWith(".md")).sort()) {
    const lines = readFileSync(join(specDir, f), "utf8").split("\n");
    let current: SpecScenario | null = null;
    let inExamples = false;
    const close = () => {
      if (current && !out.some((s) => s.name === current?.name)) out.push(current);
      current = null;
      inExamples = false;
    };
    for (const line of lines) {
      const sc = /^#### Scenario: (.+?)\s*$/.exec(line);
      if (sc) {
        close();
        current = { file: f, name: sc[1] as string, rows: [] };
        continue;
      }
      if (!current) continue;
      if (/^#{1,4} /.test(line)) {
        close();
        continue;
      }
      if (/^Examples:/.test(line)) {
        inExamples = true;
        continue;
      }
      if (inExamples && /^\|/.test(line)) {
        const cells = line.split("|").slice(1, -1).map((c) => c.trim());
        const head = cells[0] ?? "";
        if (head !== "" && head !== "行" && !/^-+$/.test(head) && !current.rows.includes(head)) current.rows.push(head);
      } else if (inExamples && line.trim() !== "") {
        inExamples = false;
      }
    }
    close();
  }
  return out;
}

export interface CaseRow {
  file: string;
  fullName: string;
  status: string;
  category: Category;
  head: string;
}

function rel(root: string, p: string): string {
  return p.startsWith(root) ? p.slice(root.length + 1) : p;
}

export function casesOf(report: Any, root: string): { cases: CaseRow[]; fileErrors: string[] } {
  const cases: CaseRow[] = [];
  const fileErrors: string[] = [];
  for (const f of report.testResults ?? []) {
    const file = rel(root, String(f.name ?? ""));
    if (f.message && String(f.message).trim() !== "") fileErrors.push(`${file} :: ${firstLine(String(f.message))}`);
    for (const a of f.assertionResults ?? []) {
      const msg = (a.failureMessages ?? []).join("\n");
      cases.push({ file, fullName: String(a.fullName ?? a.title ?? ""), status: String(a.status ?? ""), category: a.status === "failed" ? categoryOf(msg) : "other", head: firstLine(msg) });
    }
  }
  return { cases, fileErrors };
}

/** The spec ↔ test map: one line per scenario, then one summary line. */
export function mapLines(cases: CaseRow[], scenarios: SpecScenario[]): { lines: string[]; unmatched: number; extra: number; mismatched: number } {
  const lines: string[] = [];
  let extra = 0;
  let mismatched = 0;
  const claimed = new Set<number>();
  let unmatched = 0;
  for (const s of scenarios) {
    const prefix = `Scenario: ${s.name}`;
    const mine: Array<{ i: number; row: string | null }> = [];
    cases.forEach((c, i) => {
      if (!c.fullName.startsWith(prefix)) return;
      const rest = c.fullName.slice(prefix.length);
      const m = /^ \[([^\]]+)\]$/.exec(rest);
      if (rest === "" || m) mine.push({ i, row: m ? (m[1] as string) : null });
    });
    for (const x of mine) claimed.add(x.i);
    let line = `MAP ${s.name} | ${s.file}`;
    if (s.rows.length === 0) {
      line += ` | no table | tests=${mine.length}`;
      if (mine.length !== 1 || mine.some((x) => x.row !== null)) {
        mismatched += 1;
        line += " | MISMATCH (exactly one test titled `Scenario: <name>` expected)";
      } else line += " | match";
    } else {
      const rows = [...new Set(mine.map((x) => x.row ?? "(no row)"))].sort();
      const spec = [...new Set(s.rows)].sort();
      const ok = JSON.stringify(rows) === JSON.stringify(spec) && mine.length === s.rows.length;
      line += ` | rows spec=${s.rows.length} tests=${mine.length} | ${ok ? "match" : "MISMATCH"}`;
      if (!ok) mismatched += 1;
    }
    lines.push(line);
    if (mine.length === 0) unmatched += 1;
  }
  extra = cases.filter((_c, i) => !claimed.has(i) && !/^Scenario: /.test(cases[i]?.fullName ?? "")).length;
  return { lines, unmatched, extra, mismatched };
}

/** Builds the evidence lines for one vitest JSON report. */
export function summarize(report: Any, root: string, specDir: string, source: { path: string; bytes: number; sha256: string }): string[] {
  const out: string[] = [];
  const { cases, fileErrors } = casesOf(report, root);
  const n = (k: string) => Number(report[k] ?? 0);
  const by = (k: string) => cases.filter((c) => c.status === k).length;
  const known = ["passed", "failed", "pending", "skipped", "todo", "disabled"];
  const other = cases.filter((c) => !known.includes(c.status)).length;
  out.push(`EVIDENCE source=${rel(root, source.path)} bytes=${source.bytes} sha256=${source.sha256}`);
  out.push(
    `EVIDENCE totals suites=${n("numTotalTestSuites")} files=${(report.testResults ?? []).length} tests=${n("numTotalTests")} passed=${n("numPassedTests")} failed=${n("numFailedTests")} pending=${n("numPendingTests")} todo=${n("numTodoTests")} success=${String(report.success)} startTime=${String(report.startTime)}`,
  );
  out.push(`EVIDENCE per-status ${by("passed")} passed + ${by("failed")} failed + ${by("pending")} pending + ${by("skipped")} skipped + ${by("todo")} todo + ${other} other = ${cases.length} collected`);
  out.push(`EVIDENCE file-errors ${fileErrors.length}`);
  for (const e of fileErrors) out.push(`FILE-ERROR ${e}`);
  const noCases = (report.testResults ?? []).filter((f: Any) => (f.assertionResults ?? []).length === 0).map((f: Any) => rel(root, String(f.name ?? "")));
  out.push(`EVIDENCE files-without-cases ${noCases.length}${noCases.length ? ` :: ${noCases.join(", ")}` : ""}`);
  const counts = new Map<Category, number>();
  for (const c of cases) if (c.status === "failed") counts.set(c.category, (counts.get(c.category) ?? 0) + 1);
  for (const k of ["not_implemented", "missing_export", "missing_module", "assertion", "other"] as Category[]) out.push(`REASON ${k} ${counts.get(k) ?? 0}`);
  const heads = new Map<string, { n: number; cat: Category }>();
  for (const c of cases) {
    if (c.status !== "failed") continue;
    const h = heads.get(c.head) ?? { n: 0, cat: c.category };
    h.n += 1;
    heads.set(c.head, h);
  }
  out.push(`EVIDENCE distinct-failure-heads ${heads.size}`);
  for (const [h, v] of [...heads.entries()].sort((a, b) => b[1].n - a[1].n)) out.push(`HEAD ${String(v.n).padStart(4)} ${v.cat} | ${h}`);
  const perFile = new Map<string, number>();
  for (const c of cases) perFile.set(c.file, (perFile.get(c.file) ?? 0) + 1);
  for (const [f, k] of [...perFile.entries()].sort()) out.push(`PER-FILE ${String(k).padStart(4)} ${f}`);
  for (const c of cases) out.push(`CASE ${c.status} ${c.status === "failed" ? c.category : "-"} ${c.file} :: ${c.fullName}`);
  const scenarios = readScenarios(specDir);
  const map = mapLines(cases, scenarios);
  out.push(`EVIDENCE spec-scenarios ${scenarios.length} tables=${scenarios.filter((s) => s.rows.length > 0).length} rows=${scenarios.reduce((a, s) => a + s.rows.length, 0)}`);
  out.push(...map.lines);
  out.push(`MAP-SUMMARY scenarios spec=${scenarios.length} unmatched-scenarios=${map.unmatched} extra-tests-without-scenario=${map.extra} mismatched=${map.mismatched}`);
  return out;
}

/** The cases of a finished run as the live reporter API shows them (vitest 5: `TestModule.children.array()`, `Test.result().state`). */
function liveCases(modules: Any[]): CaseRow[] {
  const out: CaseRow[] = [];
  const list = (v: unknown): Any[] => (Array.isArray(v) ? v : v && typeof (v as Any)[Symbol.iterator] === "function" ? Array.from(v as Iterable<unknown>) : []);
  const toPath = (id: string): string => {
    if (id.startsWith("file://")) {
      try {
        return fileURLToPath(id);
      } catch {
        return id;
      }
    }
    return id.replace(/^\/@fs/, "");
  };
  const statusOf = (t: Any): string => {
    let s: unknown;
    try {
      s = typeof t.result === "function" ? t.result()?.state : undefined;
      if (s === undefined || s === "run") s = typeof t.state === "function" ? t.state() : t.state;
    } catch {
      s = undefined;
    }
    if (s === "skip" || s === "skipped") return t.mode === "todo" ? "todo" : "pending";
    return ({ pass: "passed", fail: "failed" } as Record<string, string>)[String(s)] ?? String(s ?? "");
  };
  const walk = (task: Any, file: string): void => {
    if (!task || typeof task !== "object") return;
    if (Array.isArray(task)) {
      task.forEach((t) => walk(t, file));
      return;
    }
    if (task.type === "test") {
      out.push({ file, fullName: String(task.fullName ?? task.name ?? ""), status: statusOf(task), category: "other", head: "" });
      return;
    }
    const kids = task.children?.array?.() ?? task.children?.allTests?.() ?? task.children ?? task.tasks;
    for (const t of list(kids)) walk(t, file);
  };
  for (const m of modules) walk(m, toPath(String(m.moduleId ?? m.filepath ?? "")));
  return out;
}

export default class EvidenceReporter {
  // Vitest 3–5 differ in what `onTestRunEnd` receives (test modules, or an event carrying them).
  onTestRunEnd(arg: unknown): void {
    try {
      const root = process.cwd();
      const specDir = join(root, "docs/changes/c5-reasoning/specs");
      const jsonPath = join(root, ".vitest/json/output.json");
      const write = (lines: string[]) => process.stdout.write(`${lines.join("\n")}\n`);
      if (!existsSync(jsonPath)) {
        write(["EVIDENCE-ERROR no .vitest/json/output.json (run the mandated JSON command first)"]);
        return;
      }
      const buf = readFileSync(jsonPath);
      const report = JSON.parse(buf.toString("utf8"));
      const lines = summarize(report, root, specDir, { path: jsonPath, bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") });
      // This run's own cases versus the file (a full run of the same command matches exactly).
      const modules: Any[] = Array.isArray(arg) ? arg : Array.isArray((arg as Any)?.testModules) ? (arg as Any).testModules : [];
      const live = liveCases(modules);
      let liveLine = `EVIDENCE live-consistent unknown (no live tests found; onTestRunEnd argument: ${Array.isArray(arg) ? `array(${arg.length})` : typeof arg})`;
      if (live.length > 0) {
        const { cases } = casesOf(report, root);
        const key = (c: { file: string; fullName: string; status: string }) => `${rel(root, c.file)}::${c.fullName}::${c.status}`;
        const a = cases.map(key).sort();
        const b = live.map(key).sort();
        const same = JSON.stringify(a) === JSON.stringify(b);
        const extra = b.filter((k) => !a.includes(k)).slice(0, 3);
        liveLine = `EVIDENCE live-consistent ${same ? "yes" : "no"} live-tests=${live.length} file-tests=${cases.length}${same ? "" : `; live keys missing from the file: ${extra.join(" || ")}`}`;
      }
      lines.splice(1, 0, liveLine);
      // A filtered run (fewer live cases than the file holds) only prints the header lines.
      const brief = live.length > 0 && live.length !== Number(report.numTotalTests ?? -1);
      write(brief ? [lines[0] as string, lines[1] as string, `EVIDENCE brief output: this run collected ${live.length} case(s), the file holds ${String(report.numTotalTests)} (filtered run); the per-case lines are those of the file and are not repeated`] : lines);
    } catch (e) {
      process.stdout.write(`EVIDENCE-ERROR ${(e as Error)?.stack ?? e}\n`);
    }
  }
}
