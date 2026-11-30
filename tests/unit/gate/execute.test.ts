// Gate container runner with an injected executor. No real docker.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

// The heavy gate fixtures start many short hosts processes; under default
// concurrency a single case can exceed Vitest's 5s default.
vi.setConfig({ testTimeout: 90_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { treeHashOf } from "../../../gate/driver/tree-hash.mjs";
import { plantLiveDriver } from "./plant-driver.js";
import { evidenceFile, writeGateReport } from "./signed-report.js";

const STEPS = [
  "secrets", "lint", "typecheck", "arch", "glossary", "schema", "closed-surface", "core-touch", "deps",
  "test:unit", "test:contract", "test:acceptance", "test:scenario", "test:chaos", "scenario-map", "red-green", "sbom",
];
const NODE_IMAGE =
  "node:26.13.1-trixie@sha256:f8e5d4bb28fa55c74f1345166a082a10b7c68f22304350c1ce0d18358ae94996";
const POSTGRES_IMAGE =
  "postgres:16.16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d";

interface Call {
  argv: string[];
  timeoutMs?: number;
}
interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: { message: string; code?: string };
  signal?: string;
  timedOut?: boolean;
}

const trash: string[] = [];
afterEach(() => {
  for (const root of trash.splice(0)) {
    try {
      chmodSync(root, 0o755);
    } catch { /* a file, not a directory */ }
    rmSync(root, { recursive: true, force: true });
  }
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "c1-exec-"));
  trash.push(root);
  return root;
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "c1",
      GIT_AUTHOR_EMAIL: "c1@example.com",
      GIT_COMMITTER_NAME: "c1",
      GIT_COMMITTER_EMAIL: "c1@example.com",
    },
  });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || "git failed").trim());
  return (result.stdout ?? "").trim();
}

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function fixture(opts: { lock?: string; chaos?: string; required?: string } = {}): { repo: string; sha: string } {
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  git(repo, ["init", "--quiet", "-b", "main"]);
  put(repo, "package.json", `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0", dependencies: { zod: "4.6.7" } }, null, 2)}\n`);
  put(repo, "package-lock.json", opts.lock ?? `${JSON.stringify({
    name: "fixture",
    lockfileVersion: 3,
    packages: { "": { name: "fixture" }, "node_modules/zod": { version: "4.6.7", resolved: "https://registry.npmjs.org/zod/-/zod-4.6.7.tgz", integrity: "sha512-abc" } },
  })}\n`);
  put(repo, "tsconfig.json", `${JSON.stringify({ compilerOptions: { strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true } })}\n`);
  put(repo, "docs/GLOSSARY.md", "# G\n\n## 2. Events\n\n## 3. Stops\n\n## 4. Checks\n\n## 4b. Detectors\n");
  put(repo, "contracts/enums.schema.json", `${JSON.stringify({ $defs: { stop_reason: { enum: [] }, check_id: { enum: [] }, guard_detector: { enum: [] } } })}\n`);
  put(repo, "contracts/events/keep.txt", "keep\n");
  put(repo, "gate/required-suites.json", opts.required ?? `${JSON.stringify(["unit", "contract", "acceptance"])}\n`);
  for (const suite of ["unit", "contract", "acceptance"]) {
    put(repo, `tests/${suite}/ok.test.ts`, `import { expect, it } from "vitest";\nit("ok", () => { expect(1).toBe(1); });\n`);
  }
  if (opts.chaos) put(repo, "tests/chaos/c1-probe-skipped.test.ts", opts.chaos);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "fixture"]);
  return { repo, sha: git(repo, ["rev-parse", "HEAD"]) };
}

function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  const copied = spawnSync("cp", ["-a", `${from}/.`, to], { encoding: "utf8" });
  if (copied.status !== 0) throw new Error((copied.stderr || copied.stdout || "cp failed").trim());
}

/**
 * A fixture whose committed `gate/driver` and `gate/tools` trees match the
 * executing trees. The fail-closed bootstrap binds both audited trees, so a
 * bootstrap fixture must carry them rather than relying on a skipped lookup.
 */
function bootstrapFixture(): { repo: string; sha: string } {
  const { repo } = fixture();
  const root = resolve(dirname(fileURLToPath(new URL("../../../gate/driver/execute.mjs", import.meta.url))), "../..");
  copyTree(join(root, "gate", "driver"), join(repo, "gate", "driver"));
  copyTree(join(root, "gate", "tools"), join(repo, "gate", "tools"));
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "audited trees"]);
  return { repo, sha: git(repo, ["rev-parse", "HEAD"]) };
}

/** A `git archive` shaped tree: driver and tools, and no `.git` anywhere. */
function unpackedArchive(): string {
  const root = resolve(dirname(fileURLToPath(new URL("../../../gate/driver/execute.mjs", import.meta.url))), "../..");
  const dest = join(scratch(), "archive");
  copyTree(join(root, "gate", "driver"), join(dest, "gate", "driver"));
  copyTree(join(root, "gate", "tools"), join(dest, "gate", "tools"));
  return join(dest, "gate", "driver");
}

function runnerRepo(from?: string): string {
  const dir = join(scratch(), "runner");
  if (from) {
    git(dirname(from), ["clone", "--quiet", from, dir]);
  } else {
    mkdirSync(dir);
    git(dir, ["init", "--quiet", "-b", "main"]);
  }
  plantLiveDriver(dir);
  git(dir, ["add", "-A"]);
  if (git(dir, ["status", "--porcelain"])) git(dir, ["commit", "--quiet", "-m", "runner"]);
  return dir;
}

function listed(clone: string, suite: string): string[] {
  const dir = join(clone, "tests", suite);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => /\.(?:test|spec)\.(?:ts|mts|js|mjs)$/.test(name)).map((name) => `tests/${suite}/${name}`);
}

function writeReport(argv: string[], passed: boolean): void {
  const file = evidenceFile(argv);
  const suite = argv.find((arg) => /^tests\/(unit|contract|acceptance|scenario|chaos)$/.test(arg))?.split("/")[1];
  if (!file || !suite) return;
  const mount = argv.find((arg, index) => argv[index - 1] === "-v" && (arg.endsWith(":/work") || arg.endsWith(":/work:ro")));
  const clone = mount ? mount.slice(0, mount.lastIndexOf(":/work")) : "";
  const files = listed(clone, suite);
  const skipped = files.length > 0 && files.every((rel) => readFileSync(join(clone, rel), "utf8").includes("it.skip"));
  const db = argv.find((arg) => arg.startsWith("GATE_DATABASE_URL="))?.slice("GATE_DATABASE_URL=".length) ?? "";
  const results = files.map((rel) => ({
    name: join(clone, rel),
    assertionResults: [{ status: skipped ? "skipped" : "passed", title: "ok", fullName: "ok", failureMessages: [] }],
  }));
  const total = files.length;
  const report = {
    success: passed && !skipped,
    numTotalTests: total,
    numPassedTests: skipped ? 0 : total,
    numFailedTests: 0,
    numPendingTests: skipped ? total : 0,
    numTodoTests: 0,
    testResults: results,
  };
  writeGateReport(argv, file, report);
}

function walkAcceptance(root: string): string[] {
  const dir = join(root, "tests", "acceptance");
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (current: string, rel: string) => {
    for (const name of readdirSync(current)) {
      const abs = join(current, name);
      const next = rel ? `${rel}/${name}` : name;
      if (name.endsWith(".test.ts") || name.endsWith(".spec.ts")) out.push(`tests/acceptance/${next}`);
      else if (!name.includes(".")) walk(abs, next);
    }
  };
  walk(dir, "");
  return out.sort();
}

/**
 * A real red-green delta: S adds one acceptance case that base does not have,
 * and R runs it against the baseline implementation and fails with an
 * assertion. The prior harness wrote three all-green reports, which only
 * passed because the self-check rewrote `acceptance set empty` to PASS.
 */
