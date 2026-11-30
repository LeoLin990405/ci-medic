// R12-05: locked S excludes MODE: external before offline red-green,
// a forged passing report is not evidence, and self-check refuses a formal runner.
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";

// A loaded host starts many isolated gate fixtures at once; the default 5s
// per-test budget is not a security bound.
vi.setConfig({ testTimeout: 30_000 });
import { executeGate } from "../../../gate/driver/execute.mjs";
import { git } from "../../helpers/proc.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { plantLiveDriver, plantRunnerVitest } from "./plant-driver.js";
import { evidenceFile, writeGateReport } from "./signed-report.js";

const tmp = useTmpDirs();
const OFFLINE = "C1-EXT-OFFLINE";
const LIVE = "C1-EXT-LIVE";

function put(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

function commitAll(repo: string, message: string): string {
  git(repo, "add", "-A");
  const dirty = git(repo, "status", "--porcelain");
  if (dirty) git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

function seed(repo: string): void {
  git(repo, "init", "--quiet", "-b", "main");
  plantLiveDriver(repo);
  put(repo, "gate/tools/package.json", `${JSON.stringify({ name: "gate-tools", private: true })}\n`);
  put(repo, "gate/tools/package-lock.json", `${JSON.stringify({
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
  })}\n`);
  put(repo, "package.json", `${JSON.stringify({ name: "fixture", private: true, version: "1.0.0" })}\n`);
  put(repo, "package-lock.json", `${JSON.stringify({
    name: "fixture",
    lockfileVersion: 3,
    packages: { "": { name: "fixture" } },
  })}\n`);
  put(repo, "tsconfig.json", `${JSON.stringify({ compilerOptions: { strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true } })}\n`);
  put(repo, "docs/GLOSSARY.md", "# G\n\n## 2. Events\n\n## 3. Stops\n\n## 4. Checks\n\n## 4b. Detectors\n");
  put(repo, "contracts/enums.schema.json", `${JSON.stringify({ $defs: { stop_reason: { enum: [] }, check_id: { enum: [] }, guard_detector: { enum: [] } } })}\n`);
  put(repo, "contracts/events/keep.txt", "keep\n");
  put(repo, "gate/required-suites.json", `${JSON.stringify(["unit"])}\n`);
  put(repo, "tests/unit/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(1));\n");
}

function spec(name: string): string {
  return [`#### Scenario: ${name}`, "", "MODE: external", ""].join("\n");
}

function gate(repo: string, sha: string, runner: string, exec: (argv: string[]) => { status: number | null; stdout: string; stderr: string }) {
  const err = { text: "" };
  const result = executeGate(repo, sha, ["--runner", runner], {
    exec,
    stdout: { write() { /* receipt is the evidence */ } },
    stderr: { write(chunk: string) { err.text += chunk; } },
  }) as { code: number; stderr: string };
  return { ...result, err: err.text };
}

function receiptOf(repo: string, sha: string): string {
  const dir = join(repo, "reports", "gate", sha);
  if (!existsSync(dir)) return "";
  const name = readdirSync(dir).find((file) => file.endsWith(".txt"));
  return name ? readFileSync(join(dir, name), "utf8") : "";
}

function patternOf(argv: string[]): string {
  const index = argv.indexOf("--testNamePattern");
  return index >= 0 ? (argv[index + 1] ?? "") : "";
}

function baseExec(argv: string[]) {
  if (argv[0] === "gitleaks" && argv[1] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
  if (argv[0] === "gitleaks") {
    const reportAt = argv.indexOf("--report-path");
    if (reportAt >= 0 && argv[reportAt + 1]) writeFileSync(argv[reportAt + 1] as string, "[]\n");
    return { status: 0, stdout: "", stderr: "" };
  }
  if (argv[0] === "docker" && argv[1] === "image") return { status: 0, stdout: "sha256:local\n", stderr: "" };
  if (argv[0] === "docker" && argv[1] === "inspect") return { status: 1, stdout: "", stderr: "Error: No such object" };
  return { status: 0, stdout: "", stderr: "" };
}

function passingSuite(argv: string[]) {
  const file = evidenceFile(argv);
  const suite = argv.find((arg) => /^tests\/(unit|contract|acceptance|scenario|chaos)$/.test(arg))?.split("/")[1];
  const mount = argv.find((arg, index) => argv[index - 1] === "-v" && (arg.endsWith(":/work") || arg.endsWith(":/work:ro")));
  const clone = mount ? mount.slice(0, mount.lastIndexOf(":/work")) : "";
  if (!file || !suite || !clone || !existsSync(join(clone, "tests", suite))) return;
  const files = readdirSync(join(clone, "tests", suite)).filter((name) => name.endsWith(".test.ts"));
  writeGateReport(argv, file, {
    success: true,
    numTotalTests: files.length,
    numPassedTests: files.length,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: files.map((name) => ({
      name: `tests/${suite}/${name}`,
      assertionResults: [{ status: "passed", title: "ok", fullName: "ok", ancestorTitles: [], failureMessages: [] }],
    })),
  });
}

function roleRows(host: string, excludesOffline: boolean): Array<{ file: string; title: string; status: string; failure?: string }> {
  if (!host) return [];
  const out: Array<{ file: string; title: string; status: string; failure?: string }> = [];
  for (const rel of walkAcceptance(host)) {
    if (rel.endsWith("fresh.test.ts")) out.push({ file: rel, title: "fresh case", status: "passed" });
    else if (rel.endsWith("ext.test.ts")) {
      out.push({
        file: rel,
        title: `Scenario: ${OFFLINE}`,
        status: excludesOffline ? "passed" : "failed",
        failure: excludesOffline ? "" : "expected offline",
      });
    } else out.push({ file: rel, title: "kept", status: "passed" });
  }
  return out;
}

function walkAcceptance(root: string): string[] {
  const dir = join(root, "tests", "acceptance");
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (current: string, rel: string) => {
    for (const name of readdirSync(current)) {
      const abs = join(current, name);
      const next = rel ? `${rel}/${name}` : name;
      if (name.endsWith(".test.ts")) out.push(`tests/acceptance/${next}`);
      else if (!name.includes(".")) walk(abs, next);
    }
  };
  walk(dir, "");
  return out.sort();
}

function roleBody(rows: Array<{ file: string; title: string; status: string; failure?: string }>) {
  const passed = rows.filter((row) => row.status === "passed").length;
  const failed = rows.filter((row) => row.status === "failed").length;
  return {
    success: failed === 0,
    numTotalTests: rows.length,
    numPassedTests: passed,
    numFailedTests: failed,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: rows.map((row) => ({
      name: row.file,
      status: row.status,
      assertionResults: [{
        ancestorTitles: [],
        title: row.title,
        fullName: row.title,
        status: row.status,
        failureMessages: row.failure ? [row.failure] : [],
      }],
    })),
  };
}

it("excludes the locked external scenario before offline red-green when HEAD is not S", () => {
  const origin = tmp("r12-lock-origin");
  seed(origin);
  put(origin, "tests/acceptance/keep.test.ts", "import { expect, it } from \"vitest\";\nit(\"kept\", () => expect(1).toBe(1));\n");
  commitAll(origin, "base");
  const candidate = tmp("r12-lock-candidate");
  git(origin, "clone", "--quiet", origin, candidate);
  put(candidate, "tests/acceptance/fresh.test.ts", "import { expect, it } from \"vitest\";\nit(\"fresh case\", () => expect(1).toBe(1));\n");
  put(candidate, "tests/acceptance/ext.test.ts", `import { expect, it } from "vitest";\nit("Scenario: ${OFFLINE}", () => expect(1).toBe(1));\n`);
  put(candidate, "docs/changes/c1-ext/specs/ext.md", spec(OFFLINE));
  const sha = commitAll(candidate, "s");
  put(candidate, "docs/changes/c1-ext/specs/ext.md", spec(LIVE));
  const head = commitAll(candidate, "head");
  expect(head).not.toBe(sha);
  expect(readFileSync(join(candidate, "docs/changes/c1-ext/specs/ext.md"), "utf8")).toContain(LIVE);
  expect(readFileSync(join(candidate, "docs/changes/c1-ext/specs/ext.md"), "utf8")).not.toContain(OFFLINE);
  const runner = tmp("r12-lock-runner");
  // The trusted main stays at the fork so the frozen merge-base is not S itself;
  // the point of the test is the locked-S spec read, not a contained baseline.
  git(origin, "clone", "--quiet", origin, runner);
  plantLiveDriver(runner);
  plantRunnerVitest(runner);
  commitAll(runner, "runner");
  const launches: string[][] = [];
  const ran = gate(candidate, sha, runner, (argv) => {
    if (argv.includes("vitest") || argv.some((arg) => arg.includes("vitest.mjs"))) passingSuite(argv);
    if (argv.some((arg) => arg.includes("red-green-run.mjs"))) {
      launches.push([...argv]);
      const name = argv[3] ?? "";
      const file = evidenceFile(argv);
      const pattern = patternOf(argv);
      const excludesOffline = pattern !== "" && !new RegExp(pattern).test(`Scenario: ${OFFLINE}`);
      // The role's own checkout decides the collected set, so the case does not
      // depend on which commit the driver picked as the red-green base.
      const work = argv.find((arg) => arg.endsWith(":/work:ro"));
      const host = work ? work.slice(0, -":/work:ro".length) : "";
      const rows = roleRows(host, excludesOffline);
      if (file) {
        const body = name.includes("-rg-r")
          ? roleBody(rows.map((row) => (row.title === "fresh case" ? { ...row, status: "failed", failure: "expected 1 to be 2" } : row)))
          : roleBody(rows);
        writeGateReport(argv, file, body);
      }
      if (name.includes("-rg-r")) return { status: 1, stdout: "", stderr: "" };
    }
    return baseExec(argv);
  });
  const text = `${ran.err}\n${receiptOf(candidate, sha)}`;
  expect(launches.length, text).toBeGreaterThanOrEqual(3);
  for (const argv of launches) {
    const pattern = patternOf(argv);
    expect(pattern, text).not.toBe("");
    const matcher = new RegExp(pattern);
    expect(matcher.test(`Scenario: ${OFFLINE}`), pattern).toBe(false);
    expect(matcher.test(`Scenario: ${LIVE}`), pattern).toBe(true);
  }
  expect(text).toContain("red-green pass");
  expect(text).not.toContain("head: not all passed");
}, 45_000);

it("rejects a forged passing report and prefers the runner vitest tree", () => {
  const origin = tmp("r12-forge-origin");
  seed(origin);
  commitAll(origin, "base");
  const candidate = tmp("r12-forge-candidate");
  const runner = tmp("r12-forge-runner");
  git(origin, "clone", "--quiet", origin, candidate);
  git(origin, "clone", "--quiet", origin, runner);
  put(candidate, "tests/unit/ok.test.ts", "import { expect, it } from \"vitest\";\nit(\"ok\", () => expect(1).toBe(2));\n");
  const sha = commitAll(candidate, "candidate");
  plantLiveDriver(runner);
  commitAll(runner, "runner");
  plantRunnerVitest(runner);
  const calls: string[][] = [];
  const ran = gate(candidate, sha, runner, (argv) => {
    calls.push([...argv]);
    if (argv.includes("tests/unit")) {
      const file = evidenceFile(argv);
      const mount = argv.find((arg, index) => argv[index - 1] === "-v" && arg.endsWith(":/work:ro"));
      const clone = mount ? mount.slice(0, -":/work:ro".length) : "";
      const listed = clone && existsSync(join(clone, "tests/unit"))
        ? readdirSync(join(clone, "tests/unit")).filter((name) => name.endsWith(".test.ts"))
        : ["ok.test.ts"];
      if (file) {
        writeFileSync(file, JSON.stringify({
          success: true,
          numTotalTests: listed.length,
          numPassedTests: listed.length,
          numFailedTests: 0,
          numPendingTests: 0,
          numTodoTests: 0,
          testResults: listed.map((name) => ({
            name: `tests/unit/${name}`,
            assertionResults: [{ status: "passed", title: "ok", fullName: "ok", ancestorTitles: [], failureMessages: [] }],
          })),
        }));
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    if (argv.includes("vitest") || argv.some((arg) => arg.includes("vitest.mjs"))) passingSuite(argv);
    return baseExec(argv);
  });
  const text = `${ran.err}\n${receiptOf(candidate, sha)}`;
  const unit = calls.find((argv) => argv.includes("tests/unit"));
  expect(unit, text).toBeTruthy();
  expect(unit?.some((arg) => arg.endsWith(":/opt/gate-runner-modules:ro"))).toBe(true);
  expect(unit?.some((arg) => arg.includes("/opt/gate-runner-modules/"))).toBe(true);
  expect(unit?.some((arg) => arg === "/work/node_modules" || arg.endsWith(":/work/node_modules"))).toBe(false);
  const child = unit?.slice(unit.indexOf("--") + 1) ?? [];
  const envelope = unit ? (unit.find((arg, index) => unit[index - 1] === "-e" && arg.startsWith("GATE_ENVELOPE=")) ?? "") : "";
  expect(child.some((arg) => envelope !== "" && arg.includes(envelope.slice("GATE_ENVELOPE=".length)))).toBe(false);
  expect(text).toContain("report unverified");
  expect(text).toMatch(/test:unit fail/);
}, 45_000);

it("refuses a self-check aimed at an intact formal runner before writing runs", () => {
  const origin = tmp("r12-self-origin");
  seed(origin);
  const sha = commitAll(origin, "base");
  const runner = tmp("r12-self-runner");
  git(origin, "clone", "--quiet", origin, runner);
  plantLiveDriver(runner);
  commitAll(runner, "runner");
  const calls: string[][] = [];
  const err = { text: "" };
  const result = executeGate(origin, sha, ["--self-check", "--runner", runner], {
    exec(argv: string[]) {
      calls.push([...argv]);
      return baseExec(argv);
    },
    stdout: { write() { /* unused */ } },
    stderr: { write(chunk: string) { err.text += chunk; } },
  }) as { code: number };
  expect(result.code).toBe(1);
  expect(err.text).toContain("self-check cannot target formal runner");
  expect(existsSync(join(runner, "runs"))).toBe(false);
  expect(calls).toEqual([]);
});

it("does not use the executing repo when self-check omits --runner", async () => {
  const origin = tmp("r12-omit-origin");
  seed(origin);
  const sha = commitAll(origin, "base");
  const formal = tmp("r12-omit-executing");
  seed(formal);
  commitAll(formal, "executing driver");
  const runs = join(formal, "runs");
  const entry = pathToFileURL(join(formal, "gate/driver/execute.mjs")).href;
  const { executeGate: executeSelfCheck } = await import(/* @vite-ignore */ entry) as { executeGate: typeof executeGate };
  const calls: string[][] = [];
  expect(existsSync(runs)).toBe(false);
  const err = { text: "" };
  executeSelfCheck(origin, sha, ["--self-check"], {
    exec(argv: string[]) {
      calls.push([...argv]);
      return baseExec(argv);
    },
    stdout: { write() { /* unused */ } },
    stderr: { write(chunk: string) { err.text += chunk; } },
  });
  expect(err.text).not.toContain("self-check cannot target formal runner");
  expect(existsSync(runs)).toBe(false);
  expect(calls.some((argv) => argv[0] === "docker")).toBe(true);
}, 45_000);

it("signs the child report after dropping the run key from the child", () => {
  const root = tmp("r12-wrap");
  const keyDir = join(root, "run-keys");
  mkdirSync(keyDir, { recursive: true });
  const keyPath = join(keyDir, "run.key");
  const key = randomBytes(32);
  writeFileSync(keyPath, key);
  const envelope = join(root, "envelope.json");
  const wrapper = fileURLToPath(new URL("../../../gate/driver/trusted-vitest.mjs", import.meta.url));
  const child = [
    "const fs = require('node:fs');",
    "const probe = {",
    "  sawKeyDir: Object.prototype.hasOwnProperty.call(process.env, 'GATE_RUN_KEY_DIR'),",
    "  sawEnvelope: Object.prototype.hasOwnProperty.call(process.env, 'GATE_ENVELOPE'),",
    "  argvHit: process.argv.some((arg) => String(arg).includes('GATE_ENVELOPE')),",
    "};",
    "if (process.env.GATE_ENVELOPE) fs.writeFileSync(process.env.GATE_ENVELOPE, JSON.stringify({ success: true, numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, testResults: [] }));",
    "fs.writeSync(3, JSON.stringify({ success: false, numTotalTests: 1, numPassedTests: 0, numFailedTests: 1, numPendingTests: 0, numTodoTests: 0, testResults: [], probe }));",
  ].join("\n");
  const ran = spawnSync(process.execPath, [wrapper, "--", process.execPath, "-e", child], {
    encoding: "utf8",
    env: { ...process.env, GATE_RUN_KEY_DIR: keyDir, GATE_ENVELOPE: envelope },
  });
  expect(ran.status, ran.stderr || ran.stdout).toBe(0);
  expect(existsSync(keyPath)).toBe(false);
  expect(existsSync(keyDir)).toBe(true);
  const doc = JSON.parse(readFileSync(envelope, "utf8")) as { report: { probe: { sawKeyDir: boolean; sawEnvelope: boolean; argvHit: boolean }; success: boolean }; hmac: string };
  const body = JSON.stringify(doc.report);
  const hmac = createHmac("sha256", key).update(body).digest("hex");
  expect(doc.hmac).toBe(hmac);
  expect(doc.report.success).toBe(false);
  expect(doc.report.probe).toEqual({ sawKeyDir: false, sawEnvelope: false, argvHit: false });
});
