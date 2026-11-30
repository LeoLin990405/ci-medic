// Harness for gate scenarios: scratch clones of the repository under os.tmpdir(), a
// trusted runner clone, candidate commits, and receipt parsing. Nothing is written into
// the repository under test.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { REPO_ROOT, requireFile } from "./repo.js";
import { git, run, runAsync, type RunAsyncOptions, type RunResult } from "./proc.js";
import { CROCKFORD } from "./builders.js";

export const GATE_STEPS = [
  "secrets", "lint", "typecheck", "arch", "glossary", "schema", "closed-surface", "core-touch", "deps",
  "test:unit", "test:contract", "test:acceptance", "test:scenario", "test:chaos", "scenario-map", "red-green", "sbom",
] as const;

/**
 * Hang ceilings for driver invocations. They only bound how long a stuck driver may hold a case; a healthy case
 * takes as long as its gate runs take, whatever these numbers are, so lowering them never makes a run faster.
 *
 * One ceiling for an invocation that runs the gate (17 steps, Docker): the driver ends every step itself at
 * 10 min (20 min for test:contract / test:chaos, C1-GATE-02), and a healthy full run takes minutes. The ceiling
 * could not be calibrated: the tests-only baseline has no driver to measure, and several gate runs execute at once
 * when the whole directory runs, which makes each of them slower. 60 min was the ceiling of every driver invocation
 * from T2 to B0''; it is kept because nothing shows that a lower one would not cut off a healthy run.
 * `C1_GATE_RUN_TIMEOUT_MS` (milliseconds) raises or lowers it on a slow or loaded host, so that no edit of
 * `tests/helpers/**` (part of the gate surface) is needed for that.
 */
const envMs = (name: string, fallbackMs: number): number => {
  const parsed = process.env[name] ? Number(process.env[name]) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMs;
};
export const GATE_RUN_TIMEOUT_MS = envMs("C1_GATE_RUN_TIMEOUT_MS", 60 * 60 * 1000);

/**
 * Ceiling for an invocation that must answer before any container or step starts: a refusal to run
 * (`isolation unavailable`, `bootstrap driver not audited`, `runner integrity check failed`) or a sub-command that
 * only reads the repository (`verify-receipt`, `verify-archive`, `scenario-map`, `closed-surface`, `core-touch`,
 * `glossary`). Each of them takes seconds, so a driver still running after 5 min is stuck.
 */
export const GATE_QUICK_TIMEOUT_MS = 5 * 60 * 1000;

/** Per-case limit for a case that makes `runs` sequential full driver invocations, plus 5 min for clones and setup. */
export const gateCaseTimeout = (runs: number) => runs * GATE_RUN_TIMEOUT_MS + 5 * 60 * 1000;

/** Default per-case limit: up to two sequential full driver invocations (125 min with the default ceiling). */
export const GATE_CASE_TIMEOUT_MS = gateCaseTimeout(2);

/**
 * Fails the case with the precise reason when a hang ceiling ended the driver instead of the driver exiting. A driver
 * that dies by a signal on its own (a test fault such as `sigkill-before-repo-sbom`) passes through unchanged.
 */
export function expectDriverExit(r: RunResult, ceilingMs: number): RunResult {
  if (r.timedOut) {
    throw new Error(`driver invocation was killed by its hang ceiling after ${ceilingMs} ms without exiting (a hang, or a host too slow: raise C1_GATE_RUN_TIMEOUT_MS)`);
  }
  return r;
}

const DRIVER = "gate/driver/index.mjs";
const TEST_ENTRY = "gate/driver/test-entry.mjs";

// Production index.mjs and run.mjs reject --test-fault.
// gate() and gateAsync() use test-entry.mjs only when the argv itself names
// --test-mode or --test-fault. driver() always launches index.mjs.

/** Fails the case as `missing module gate/driver/index.mjs` until the driver exists. */
export function requireDriver(): string {
  return requireFile(DRIVER);
}

/** Clones the committed HEAD of the repository under test into `dest` (branch `main`). */
export function cloneRepo(dest: string, opts: { linkNodeModules?: boolean } = {}): string {
  git(dirname(dest), "clone", "--quiet", "--no-local", REPO_ROOT, dest);
  git(dest, "checkout", "--quiet", "-B", "main");
  writeFileSync(join(dest, ".git", "info", "exclude"), "node_modules\n", { flag: "a" });
  if (opts.linkNodeModules && existsSync(join(REPO_ROOT, "node_modules"))) {
    symlinkSync(join(REPO_ROOT, "node_modules"), join(dest, "node_modules"), "dir");
  }
  return dest;
}

/** Copies the working tree (without .git, node_modules, reports) and links node_modules. */
export function copyWorkingTree(dest: string): string {
  cpSync(REPO_ROOT, dest, {
    recursive: true,
    filter: (src) => {
      const rel = src.slice(REPO_ROOT.length + 1);
      return !(rel === ".git" || rel.startsWith(".git/") || rel === "node_modules" || rel.startsWith("node_modules/") || rel.startsWith("reports/"));
    },
  });
  if (existsSync(join(REPO_ROOT, "node_modules"))) symlinkSync(join(REPO_ROOT, "node_modules"), join(dest, "node_modules"), "dir");
  return dest;
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
}