function writeRoleReport(argv: string[]): number {
  const work = argv.find((arg) => arg.endsWith(":/work:ro"));
  const located = evidenceFile(argv);
  if (!located || !work) return 0;
  const reportName = located.split(/[/\\]/).pop() ?? "";
  const file = located;
  const files = walkAcceptance(work.slice(0, -":/work:ro".length));
  const role = /^([sbr])\.json$/.exec(reportName)?.[1] ?? "";
  const fresh = (status: "passed" | "failed") => ({
    ancestorTitles: ["R19"],
    title: "fresh acceptance case",
    fullName: "R19 > fresh acceptance case",
    status,
    failureMessages: status === "failed" ? ["expected 1 to be 2"] : [],
  });
  const results = files.map((rel, index) => {
    const assertionResults: Array<{ ancestorTitles: string[]; title: string; fullName: string; status: string; failureMessages: string[] }> = [
      { ancestorTitles: [], title: "ok", fullName: "ok", status: "passed", failureMessages: [] },
    ];
    if (index === 0 && role === "s") assertionResults.push(fresh("passed"));
    if (index === 0 && role === "r") assertionResults.push(fresh("failed"));
    return { name: rel, status: assertionResults.every((row) => row.status === "passed") ? "passed" : "failed", assertionResults };
  });
  const failed = results.reduce((sum, row) => sum + row.assertionResults.filter((test) => test.status === "failed").length, 0);
  const passed = results.reduce((sum, row) => sum + row.assertionResults.filter((test) => test.status === "passed").length, 0);
  mkdirSync(dirname(file), { recursive: true });
  writeGateReport(argv, file, {
    success: failed === 0,
    numTotalTests: passed + failed,
    numPassedTests: passed,
    numFailedTests: failed,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: results,
  });
  return failed === 0 ? 0 : 1;
}

function fakeExec(calls: Call[], tweak?: (argv: string[], opts: { timeoutMs?: number }) => ExecResult | undefined) {
  return (argv: string[], opts: { timeoutMs?: number } = {}): ExecResult => {
    calls.push({ argv: [...argv], timeoutMs: opts.timeoutMs });
    const custom = tweak?.(argv, opts);
    if (custom) return custom;
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      return { status: writeRoleReport(argv), stdout: "", stderr: "" };
    }
    if (argv.includes("vitest")) {
      writeReport(argv, true);
      const db = argv.find((arg) => arg.startsWith("GATE_DATABASE_URL="))?.slice("GATE_DATABASE_URL=".length) ?? "";
      const key = `sk-ant-${"Q".repeat(20)}`;
      return { status: 0, stdout: db ? `db=${db}\nkey=${key}\n` : "", stderr: "" };
    }
    const sbom = argv.indexOf("--output-file");
    if (sbom >= 0 && argv[sbom + 1]) {
      writeFileSync(argv[sbom + 1] as string, `${JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [{ name: "zod" }] })}\n`);
    }
    if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
    if (argv[0] === "gitleaks") {
      const reportAt = argv.indexOf("--report-path");
      if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
      return { status: 0, stdout: "", stderr: "" };
    }
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
    if (argv.some((arg) => arg.includes("license-checker"))) {
      return { status: 0, stdout: `${JSON.stringify({ "zod@4.6.7": { licenses: "MIT" } })}\n`, stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
}

function run(repo: string, sha: string, args: string[], exec: ReturnType<typeof fakeExec>, extra: { driverDir?: string; kill?: (pid: number, signal: string) => void } = {}) {
  const out = { text: "" };
  const err = { text: "" };
  const argv = [...args];
  let testMode = argv.includes("--test-mode");
  if (testMode) argv.splice(argv.indexOf("--test-mode"), 1);
  let testFault = "";
  const faultAt = argv.indexOf("--test-fault");
  if (faultAt >= 0) {
    testFault = argv[faultAt + 1] ?? "";
    argv.splice(faultAt, 2);
    testMode = true;
  }
  const result = executeGate(repo, sha, argv, {
    exec,
    stdout: { write(chunk: string) { out.text += chunk; } },
    stderr: { write(chunk: string) { err.text += chunk; } },
    testMode,
    testFault,
    ...extra,
  }) as { code: number; stdout: string; stderr: string };
  return { ...result, out: out.text, err: err.text };
}

function receiptOf(repo: string, sha: string): string {
  const dir = join(repo, "reports", "gate", sha);
  const name = readdirSync(dir).find((file) => file.endsWith(".txt"));
  if (!name) throw new Error("no receipt");
  return readFileSync(join(dir, name), "utf8");
}

function summary(text: string): Array<{ step: string; status: string }> {
  const rows: Array<{ step: string; status: string }> = [];
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    const match = /^([a-z:-]+) (pass|fail|warn|not-run\([a-z-]+\))$/.exec(line);
    if (match && STEPS.includes(match[1] as string) && !seen.has(match[1] as string)) {
      seen.add(match[1] as string);
      rows.push({ step: match[1] as string, status: match[2] as string });
    }
  }
  return rows;
}

function withTools(runner: string): void {
  mkdirSync(join(runner, "gate/tools/node_modules/.bin"), { recursive: true });
}

/** npm 26 rejects one path used as both user and global config. The project file stays masked. */
function expectDistinctNpmConfigs(argv: string[] | undefined): void {
  expect(argv).toBeTruthy();
  const user = argv?.find((arg) => arg.startsWith("--userconfig="))?.slice("--userconfig=".length);
  const global = argv?.find((arg) => arg.startsWith("--globalconfig="))?.slice("--globalconfig=".length);
  expect(user).toBeTruthy();
  expect(global).toBeTruthy();
  expect(user).not.toBe(global);
  expect(user).not.toBe("/dev/null");
  expect(global).not.toBe("/dev/null");
  expect(argv).toContain("/dev/null:/work/.npmrc:ro");
  expect(argv).toContain(`npm_config_userconfig=${user}`);
  expect(argv).toContain(`npm_config_globalconfig=${global}`);
  const userMount = argv?.find((arg) => arg.endsWith(`:${user}:ro`) && !arg.startsWith("/dev/null:"));
  const globalMount = argv?.find((arg) => arg.endsWith(`:${global}:ro`) && !arg.startsWith("/dev/null:"));
  expect(userMount).toBeTruthy();
  expect(globalMount).toBeTruthy();
  expect(userMount).not.toBe(globalMount);
}

function trustedRunner(from?: string): string {
  const runner = runnerRepo(from);
  writeFileSync(join(runner, ".git", "info", "exclude"), "node_modules\n", { flag: "a" });
  const lock = {
    name: "gate-tools",
    lockfileVersion: 3,
    packages: {
      "": { name: "gate-tools" },
      "node_modules/leftpad": {
        version: "1.0.0",
        resolved: "https://registry.npmjs.org/leftpad/-/leftpad-1.0.0.tgz",
        integrity: "sha512-abc",
      },
    },
  };
  put(runner, "gate/tools/package.json", `${JSON.stringify({ name: "gate-tools", private: true })}\n`);
  put(runner, "gate/tools/package-lock.json", `${JSON.stringify(lock)}\n`);
  git(runner, ["add", "-A"]);
  git(runner, ["commit", "--quiet", "-m", "tools"]);
  withTools(runner);
  return runner;
}

it("refuses a dirty tree, a bad bootstrap hash, and a missing image before docker", () => {
  const { repo, sha } = fixture();
  const calls: Call[] = [];
  put(repo, "dirty.txt", "x\n");
  const dirty = run(repo, sha, ["--self-check"], fakeExec(calls));
  expect(dirty.code).toBe(1);
  expect(dirty.err).toContain("dirty working tree");
  expect(calls).toEqual([]);
  expect(existsSync(join(repo, "reports", "gate", sha))).toBe(false);

  const clean = fixture();
  const image = run(clean.repo, clean.sha, ["--self-check", "--test-fault", "image-missing"], fakeExec(calls));
  expect(image.code).toBe(1);
  expect(image.err).toContain("isolation unavailable: test fault image-missing");
  expect(calls).toEqual([]);

  const boot = fixture();
  const denied = run(boot.repo, boot.sha, ["--bootstrap-tree", "0".repeat(40)], fakeExec(calls));
  expect(denied.code).toBe(1);
  expect(denied.err).toContain("bootstrap driver not audited");
  expect(calls).toEqual([]);
});

it("checks runner integrity and the tool tree before docker", () => {
  const { repo, sha } = fixture();
  const calls: Call[] = [];
  const plain = run(repo, sha, ["--runner", join(scratch(), "not-a-runner")], fakeExec(calls));
  expect(plain.code).toBe(1);
  expect(plain.err).toContain("runner integrity check failed");
  expect(calls).toEqual([]);

  // The baseline lock runs before the tool install, so the runner has to share
  // history with the candidate for the tool-tree refusal to be reported.
  const runner = runnerRepo(repo);
  writeFileSync(join(runner, ".git", "info", "exclude"), "node_modules\n", { flag: "a" });
  put(runner, "gate/tools/node_modules/.package-lock.json", `${JSON.stringify({ packages: { a: { integrity: "sha512-tampered" } } })}\n`);
  const tools = run(repo, sha, ["--runner", runner], fakeExec(calls));
  expect(tools.code).toBe(1);
  expect(tools.err).toContain("gate tools unverified");
  expect(calls).toEqual([]);
});

it("issues a prepare-failed receipt when the lockfile drifts and gate tools are absent", () => {
  const { repo } = fixture();
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
  pkg.dependencies = { ...pkg.dependencies, "left-pad": "1.3.0" };
  writeFileSync(join(repo, "package.json"), JSON.stringify(pkg, null, 2));
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "drift"]);
  const sha = git(repo, ["rev-parse", "HEAD"]);
  const runner = runnerRepo(repo);
  const calls: Call[] = [];
  const result = run(repo, sha, ["--runner", runner], fakeExec(calls));
  expect(result.code).toBe(1);
  const text = receiptOf(repo, sha);
  expect(text).toContain(`GATE FAIL ${sha} complete`);
  expect(text).toContain("not-run(prepare-failed)");
  expect(calls.some((call) => call.argv[0] === "docker" && call.argv[1] === "run")).toBe(false);
});

