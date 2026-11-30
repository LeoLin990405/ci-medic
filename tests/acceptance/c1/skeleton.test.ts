// C1-SKL-01..03 (specs/architecture-and-skeleton.md)
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { REPO_ROOT, repoPath, useTmpDirs } from "../../helpers/repo.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { ENTRY } from "../../helpers/sut.js";
import { run } from "../../helpers/proc.js";
import { GATE_CASE_TIMEOUT_MS, GATE_RUN_TIMEOUT_MS, copyWorkingTree, gateSandbox, lastLine, parseSummary, requireDriver } from "../../helpers/gate.js";

const tmp = useTmpDirs();

// ---------- C1-SKL-01a ----------
const SKL01A = "C1-SKL-01a required files exist with the right metadata";
const ROOT_PATHS = [
  ".agentware.toml", "README.md", "AGENT.md", "SAFETY.md", "LICENSE", ".env.example", ".nvmrc", "docs/GLOSSARY.md",
  "docs/CHARTER.md", "contracts", "migrations", "fixtures/TRUSTED.lock", "tests", "gate/driver", "gate/required-suites.json",
  "src/main.ts", "src/cli-main.ts",
];
const CONTEXTS = ["shared-kernel", "orchestration", "reasoning", "execution", "review", "audit", "intake", "control", "infra"];
const BUSINESS_CONTEXTS = ["orchestration", "reasoning", "execution", "review", "audit", "intake", "control"];