export function commitAll(repo: string, message: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

export interface GateSandbox {
  root: string;
  repo: string;
  runner: string;
  /** Applies `mutate` on a new candidate branch and commits; returns the candidate SHA. */
  candidate(mutate: (repo: string) => void, message?: string): string;
  /** `node <runner>/gate/driver/index.mjs --repo <repo> --sha <sha> ...extra` (a full gate run; `GATE_RUN_TIMEOUT_MS`). */
  gate(sha: string, extra?: string[], opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }): RunResult;
  gateAsync(sha: string, extra?: string[], opts?: RunAsyncOptions): Promise<RunResult>;
  /**
   * `node <runner>/gate/driver/index.mjs <subcommand> ...args` with cwd = repo. `quick` selects
   * `GATE_QUICK_TIMEOUT_MS` for a sub-command that only reads the repository.
   */
  driver(args: string[], opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number; quick?: boolean }): RunResult;
  receipts(sha: string): Receipt[];
}

/**
 * Builds `<root>/repo` (main = committed HEAD of the repository under test, which carries the
 * driver) and `<root>/runner` (a separate checkout of that main = the trusted runner).
 */
export function gateSandbox(root: string, opts: { linkNodeModules?: boolean } = {}): GateSandbox {
  requireDriver();
  const repo = cloneRepo(join(root, "repo"), opts);
  const runner = cloneRepo(join(root, "runner"));
  let n = 0;
  const env = (extra?: NodeJS.ProcessEnv) => ({ ...process.env, ...(extra ?? {}) });
  return {
    root,
    repo,
    runner,
    candidate(mutate, message = "candidate") {
      git(repo, "checkout", "--quiet", "-B", `cand-${++n}`, "main");
      mutate(repo);
      return commitAll(repo, message);
    },
    gate(sha, extra = [], opts = {}) {
      const ceilingMs = opts.timeoutMs ?? GATE_RUN_TIMEOUT_MS;
      const argv = ["--repo", repo, "--sha", sha, ...extra];
      const runEnv = env(opts.env);
      const entry = argv.includes("--test-mode") || argv.includes("--test-fault") ? TEST_ENTRY : DRIVER;
      return expectDriverExit(
        run(process.execPath, [join(runner, entry), ...argv], { cwd: repo, env: runEnv, timeoutMs: ceilingMs }),
        ceilingMs,
      );
    },
    gateAsync(sha, extra = [], opts = {}) {
      const argv = ["--repo", repo, "--sha", sha, ...extra];
      const runEnv = env(opts.env);
      const entry = argv.includes("--test-mode") || argv.includes("--test-fault") ? TEST_ENTRY : DRIVER;
      return runAsync(process.execPath, [join(runner, entry), ...argv], {
        cwd: repo,
        timeoutMs: GATE_RUN_TIMEOUT_MS,
        ...opts,
        env: runEnv,
      });
    },
    driver(args, opts = {}) {
      const ceilingMs = opts.timeoutMs ?? (opts.quick ? GATE_QUICK_TIMEOUT_MS : GATE_RUN_TIMEOUT_MS);
      return expectDriverExit(run(process.execPath, [join(runner, DRIVER), ...args], { cwd: repo, env: env(opts.env), timeoutMs: ceilingMs }), ceilingMs);
    },
    receipts(sha) {
      return readReceipts(repo, sha);
    },
  };
}

export interface Receipt {
  runId: string;
  path: string;
  text: string;
  lines: string[];
  header: Record<string, string>;
  sbomPath: string;
}

export function readReceipts(repo: string, sha: string): Receipt[] {
  const dir = join(repo, "reports", "gate", sha);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".txt"))
    .sort()
    .map((f) => {
      const path = join(dir, f);
      const text = readFileSync(path, "utf8");
      const lines = text.split("\n").filter((l) => l.length > 0);
      return { runId: f.slice(0, -4), path, text, lines, header: parseHeader(lines[0] ?? ""), sbomPath: join(dir, `${f.slice(0, -4)}.sbom.json`) };
    });
}

/** `gate sha=<S> base=<base> run=<id> driver-tree=<tree> started=<ISO>` → fields. */
export function parseHeader(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of line.matchAll(/([a-z-]+)=(\S+)/g)) out[m[1] as string] = m[2] as string;
  return out;
}

/**
 * Summary rows `<step> <status>` (whitespace- or `|`-separated), in receipt order. Status is
 * `pass`, `fail`, `warn` or `not-run(<why>)`.
 */
export function parseSummary(text: string): Array<{ step: string; status: string }> {
  const steps = new Set<string>(GATE_STEPS);
  const rows: Array<{ step: string; status: string }> = [];
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    const m = /^\s*\|?\s*([a-z:-]+)\s*\|?\s+(pass|fail|warn|not-run\([a-z-]+\))(?:\s|\||$)/.exec(line);
    if (m && steps.has(m[1] as string) && !seen.has(m[1] as string)) {
      seen.add(m[1] as string);
      rows.push({ step: m[1] as string, status: m[2] as string });
    }
  }
  return rows;
}

export function lastLine(text: string): string {
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  return lines[lines.length - 1] ?? "";
}

/** A ULID whose time part is `msAgo` milliseconds in the past (for stale-run labels). */
export function ulidAt(epochMs: number): string {
  let t = epochMs;
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const rnd = [...randomBytes(16)].map((b) => CROCKFORD[b % 32]).join("");
  return time + rnd;
}

/** A failing unit test in a candidate (`tests/unit/` is a required suite). */
export const FAILING_UNIT_TEST = `import { it, expect } from "vitest";\nit("deliberately failing unit test", () => {\n  expect(1 + 1).toBe(3);\n});\n`;

export function removeDir(path: string): void {
  rmSync(path, { recursive: true, force: true });
}