it("lets the operating system refuse a self-check write into the runner", () => {
  const { repo, sha } = fixture();
  const runner = runnerRepo();
  const runs = join(runner, "runs");
  mkdirSync(runs);
  chmodSync(runs, 0o555);
  const calls: Call[] = [];
  const refused = run(repo, sha, ["--test-mode", "--self-check", "--runner", runner, "--test-fault", "selfcheck-write-runner-done"], fakeExec(calls));
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("self-check cannot target formal runner");
  expect(calls).toEqual([]);
  chmodSync(runs, 0o755);
  expect(readdirSync(runs)).toEqual([]);
});

it("runs the seventeen steps in order inside the pinned images", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const calls: Call[] = [];
  const previous = process.env["SENTINEL_TOKEN"];
  process.env["SENTINEL_TOKEN"] = "sentinel-unit-probe";
  let result: ReturnType<typeof run>;
  try {
    result = run(repo, sha, ["--self-check", "--runner", runner, "--test-expose-host-path"], fakeExec(calls));
  } finally {
    if (previous === undefined) delete process.env["SENTINEL_TOKEN"];
    else process.env["SENTINEL_TOKEN"] = previous;
  }
  const text = receiptOf(repo, sha);
  expect(result.code, text).toBe(0);
  expect(summary(text).map((row) => row.step)).toEqual(STEPS);
  expect(summary(text).every((row) => row.step === "core-touch" || row.status === "pass")).toBe(true);
  const lines = text.split("\n").filter((line) => line.length > 0);
  expect(lines[1]).toBe("bootstrap: unaudited");
  expect(lines.at(-1)).toBe(`GATE PASS ${sha} self-check`);
  expect(text).toContain("suite chaos empty (not required)");
  expect(text).toContain("suite scenario empty (not required)");
  expect(text).toMatch(/db=\S*\[REDACTED:/);
  expect(text).not.toContain("sentinel-unit-probe");
  expect(text).not.toContain("sk-ant-");
  expect(result.out).toContain("closed-surface");

  const joined = calls.map((call) => call.argv);
  expect(joined.some((argv) => argv.includes("SENTINEL_TOKEN") || argv.some((arg) => arg.includes("sentinel-unit-probe")))).toBe(false);
  expect(joined.some((argv) => argv.includes(`GATE_TEST_HOST_REPO=${repo}`))).toBe(false);
  expect(joined.some((argv) => argv.some((arg) => arg.startsWith(`${repo}:`)))).toBe(false);
  expect(joined.filter((argv) => argv[0] === "docker" && argv[1] === "image").map((argv) => argv.at(-1))).toEqual([NODE_IMAGE, POSTGRES_IMAGE]);

  const eslint = joined.find((argv) => argv.includes("eslint"));
  expect(eslint).toBeTruthy();
  expect(eslint).toEqual(expect.arrayContaining(["--user", "65534:65534", "--memory", "4g", "--memory-swap", "4g", "--cpus", "2", "--pids-limit", "512", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--read-only", NODE_IMAGE]));
  const eslintNet = eslint?.indexOf("--network") ?? -1;
  expect(eslint?.[eslintNet + 1]).toMatch(/^c1net-/);
  expect({
    work: eslint?.some((arg) => arg.endsWith(":/work:ro")) === true,
    tmp: eslint?.includes("TMPDIR=/tmp") === true,
    home: eslint?.includes("HOME=/tmp") === true,
  }).toEqual({ work: true, tmp: true, home: true });
  // A clean checkout has no reports/ directory. The evidence mount must be a
  // writable path outside read-only /work, or Docker cannot create the mountpoint.
  expect(eslint?.some((arg) => arg.endsWith(":/gate-reports"))).toBe(true);
  expect(eslint?.some((arg) => arg.includes(":/work/"))).toBe(false);

  const prepare = joined.find((argv) => argv.includes("ci") && argv.includes("npm"));
  expect(prepare).toEqual(expect.arrayContaining(["--network", "bridge", "--ignore-scripts", "--registry=https://registry.npmjs.org/", NODE_IMAGE]));
  expectDistinctNpmConfigs(prepare);
  expect(prepare).not.toEqual(expect.arrayContaining(["--user", "65534:65534"]));

  const postgres = joined.find((argv) => argv[1] === "run" && argv.includes(POSTGRES_IMAGE));
  expect(postgres).toBeTruthy();
  expect(postgres).not.toEqual(expect.arrayContaining(["65534:65534", "--read-only"]));
  expect(postgres).toEqual(expect.arrayContaining(["-e", "POSTGRES_USER=gate", "-e", "POSTGRES_DB=gate"]));

  for (const token of ["license-checker-rseidelsohn", "cyclonedx-npm"]) {
    const argv = joined.find((row) => row.some((arg) => arg.includes(token)));
    expect(argv, token).toEqual(expect.arrayContaining(["--network", "none"]));
    expect(argv?.some((arg) => arg.endsWith(":/opt/gate-tools:ro"))).toBe(true);
    expect(argv?.some((arg) => arg.endsWith(":/work:ro"))).toBe(true);
  }
  expect(joined.some((argv) => argv.includes("tests/chaos"))).toBe(false);

  const order = joined.map((argv) => (argv[0] === "docker" ? argv.slice(0, 3).join(" ") : argv[0]));
  expect(order.indexOf("docker info")).toBeLessThan(order.indexOf("docker image inspect"));
  expect(order.indexOf("gitleaks")).toBeGreaterThan(order.lastIndexOf("docker image inspect"));
  expect(order.indexOf("gitleaks")).toBeLessThan(order.indexOf("docker run --name"));
}, 20_000);

it("stops prepare on an untrusted resolved URL and still runs secrets", () => {
  const { repo, sha } = fixture({
    lock: `${JSON.stringify({ packages: { "": { resolved: "http://evil.test/pkg.tgz" } } })}\n`,
  });
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  const calls: Call[] = [];
  const result = run(repo, sha, ["--self-check", "--runner", runner], fakeExec(calls));
  const text = receiptOf(repo, sha);
  expect(result.code).toBe(1);
  expect(text).toMatch(/untrusted resolved url/);
  expect(text).toMatch(/prepare/i);
  const rows = summary(text);
  expect(rows.find((row) => row.step === "secrets")?.status).not.toMatch(/^not-run/);
  expect(rows.find((row) => row.step === "lint")?.status).toBe("not-run(prepare-failed)");
  expect(rows.find((row) => row.step === "test:unit")?.status).toBe("not-run(prepare-failed)");
  expect(calls.some((call) => call.argv.includes("ci"))).toBe(false);
});

it("fails deps when the registry fault cuts the audit network, and still runs later steps", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const calls: Call[] = [];
  const result = run(repo, sha, ["--self-check", "--runner", runner, "--test-fault", "registry-unreachable"], fakeExec(calls));
  const text = receiptOf(repo, sha);
  expect(result.code).toBe(1);
  expect(summary(text).find((row) => row.step === "deps")?.status).toBe("fail");
  expect(summary(text).find((row) => row.step === "lint")?.status).not.toMatch(/^not-run/);
  const prepare = calls.find((call) => call.argv.includes("ci"));
  const audit = calls.find((call) => call.argv.includes("audit"));
  expect(prepare?.argv).toEqual(expect.arrayContaining(["--network", "bridge"]));
  expect(audit?.argv).toEqual(expect.arrayContaining(["--network", "none"]));
  expectDistinctNpmConfigs(prepare?.argv);
  expectDistinctNpmConfigs(audit?.argv);
}, 20_000);

it("fails a required suite that only skipped and a report whose counts do not add up", () => {
  const skipped = fixture({
    chaos: `import { it } from "vitest";\nit.skip("skipped chaos case", () => {});\n`,
    required: `${JSON.stringify(["unit", "contract", "acceptance", "chaos"])}\n`,
  });
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const calls: Call[] = [];
  const skipRun = run(skipped.repo, skipped.sha, ["--self-check", "--runner", runner], fakeExec(calls));
  const skipText = receiptOf(skipped.repo, skipped.sha);
  expect(skipRun.code).toBe(1);
  expect(skipText).toContain("required suite chaos executed 0 tests");
  expect(summary(skipText).find((row) => row.step === "test:chaos")?.status).toBe("fail");

  const counted = fixture();
  const countRun = run(counted.repo, counted.sha, ["--self-check", "--runner", runner, "--test-fault", "count-mismatch"], fakeExec(calls));
  expect(countRun.code).toBe(1);
  expect(receiptOf(counted.repo, counted.sha)).toContain("count mismatch");
}, 20_000);

it("kills a timed-out step and records timeout without dropping later steps", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const calls: Call[] = [];
  const result = run(repo, sha, ["--self-check", "--runner", runner, "--step-timeout-s", "5"], fakeExec(calls, (argv, opts) => {
    if (typeof opts.timeoutMs === "number" && opts.timeoutMs <= 5000 && argv.includes("tests/unit")) return { status: null, stdout: "", stderr: "", timedOut: true, signal: "SIGKILL" };
    return undefined;
  }));
  const text = receiptOf(repo, sha);
  expect(result.code).toBe(1);
  expect(text).toContain("timeout");
  expect(summary(text).find((row) => row.step === "test:contract")?.status).not.toMatch(/^not-run/);
  expect(calls.some((call) => call.argv[0] === "docker" && call.argv[1] === "kill")).toBe(true);
  expect(calls.some((call) => call.argv[0] === "docker" && call.argv[1] === "rm" && call.argv[2] === "-f")).toBe(true);
}, 20_000);

it("quarantines a receipt the scanner still hits and redacts the planted key", () => {
  const { repo, sha } = fixture();
  const runner = trustedRunner(repo);
  const result = run(repo, sha, ["--runner", runner, "--test-fault", "receipt-scan-hit"], fakeExec([]));
  expect(result.code).toBe(1);
  expect(existsSync(join(repo, "reports", "gate", sha))).toBe(false);
  const held = readdirSync(join(runner, "quarantine")).filter((name) => name.endsWith(".txt"));
  expect(held).toHaveLength(1);
  const text = readFileSync(join(runner, "quarantine", held[0] as string), "utf8");
  expect(text.trim().split("\n").at(-1)).toBe(`GATE FAIL ${sha} complete`);
  expect(text).not.toContain("sk-ant-scantrigger");
  expect(text).not.toContain("sk-ant-");
});

it("leaves postgres in place when cleanup of that container fails", () => {
  const { repo, sha } = fixture();
  const runner = trustedRunner(repo);
  const calls: Call[] = [];
  const result = run(repo, sha, ["--runner", runner, "--test-fault", "cleanup-postgres-fail"], fakeExec(calls));
  const text = receiptOf(repo, sha);
  expect(result.code).toBe(1);
  expect(text).toMatch(/cleanup failed: \S+/);
  expect(text.trim().split("\n").at(-1)).toBe(`GATE FAIL ${sha} complete`);
  const postgres = calls.find((call) => call.argv[1] === "run" && call.argv.includes(POSTGRES_IMAGE))?.argv;
  const name = postgres?.[postgres.indexOf("--name") + 1];
  expect(name).toBeTruthy();
  expect(calls.some((call) => call.argv[1] === "rm" && call.argv.includes(name as string))).toBe(false);
  expect(calls.some((call) => call.argv[1] === "rm")).toBe(true);
});

it("writes the runner copy and .done before the repository sbom", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  expect(() => run(repo, sha, ["--self-check", "--runner", runner, "--test-fault", "sigkill-before-repo-sbom"], fakeExec([]), {
    kill() {
      throw new Error("killed before repo sbom");
    },
  })).toThrow(/killed before repo sbom/);
  const runs = readdirSync(join(runner, "runs"));
  expect(runs.filter((name) => name.endsWith(".done"))).toHaveLength(1);
  expect(runs.filter((name) => name.endsWith(".txt"))).toHaveLength(1);
  expect(existsSync(join(repo, "reports", "gate", sha))).toBe(false);
});