/** Minimal TOML reader: `[table]`, `key = "string" | number | bool | [..]`, comments. Throws on anything else. */
function parseToml(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let table = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const t = /^\[([A-Za-z0-9_.-]+)\]$/.exec(line);
    if (t) {
      table = `${t[1]}.`;
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+?)\s*(#.*)?$/.exec(line);
    if (!kv) throw new Error(`toml: cannot parse line: ${line}`);
    const v = kv[2] as string;
    let value: unknown;
    if (/^"(?:[^"\\]|\\.)*"$/.test(v)) value = JSON.parse(v);
    else if (/^'[^']*'$/.test(v)) value = v.slice(1, -1);
    else if (/^-?[0-9]+(\.[0-9]+)?$/.test(v)) value = Number(v);
    else if (v === "true" || v === "false") value = v === "true";
    else if (/^\[.*\]$/.test(v)) value = JSON.parse(v.replace(/'/g, '"'));
    else throw new Error(`toml: unsupported value for ${kv[1]}`);
    out[`${table}${kv[1]}`] = value;
  }
  return out;
}

it(`Scenario: ${SKL01A}`, () => {
  const missing = ROOT_PATHS.filter((p) => !existsSync(repoPath(p)));
  const missingContexts = CONTEXTS.filter((c) => !(existsSync(repoPath(`src/${c}`)) && statSync(repoPath(`src/${c}`)).isDirectory()));
  const missingEntries = BUSINESS_CONTEXTS.filter((c) => !existsSync(repoPath(`src/${c}/index.ts`)));
  expect({ missing, missingContexts, missingEntries }).toEqual({ missing: [], missingContexts: [], missingEntries: [] });

  const licenseFirst = readFileSync(repoPath("LICENSE"), "utf8").split("\n")[0]?.trim();
  expect(licenseFirst).toBe("MIT License");

  const toml = parseToml(readFileSync(repoPath(".agentware.toml"), "utf8"));
  expect(toml.track).toBe("Developer Workflow");
  // v5 (#22, D0 Q-11): the introduction field is `description`.
  expect(typeof toml.description).toBe("string");
  expect(String(toml.description).trim()).not.toBe("");
});

// ---------- C1-SKL-02a ----------
const SKL02A = "C1-SKL-02a pinning and ignore rules";

it(`Scenario: ${SKL02A} [range]`, () => {
  requireDriver();
  const dir = copyWorkingTree(join(tmp("skl02-range"), "repo"));
  const pkgPath = join(dir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const section = pkg.dependencies && Object.keys(pkg.dependencies).length > 0 ? "dependencies" : "devDependencies";
  const name = Object.keys(pkg[section] ?? {})[0];
  expect(name, "package.json has at least one dependency").toBeTruthy();
  pkg[section][name as string] = "^1.2.3";
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  const r = run(process.execPath, [repoPath(ENTRY.driver), "deps", dir], { cwd: dir, timeoutMs: GATE_RUN_TIMEOUT_MS });
  expect(r.code).not.toBe(0);
  expect(r.stdout + r.stderr).toContain(name as string);
  expect(r.stdout + r.stderr).toContain("unpinned");
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${SKL02A} [drift]`, () => {
  const box = gateSandbox(tmp("skl02-drift"));
  const sha = box.candidate((repo) => {
    const pkgPath = join(repo, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    pkg.dependencies = { ...(pkg.dependencies ?? {}), "left-pad": "1.3.0" };
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  }, "add a dependency without updating the lockfile");
  const r = box.gate(sha);
  expect(r.code).toBe(1);
  const [receipt] = box.receipts(sha);
  expect(receipt, "a receipt is written").toBeTruthy();
  expect(lastLine(receipt?.text ?? "")).toBe(`GATE FAIL ${sha} complete`);
  const summary = parseSummary(receipt?.text ?? "");
  expect(summary.some((row) => row.status === "not-run(prepare-failed)")).toBe(true);
}, GATE_CASE_TIMEOUT_MS);

it(`Scenario: ${SKL02A} [env]`, () => {
  // The row names .env and .env.local; the requirement also ignores data/, runs/ and *.sqlite*.
  for (const p of [".env", ".env.local", "data/x", "runs/x", "x.sqlite", "x.sqlite-wal"]) {
    const r = run("git", ["check-ignore", "-q", p], { cwd: REPO_ROOT });
    expect(r.code, `git check-ignore -q ${p}`).toBe(0);
  }
});

it(`Scenario: ${SKL02A} [example]`, () => {
  expect(run("git", ["check-ignore", "-q", ".env.example"], { cwd: REPO_ROOT }).code).toBe(1);
  expect(run("git", ["ls-files", ".env.example"], { cwd: REPO_ROOT }).stdout.trim()).not.toBe("");
});

// ---------- C1-SKL-03a ----------
const SKL03A = "C1-SKL-03a stubs and importOrFail fail inside the case, as observed by a meta-test";

it(`Scenario: ${SKL03A}`, async () => {
  // The integrated tree implements C3. Check the shipped public entry names here, then
  // exercise the foundation-era stub contract in the isolated nested test project.
  for (const name of ["step", "projection", "allowedTools", "emergencyStop", "check", "scanOverreach", "detectRunaway", "mergeBudget", "deriveId", "Budget", "Spent"]) {
    expect(typeof await importOrFail<unknown>(ENTRY.orchestration, name), name).toBe("function");
  }
  const Goal = await importOrFail<{ create: unknown; rehydrate: unknown }>(ENTRY.orchestration, "Goal");
  expect(typeof Goal.create).toBe("function");
  expect(typeof Goal.rehydrate).toBe("function");
  const orchestration = (await import(pathToFileURL(repoPath(ENTRY.orchestration)).href)) as Record<string, unknown>;
  expect(Object.keys(orchestration)).not.toContain("initialState");
  expect(Object.keys(orchestration)).not.toContain("fold");
  for (const name of ["ScopeGlob", "Scope", "matches"]) {
    expect(typeof await importOrFail<unknown>(ENTRY.scope, name), name).toBe("function");
  }

  const dir = tmp("skl03-meta");
  const stubEntry = join(dir, "foundation-entry.ts");
  writeFileSync(stubEntry, 'export function step() { throw new Error("NotImplemented: step"); }');
  const helper = pathToFileURL(join(REPO_ROOT, "tests/helpers/importOrFail.ts")).href;
  writeFileSync(
    join(dir, "inner-step.test.ts"),
    `import { it } from "vitest";\nimport { importOrFail } from ${JSON.stringify(helper)};\n` +
      `it("inner calls step", async () => { const step = await importOrFail(${JSON.stringify(relative(REPO_ROOT, stubEntry))}, "step"); step({}, {}); });\n`,
  );
  writeFileSync(
    join(dir, "inner-missing.test.ts"),
    `import { it } from "vitest";\nimport { importOrFail } from ${JSON.stringify(helper)};\n` +
      `it("inner imports runTask", async () => { await importOrFail("src/execution/index.ts", "runTask"); });\n`,
  );
  const outputFile = join(dir, "inner-report.json");
  const { startVitest } = await import("vitest/node");
  const savedExitCode = process.exitCode;
  const ctx = await startVitest("test", [], { root: dir, watch: false, config: false, reporters: ["json"], outputFile, include: ["*.test.ts"] });
  await ctx?.close();
  process.exitCode = savedExitCode;

  const report = JSON.parse(readFileSync(outputFile, "utf8"));
  const files: Array<{ name: string; message: string; assertionResults: Array<{ title: string; status: string; failureMessages: string[] }> }> = report.testResults;
  expect(files).toHaveLength(2);
  for (const f of files) {
    expect(f.assertionResults, `${f.name} collected`).toHaveLength(1); // a collection error has no cases
    expect(f.message ?? "", `${f.name} has no file-level error`).toBe("");
  }
  const byTitle = Object.fromEntries(files.flatMap((f) => f.assertionResults).map((a) => [a.title, a]));
  expect(byTitle["inner calls step"]?.status).toBe("failed");
  expect(byTitle["inner calls step"]?.failureMessages.join("\n")).toContain("NotImplemented: step");
  expect(byTitle["inner imports runTask"]?.status).toBe("failed");
  expect(byTitle["inner imports runTask"]?.failureMessages.join("\n")).toContain("missing export runTask");
}, 120_000);