it("shares one monotonic deadline across red-green roles and the secrets scan", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const calls: Call[] = [];
  const exec = fakeExec(calls, (argv) => {
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    return undefined;
  });
  // The point is shared monotonic budgeting, not a wall-clock 5s bound: a
  // loaded host must not turn fixture startup into a real step timeout.
  const result = run(repo, sha, ["--self-check", "--runner", runner, "--step-timeout-s", "60"], exec);
  expect(result.code, result.err).toBe(0);
  const roles = calls.filter((call) => call.argv.some((arg) => arg.includes("red-green-run.mjs")));
  expect(roles.length).toBeGreaterThanOrEqual(3);
  const first = roles[0]?.timeoutMs ?? 0;
  const second = roles[1]?.timeoutMs ?? 0;
  const third = roles[2]?.timeoutMs ?? 0;
  expect(first).toBeGreaterThan(0);
  expect(first).toBeLessThanOrEqual(60_000);
  expect(second).toBeLessThan(first);
  expect(third).toBeLessThan(second);
  const version = calls.find((call) => call.argv[0] === "gitleaks" && call.argv[1] === "version");
  expect(version?.timeoutMs ?? 99_999).toBeGreaterThan(0);
  expect(version?.timeoutMs ?? 99_999).toBeLessThanOrEqual(60_000);
});

it("ages resource metadata and does not reap a live run", () => {
  const first = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const aged = run(first.repo, first.sha, ["--self-check", "--runner", runner, "--test-fault", "backdate-resources"], fakeExec([]));
  expect(aged.code, aged.err).toBe(0);
  const runs = join(runner, "runs");
  const pidName = readdirSync(runs).find((name) => name.endsWith(".pid"));
  expect(pidName).toBeTruthy();
  const [pidText, birthText] = readFileSync(join(runs, pidName as string), "utf8").trim().split(/\s+/);
  expect(Number(pidText)).toBe(process.pid);
  const birthMs = Date.parse(birthText ?? "");
  expect(Math.abs(birthMs - (Date.now() - process.uptime() * 1000))).toBeLessThan(120_000);
  const liveId = (pidName as string).slice(0, -4);
  const ageText = readFileSync(join(runs, `${liveId}.resources-age`), "utf8").trim();
  expect(Date.now() - Date.parse(ageText)).toBeGreaterThan(2 * 60 * 60 * 1000);
  const second = fixture();
  const calls: Call[] = [];
  const kept = fakeExec(calls, (argv) => {
    if (argv[1] === "ps" || (argv[1] === "network" && argv[2] === "ls")) {
      return { status: 0, stdout: `liveid\t${liveId}\t2020-01-01T00:00:00.000Z\n`, stderr: "" };
    }
    return undefined;
  });
  const followed = run(second.repo, second.sha, ["--self-check", "--runner", runner], kept);
  expect(followed.code, followed.err).toBe(0);
  expect(receiptOf(second.repo, second.sha)).not.toContain(`reaped stale run ${liveId}`);
  expect(existsSync(join(runs, `${liveId}.pid`))).toBe(true);
  expect(calls.some((call) => call.argv.includes("liveid"))).toBe(false);
});

it("reaps a dead run and leaves a live pid alone", () => {
  const first = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const stale = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  mkdirSync(join(runner, "runs"), { recursive: true });
  writeFileSync(join(runner, "runs", `${stale}.pid`), `${dead.pid} 2020-01-01T00:00:00.000Z\n`);
  const calls: Call[] = [];
  const exec = fakeExec(calls, (argv) => {
    if (argv[1] === "ps" || (argv[1] === "network" && argv[2] === "ls")) {
      return { status: 0, stdout: `staleid\t${stale}\t2020-01-01T00:00:00.000Z\n`, stderr: "" };
    }
    return undefined;
  });
  const reaped = run(first.repo, first.sha, ["--self-check", "--runner", runner], exec);
  expect(receiptOf(first.repo, first.sha)).toContain(`reaped stale run ${stale}`);
  expect(reaped.code).toBe(0);
  expect(calls.some((call) => call.argv[1] === "rm" && call.argv.includes("staleid"))).toBe(true);

  const live = fixture();
  const liveId = "01BRZ3NDEKTSV4RRFFQ69G5FAV";
  const started = spawnSync("ps", ["-p", String(process.pid), "-o", "lstart="], { encoding: "utf8" });
  const parsed = Date.parse((started.stdout ?? "").trim());
  const startedMs = Number.isFinite(parsed) ? parsed : Date.now() - process.uptime() * 1000;
  writeFileSync(join(runner, "runs", `${liveId}.pid`), `${process.pid} ${new Date(startedMs).toISOString()}\n`);
  const second: Call[] = [];
  const kept = fakeExec(second, (argv) => {
    if (argv[1] === "ps" || (argv[1] === "network" && argv[2] === "ls")) {
      return { status: 0, stdout: `liveid\t${liveId}\t2020-01-01T00:00:00.000Z\n`, stderr: "" };
    }
    return undefined;
  });
  const secondRun = run(live.repo, live.sha, ["--self-check", "--runner", runner], kept);
  expect(secondRun.code).toBe(0);
  expect(receiptOf(live.repo, live.sha)).not.toContain(`reaped stale run ${liveId}`);
  expect(second.some((call) => call.argv.includes("liveid"))).toBe(false);
});

it("mounts a fresh tool install, not the runner tree", () => {
  const { repo, sha } = fixture();
  const runner = trustedRunner(repo);
  const calls: Call[] = [];
  run(repo, sha, ["--runner", runner], fakeExec(calls));
  const npmAt = calls.findIndex((call) => call.argv[0] === "docker" && call.argv.includes("ci") && call.argv.includes(NODE_IMAGE));
  const infoAt = calls.findIndex((call) => call.argv[0] === "docker" && call.argv[1] === "info");
  expect(npmAt).toBeGreaterThanOrEqual(0);
  expect(infoAt).toBeGreaterThan(npmAt);
  const license = calls.find((call) => call.argv.some((arg) => arg.includes("license-checker")));
  const mount = license?.argv.find((arg) => arg.endsWith(":/opt/gate-tools:ro"));
  expect(mount).toBeTruthy();
  expect(mount?.startsWith(join(runner, "gate/tools"))).toBe(false);
  expect(mount).toContain("c1-gate-tools-");
  if (process.platform === "darwin") {
    const fallback = process.env["TMPDIR"] || tmpdir();
    expect(mount?.startsWith(fallback) || mount?.startsWith(`/private${fallback}`)).toBe(true);
    expect(mount).not.toContain(join(homedir(), "Library", "Caches", "cimedic-gate"));
  }
});

it("accepts a bootstrap hash of an unpacked driver archive and then calls docker", () => {
  const { repo, sha } = bootstrapFixture();
  const driverDir = unpackedArchive();
  const hash = treeHashOf(driverDir);
  expect(hash).toMatch(/^[0-9a-f]{40}$/);
  const calls: Call[] = [];
  const result = run(repo, sha, ["--bootstrap-tree", hash as string, "--runner", trustedRunner(repo)], fakeExec(calls), { driverDir });
  expect(result.err).not.toContain("bootstrap driver not audited");
  expect(calls.some((call) => call.argv[0] === "docker" && call.argv[1] === "info")).toBe(true);
});

it("R1 rejects a resolved URL that only mentions the registry in the query", () => {
  const { repo, sha } = fixture({
    lock: `${JSON.stringify({
      packages: {
        "": {},
        "node_modules/zod": {
          resolved: "https://evil.example/pkg.tgz?note=https://registry.npmjs.org/",
          integrity: "sha512-abc",
        },
      },
    })}\n`,
  });
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  const result = run(repo, sha, ["--self-check", "--runner", runner], fakeExec([]));
  const text = receiptOf(repo, sha);
  expect(result.code, text).toBe(1);
  expect(text).toMatch(/untrusted resolved url/);
});

it("R1 installs gate tools inside the pinned image", () => {
  const { repo, sha } = fixture();
  const runner = trustedRunner(repo);
  const calls: Call[] = [];
  const result = run(repo, sha, ["--runner", runner], fakeExec(calls, (argv) => {
    if (argv[0] === "docker" && argv.includes("ci")) return { status: 1, stdout: "", stderr: "tools ci failed" };
    return undefined;
  }));
  expect(result.err).toContain("gate tools unverified");
  const install = calls.find((call) => call.argv.includes("ci"));
  expect(install?.argv[0]).toBe("docker");
  expect(install?.argv).toContain(NODE_IMAGE);
  expect(calls.some((call) => call.argv[0] === "npm")).toBe(false);
});

it("R1 does not PASS when a step container removal fails", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const result = run(repo, sha, ["--self-check", "--runner", runner], fakeExec([], (argv) => {
    if (argv[0] === "docker" && argv[1] === "rm" && argv.some((arg) => /^c1-/.test(arg))) {
      return { status: 1, stdout: "", stderr: "rm failed" };
    }
    return undefined;
  }));
  const text = receiptOf(repo, sha);
  expect(result.code, text).toBe(1);
  expect(text).toMatch(/cleanup failed:/);
  expect(text).not.toMatch(/GATE PASS/);
});

it("R1 quarantines a receipt when the scanner returns a hit", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const result = run(repo, sha, ["--self-check", "--runner", runner], fakeExec([], (argv) => {
    if (argv[0] === "gitleaks" && argv.includes("--no-git")) {
      const source = argv[argv.indexOf("--source") + 1] ?? "";
      try {
        if (statSync(source).isDirectory()) return undefined;
      } catch { /* a receipt file is the late scan */ }
      return { status: 1, stdout: "leak\n", stderr: "" };
    }
    return undefined;
  }));
  expect(result.code).toBe(1);
  expect(existsSync(join(repo, "reports", "gate", sha))).toBe(false);
});

it("R1 fails deps when the licence report names a non-allowlisted SPDX id", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const result = run(repo, sha, ["--self-check", "--runner", runner], fakeExec([], (argv) => {
    if (argv.some((arg) => arg.includes("license-checker"))) {
      return { status: 0, stdout: `${JSON.stringify({ "leftpad@1.0.0": { licenses: "GPL-3.0-only" } })}\n`, stderr: "" };
    }
    return undefined;
  }));
  const text = receiptOf(repo, sha);
  expect(result.code, text).toBe(1);
  expect(text).toContain("GPL-3.0-only");
  expect(summary(text).find((row) => row.step === "deps")?.status).toBe("fail");
});

it("R1 does not publish a receipt through a reports symlink", () => {
  const outside = join(scratch(), "outside");
  mkdirSync(outside);
  const { repo } = fixture();
  symlinkSync(outside, join(repo, "reports"));
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "reports link"]);
  const sha = git(repo, ["rev-parse", "HEAD"]);
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const result = run(repo, sha, ["--self-check", "--runner", runner], fakeExec([]));
  const leaked = readdirSync(outside, { recursive: true }).map(String);
  expect(leaked.some((name) => name.endsWith(".txt")), leaked.join(",")).toBe(false);
  expect(result.code).toBe(1);
});

it("R1 passes the trusted baseline into the schema step", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  const calls: Call[] = [];
  run(repo, sha, ["--self-check", "--runner", runner], fakeExec(calls));
  const schema = calls.find((call) => call.argv.includes("schema") && call.argv.includes("--sha"));
  expect(schema?.argv).toContain("--base");
});

it("R2 does not treat a docker daemon error as a removed container", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const result = run(repo, sha, ["--self-check", "--runner", runner], fakeExec([], (argv) => {
    if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" };
    return undefined;
  }));
  const text = receiptOf(repo, sha);
  expect(result.code, text).toBe(1);
  expect(text).toMatch(/cleanup failed:/);
  expect(text).not.toMatch(/GATE PASS/);
});

it("R2 stops later candidate steps when a timed-out container is still there", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const result = run(repo, sha, ["--self-check", "--runner", runner], fakeExec([], (argv) => {
    if (argv[0] === "docker" && argv[1] === "run" && argv.includes("eslint")) {
      return { status: null, timedOut: true, stdout: "", stderr: "" };
    }
    if (argv[0] === "docker" && (argv[1] === "kill" || argv[1] === "rm")) {
      return { status: 1, stdout: "", stderr: "still running" };
    }
    return undefined;
  }));
  const text = receiptOf(repo, sha);
  expect(result.code, text).toBe(1);
  expect(text).toContain("isolation held:");
  expect(summary(text).find((row) => row.step === "test:unit")?.status).toBe("not-run(isolation-held)");
});

it("R2 quarantines a published sbom that contains a secret", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const result = run(repo, sha, ["--self-check", "--runner", runner], fakeExec([], (argv) => {
    const at = argv.indexOf("--output-file");
    if (at >= 0 && argv[at + 1]) {
      writeFileSync(argv[at + 1] as string, `${JSON.stringify({
        bomFormat: "CycloneDX",
        specVersion: "1.5",
        components: [{ name: "zod", description: `sk-ant-${"Q".repeat(20)}` }],
      })}\n`);
      return { status: 0, stdout: "", stderr: "" };
    }
    return undefined;
  }));
  expect(result.code).toBe(1);
  expect(existsSync(join(repo, "reports", "gate", sha))).toBe(false);
});

it("R2 masks the candidate npmrc from outside the project", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const calls: Call[] = [];
  run(repo, sha, ["--self-check", "--runner", runner], fakeExec(calls));
  const prepare = calls.find((call) => call.argv.includes("ci") && call.argv.includes("npm"));
  expectDistinctNpmConfigs(prepare?.argv);
});

it("R2 labels the tools container and skips install when the candidate lock drifts", () => {
  const { repo, sha } = fixture();
  const calls: Call[] = [];
  run(repo, sha, ["--runner", trustedRunner(repo)], fakeExec(calls));
  const ci = calls.find((call) => call.argv.includes("ci") && call.argv.includes(NODE_IMAGE));
  expect(ci?.argv.some((arg) => arg.startsWith("cimedic-gate-run="))).toBe(true);
  expectDistinctNpmConfigs(ci?.argv);

  const drifted = fixture();
  const pkg = JSON.parse(readFileSync(join(drifted.repo, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
  pkg.dependencies = { ...pkg.dependencies, "left-pad": "1.3.0" };
  writeFileSync(join(drifted.repo, "package.json"), JSON.stringify(pkg, null, 2));
  git(drifted.repo, ["add", "-A"]);
  git(drifted.repo, ["commit", "--quiet", "-m", "drift"]);
  const driftedSha = git(drifted.repo, ["rev-parse", "HEAD"]);
  const driftCalls: Call[] = [];
  const result = run(drifted.repo, driftedSha, ["--runner", trustedRunner(drifted.repo)], fakeExec(driftCalls));
  expect(driftCalls.some((call) => call.argv[0] === "docker" && call.argv[1] === "run")).toBe(false);
  const text = receiptOf(drifted.repo, driftedSha);
  expect(result.code, text).toBe(1);
  expect(text).toContain("not-run(prepare-failed)");
});

it("R2 fails the run when the tools container cannot be removed", () => {
  const { repo, sha } = fixture();
  const result = run(repo, sha, ["--runner", trustedRunner(repo)], fakeExec([], (argv) => {
    if (argv[0] === "docker" && argv[1] === "rm" && argv.some((arg) => arg.startsWith("c1-tools-"))) {
      return { status: 1, stdout: "", stderr: "rm failed" };
    }
    return undefined;
  }));
  const text = receiptOf(repo, sha);
  expect(result.code, text).toBe(1);
  expect(text).toMatch(/tools cleanup failed/);
  expect(text).not.toMatch(/GATE PASS/);
});

it("R2 does not follow a symlinked suite report", () => {
  const outside = join(scratch(), "outside-report.json");
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const result = run(repo, sha, ["--self-check", "--runner", runner], fakeExec([], (argv) => {
    if (!argv.includes("vitest") || !argv.includes("tests/unit")) return undefined;
    const file = evidenceFile(argv);
    const mount = argv.find((arg, index) => argv[index - 1] === "-v" && arg.endsWith(":/work"));
    const clone = mount?.slice(0, -":/work".length) ?? "";
    const rels = clone ? readdirSync(join(clone, "tests/unit")).filter((name) => name.endsWith(".ts")) : [];
    writeFileSync(outside, `${JSON.stringify({
      success: true,
      numTotalTests: rels.length,
      numPassedTests: rels.length,
      numFailedTests: 0,
      numPendingTests: 0,
      numTodoTests: 0,
      testResults: rels.map((rel) => ({
        name: join(clone, "tests/unit", rel),
        assertionResults: [{ status: "passed", title: "OUTSIDE-REPORT-SENTINEL", fullName: "OUTSIDE-REPORT-SENTINEL" }],
      })),
    })}\n`);
    if (!file) return { status: 0, stdout: "", stderr: "" };
    symlinkSync(outside, file);
    return { status: 0, stdout: "", stderr: "" };
  }));
  const text = receiptOf(repo, sha);
  expect(text, text).not.toContain("OUTSIDE-REPORT-SENTINEL");
  expect(summary(text).find((row) => row.step === "test:unit")?.status).toBe("fail");
  expect(result.code).toBe(1);
});

it("R2 reaps a reused pid whose start time does not match the record", () => {
  const first = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const stale = "01CRZ3NDEKTSV4RRFFQ69G5FAV";
  mkdirSync(join(runner, "runs"), { recursive: true });
  writeFileSync(join(runner, "runs", `${stale}.pid`), `${process.pid} 2020-01-01T00:00:00.000Z\n`);
  const calls: Call[] = [];
  const exec = fakeExec(calls, (argv) => {
    if (argv[1] === "ps" || (argv[1] === "network" && argv[2] === "ls")) {
      return { status: 0, stdout: `reused\t${stale}\t2020-01-01T00:00:00.000Z\n`, stderr: "" };
    }
    return undefined;
  });
  const reaped = run(first.repo, first.sha, ["--self-check", "--runner", runner], exec);
  expect(reaped.code, receiptOf(first.repo, first.sha)).toBe(0);
  expect(receiptOf(first.repo, first.sha)).toContain(`reaped stale run ${stale}`);
});

it("R3 writes the process birth time before the first docker call", () => {
  const { repo, sha } = fixture();
  const runner = trustedRunner(repo);
  let recorded = "";
  run(repo, sha, ["--runner", runner], fakeExec([], (argv) => {
    if (recorded === "" && argv[0] === "docker") {
      const pidName = readdirSync(join(runner, "runs")).find((name) => name.endsWith(".pid"));
      expect(pidName).toBeTruthy();
      recorded = readFileSync(join(runner, "runs", pidName as string), "utf8");
    }
    return undefined;
  }));
  const iso = recorded.trim().split(/\s+/).slice(1).join(" ");
  const birth = Date.now() - process.uptime() * 1000;
  expect(Math.abs(Date.parse(iso) - birth)).toBeLessThan(5_000);
});

it("R3 holds later candidate steps when the tools container cannot be removed", () => {
  const { repo, sha } = fixture();
  const result = run(repo, sha, ["--runner", trustedRunner(repo)], fakeExec([], (argv) => {
    if (argv[0] === "docker" && argv[1] === "rm" && argv.some((arg) => arg.startsWith("c1-tools-"))) {
      return { status: 1, stdout: "", stderr: "rm failed" };
    }
    return undefined;
  }));
  const text = receiptOf(repo, sha);
  expect(result.code, text).toBe(1);
  expect(text).toMatch(/tools cleanup failed/);
  expect(summary(text).find((row) => row.step === "lint")?.status).toBe("not-run(isolation-held)");
});

it("R3 rejects npm-shrinkwrap.json before prepare publishes a pass", () => {
  const { repo } = fixture();
  writeFileSync(join(repo, "npm-shrinkwrap.json"), "{}\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "-m", "shrinkwrap"]);
  const sha = git(repo, ["rev-parse", "HEAD"]);
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const result = run(repo, sha, ["--self-check", "--runner", runner], fakeExec([]));
  const text = receiptOf(repo, sha);
  expect(result.code, text).toBe(1);
  expect(text).toContain("npm-shrinkwrap.json");
  expect(text).toContain("not-run(prepare-failed)");
});

it("R3 inspects the local image before the bootstrap tool install", () => {
  const { repo, sha } = bootstrapFixture();
  const driverDir = unpackedArchive();
  const hash = treeHashOf(driverDir);
  const calls: Call[] = [];
  run(repo, sha, ["--bootstrap-tree", hash as string, "--runner", trustedRunner(repo)], fakeExec(calls), { driverDir });
  const inspectAt = calls.findIndex((call) => call.argv[1] === "image" && call.argv[2] === "inspect");
  const ciAt = calls.findIndex((call) => call.argv.includes("ci") && call.argv.some((arg) => arg.startsWith("c1-tools-")));
  expect(inspectAt).toBeGreaterThanOrEqual(0);
  expect(ciAt).toBeGreaterThan(inspectAt);
});

it("R3 does not trust a bootstrap hash of a stand-in driver directory", () => {
  const { repo, sha } = fixture();
  const driverDir = join(scratch(), "driver");
  mkdirSync(driverDir);
  writeFileSync(join(driverDir, "index.mjs"), "export {}\n");
  const hash = treeHashOf(driverDir);
  const calls: Call[] = [];
  const result = run(repo, sha, ["--bootstrap-tree", hash as string, "--runner", trustedRunner(repo)], fakeExec(calls), { driverDir });
  expect(result.code).toBe(1);
  expect(result.err).toContain("bootstrap driver not audited");
  expect(calls.some((call) => call.argv[0] === "docker")).toBe(false);
});

it("R3 verifies the scanner version and pins image pulls", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const calls: Call[] = [];
  run(repo, sha, ["--self-check", "--runner", runner], fakeExec(calls));
  expect(calls.some((call) => call.argv[0] === "gitleaks" && call.argv[1] === "version")).toBe(true);
  const eslint = calls.find((call) => call.argv.includes("eslint"));
  expect(eslint?.argv).toEqual(expect.arrayContaining(["--pull", "never"]));
  const prepare = calls.find((call) => call.argv.includes("ci") && call.argv.includes("npm"));
  expect(prepare?.argv).toEqual(expect.arrayContaining(["--pull", "never"]));
});

it("ignores a test file planted in the clone after the commit", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const result = run(repo, sha, ["--self-check", "--runner", runner], fakeExec([], (argv) => {
    if (argv.includes("npm") && argv.includes("ci")) {
      const mounted = argv.find((arg, index) => argv[index - 1] === "-v" && arg.endsWith(":/work"));
      const clone = mounted ? mounted.slice(0, mounted.lastIndexOf(":/work")) : "";
      if (clone) writeFileSync(join(clone, "tests/unit/mutated.test.ts"), "import { it } from \"vitest\";\nit(\"mutated\", () => {});\n");
    }
    return undefined;
  }));
  const text = receiptOf(repo, sha);
  expect(result.code, text).toBe(1);
  expect(text).toContain("collected set differs from driver listing");
});

it("bounds post-timeout removal and accepts a container kill already removed", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const calls: Call[] = [];
  const result = run(repo, sha, ["--self-check", "--runner", runner, "--step-timeout-s", "15"], fakeExec(calls, (argv) => {
    if (argv[0] === "docker" && argv[1] === "run" && argv.includes("tests/unit")) {
      return { status: null, stdout: "", stderr: "", timedOut: true, signal: "SIGKILL" };
    }
    if (argv[0] === "docker" && argv[1] === "kill") return { status: 0, stdout: "", stderr: "" };
    if (argv[0] === "docker" && argv[1] === "rm") return { status: 1, stdout: "", stderr: "Error: No such container: gone" };
    return undefined;
  }));
  const text = receiptOf(repo, sha);
  // The first timed-out container is test:unit; later red-green role removals
  // belong to their own step budget.
  const killAt = calls.findIndex((call) => call.argv[1] === "kill");
  const rmAt = calls.findIndex((call, index) => index > killAt && call.argv[1] === "rm");
  const inspectAt = calls.findIndex((call, index) => index > rmAt && call.argv[1] === "inspect");
  for (const index of [killAt, rmAt, inspectAt]) {
    expect(calls[index]?.timeoutMs ?? 0).toBeGreaterThan(0);
    expect(calls[index]?.timeoutMs ?? 99_999).toBeLessThanOrEqual(15_000);
  }
  expect(text).not.toContain("isolation held:");
  expect(summary(text).find((row) => row.step === "test:contract")?.status).not.toMatch(/^not-run/);
  expect(result.code, text).toBe(1);
});

it("does not let host git config run during the checkout", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  const root = scratch();
  const marker = join(root, "marker");
  const hook = join(root, "fsmonitor");
  writeFileSync(hook, `#!/bin/sh\nprintf x > ${JSON.stringify(marker)}\n`);
  chmodSync(hook, 0o755);
  const previous = {
    count: process.env["GIT_CONFIG_COUNT"],
    key: process.env["GIT_CONFIG_KEY_0"],
    value: process.env["GIT_CONFIG_VALUE_0"],
  };
  process.env["GIT_CONFIG_COUNT"] = "1";
  process.env["GIT_CONFIG_KEY_0"] = "core.fsmonitor";
  process.env["GIT_CONFIG_VALUE_0"] = hook;
  try {
    run(repo, sha, ["--self-check", "--runner", runner], fakeExec([]));
    expect(existsSync(marker)).toBe(false);
  } finally {
    if (previous.count === undefined) delete process.env["GIT_CONFIG_COUNT"];
    else process.env["GIT_CONFIG_COUNT"] = previous.count;
    if (previous.key === undefined) delete process.env["GIT_CONFIG_KEY_0"];
    else process.env["GIT_CONFIG_KEY_0"] = previous.key;
    if (previous.value === undefined) delete process.env["GIT_CONFIG_VALUE_0"];
    else process.env["GIT_CONFIG_VALUE_0"] = previous.value;
  }
});

/** Old-style all-green role report with no fresh S case (N = 0). */
function writeFlatRoleReport(argv: string[]): void {
  const work = argv.find((arg) => arg.endsWith(":/work:ro"));
  const file = evidenceFile(argv);
  if (!file || !work) return;
  const files = walkAcceptance(work.slice(0, -":/work:ro".length));
  mkdirSync(dirname(file), { recursive: true });
  writeGateReport(argv, file, {
    success: true,
    numTotalTests: files.length,
    numPassedTests: files.length,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: files.map((rel) => ({
      name: rel,
      status: "passed",
      assertionResults: [{ ancestorTitles: [], title: "ok", fullName: "ok", status: "passed", failureMessages: [] }],
    })),
  });
}

it("R19-07 runs prepareTools with the runner UID so Linux can write /work", () => {
  const { repo, sha } = fixture();
  const runner = trustedRunner(repo);
  const calls: Call[] = [];
  run(repo, sha, ["--runner", runner], fakeExec(calls));
  const install = calls.find((call) => call.argv[0] === "docker" && call.argv.includes("ci") && call.argv.some((arg) => arg.startsWith("c1-tools-")));
  expect(install, "prepareTools did not run").toBeTruthy();
  expect(install?.argv).toEqual(expect.arrayContaining(["--user", `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`, "HOME=/tmp"]));
  expect(install?.argv.some((arg) => arg.endsWith(":/work"))).toBe(true);
});

it("R19-08 confirms a timed-out test container is gone and starts the next step", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const calls: Call[] = [];
  const result = run(repo, sha, ["--self-check", "--runner", runner, "--step-timeout-s", "5"], fakeExec(calls, (argv, opts) => {
    if (argv[0] === "docker" && argv[1] === "run" && argv.includes("tests/unit")) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4_500);
      return { status: null, stdout: "", stderr: "", timedOut: true, signal: "SIGKILL" };
    }
    if (argv[0] === "docker" && argv[1] === "kill" && argv.some((arg) => arg.includes("-test-unit"))) {
      // A hung kill spends its whole slice. The old code gave it the entire
      // remaining step budget, so rm and inspect never happened.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(opts.timeoutMs ?? 0, 5_000));
      return { status: null, stdout: "", stderr: "", timedOut: true };
    }
    if (argv[0] === "docker" && argv[1] === "rm") return { status: 0, stdout: "", stderr: "" };
    if (argv[0] === "docker" && argv[1] === "inspect" && argv.some((arg) => arg.includes("-test-unit"))) {
      return { status: 1, stdout: "", stderr: "Error: No such object" };
    }
    return undefined;
  }));
  const text = receiptOf(repo, sha);
  const name = calls.find((call) => call.argv[1] === "run" && call.argv.includes("tests/unit"))?.argv;
  const container = name?.[name.indexOf("--name") + 1] ?? "";
  const killAt = calls.findIndex((call) => call.argv[1] === "kill" && call.argv.includes(container));
  const rmAt = calls.findIndex((call, index) => index > killAt && call.argv[1] === "rm" && call.argv.includes(container));
  const inspectAt = calls.findIndex((call, index) => index > rmAt && call.argv[1] === "inspect" && call.argv.includes(container));
  expect(killAt).toBeGreaterThanOrEqual(0);
  expect(rmAt).toBeGreaterThan(killAt);
  expect(inspectAt).toBeGreaterThan(rmAt);
  for (const index of [killAt, rmAt, inspectAt]) {
    expect(calls[index]?.timeoutMs ?? 0).toBeGreaterThan(0);
    expect(calls[index]?.timeoutMs ?? 99_999).toBeLessThanOrEqual(15_000);
  }
  expect(calls.some((call) => call.argv[1] === "run" && call.argv.includes("tests/contract")), "the next candidate step did not start").toBe(true);
  expect(summary(text).find((row) => row.step === "test:contract")?.status).not.toMatch(/^not-run/);
  expect(result.code, text).toBe(1);
}, 30_000);

it("R19-09 refuses a self-check with no new acceptance case instead of rewriting it", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const calls: Call[] = [];
  const result = run(repo, sha, ["--self-check", "--runner", runner], fakeExec(calls, (argv) => {
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      writeFlatRoleReport(argv);
      return { status: 0, stdout: "", stderr: "" };
    }
    return undefined;
  }));
  const text = receiptOf(repo, sha);
  expect(result.code, text).toBe(1);
  expect(text).toContain("acceptance set empty");
  expect(text).toContain("red-green fail");
  expect(text).not.toMatch(/^GATE PASS /m);
}, 30_000);

it("R19-08 confirms a hung red-green role is gone and starts sbom", () => {
  const { repo, sha } = fixture();
  const runner = join(scratch(), "runner");
  mkdirSync(runner);
  withTools(runner);
  const calls: Call[] = [];
  let firstRole = true;
  const result = run(repo, sha, ["--self-check", "--runner", runner, "--step-timeout-s", "30"], fakeExec(calls, (argv) => {
    if (!argv.some((arg) => arg.includes("red-green-run.mjs"))) return undefined;
    if (firstRole) {
      firstRole = false;
      return { status: null, stdout: "", stderr: "", timedOut: true, signal: "SIGKILL" };
    }
    return { status: writeRoleReport(argv), stdout: "", stderr: "" };
  }));
  const text = receiptOf(repo, sha);
  const role = calls.find((call) => call.argv.some((arg) => arg.includes("red-green-run.mjs")))?.argv ?? [];
  const container = role[role.indexOf("--name") + 1] ?? "";
  expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(container))).toBe(true);
  expect(calls.some((call) => call.argv[1] === "rm" && call.argv.includes(container))).toBe(true);
  expect(calls.some((call) => call.argv[1] === "inspect" && call.argv.includes(container))).toBe(true);
  expect(calls.some((call) => call.argv.some((arg) => arg.includes("cyclonedx-npm"))), "sbom did not start after the hang").toBe(true);
  expect(summary(text).find((row) => row.step === "sbom")?.status).not.toMatch(/^not-run/);
  expect(result.code, text).toBe(1);
}, 30_000);
