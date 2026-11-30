// D1 unit tests for C1-SKL-01..03. Acceptance tests stay untouched.
// v5 stub names follow architecture-and-skeleton.md (Goal, mergeBudget, Budget, Spent).
// initialState and fold are intentionally not exported (D0 Q-02).
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { REPO_ROOT, repoPath } from "../../helpers/repo.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { run } from "../../helpers/proc.js";

const ROOT_PATHS = [
  ".agentware.toml",
  "README.md",
  "AGENT.md",
  "SAFETY.md",
  "LICENSE",
  ".env.example",
  ".nvmrc",
  "docs/GLOSSARY.md",
  "docs/CHARTER.md",
  "contracts",
  "migrations",
  "fixtures/TRUSTED.lock",
  "tests",
  "gate/driver",
  "gate/required-suites.json",
  "src/main.ts",
  "src/cli-main.ts",
];
const CONTEXTS = ["shared-kernel", "orchestration", "reasoning", "execution", "review", "audit", "intake", "control", "infra"];
const BUSINESS = ["orchestration", "reasoning", "execution", "review", "audit", "intake", "control"];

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
    else throw new Error(`toml: unsupported value for ${kv[1]}`);
    out[`${table}${kv[1]}`] = value;
  }
  return out;
}

it("SKL-01 required paths, license, track and description", () => {
  const missing = ROOT_PATHS.filter((p) => !existsSync(repoPath(p)));
  const missingContexts = CONTEXTS.filter((c) => {
    const p = repoPath(`src/${c}`);
    return !(existsSync(p) && statSync(p).isDirectory());
  });
  const missingEntries = BUSINESS.filter((c) => !existsSync(repoPath(`src/${c}/index.ts`)));
  expect({ missing, missingContexts, missingEntries }).toEqual({ missing: [], missingContexts: [], missingEntries: [] });

  expect(readFileSync(repoPath("LICENSE"), "utf8").split("\n")[0]?.trim()).toBe("MIT License");
  const toml = parseToml(readFileSync(repoPath(".agentware.toml"), "utf8"));
  expect(toml.track).toBe("Developer Workflow");
  expect(typeof toml.description).toBe("string");
  expect(String(toml.description).trim().length).toBeGreaterThan(0);
  expect(readFileSync(repoPath(".nvmrc"), "utf8").trim()).toBe("26.13.1");
  const pkg = JSON.parse(readFileSync(repoPath("package.json"), "utf8")) as { engines?: { node?: string } };
  expect(pkg.engines?.node).toBe(">=26.13.1 <27");
  expect(JSON.parse(readFileSync(repoPath("gate/required-suites.json"), "utf8"))).toEqual(["unit", "contract", "acceptance", "scenario"]);
});

it("SKL-02 direct dependencies are exact pins and gitignore covers secrets", () => {
  const pkg = JSON.parse(readFileSync(repoPath("package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const all = { ...pkg.dependencies, ...pkg.devDependencies };
  const required: Record<string, string> = {
    typescript: "6.0.3",
    eslint: "10.15.0",
    "typescript-eslint": "8.74.0",
    "dependency-cruiser": "18.9.0",
    vitest: "5.1.2",
    ajv: "8.20.0",
    "ajv-formats": "3.0.1",
    "json-schema-to-typescript": "16.0.0",
    zod: "4.6.7",
    pino: "10.4.0",
    yaml: "2.9.1",
    ulid: "3.0.2",
    "@openfeature/server-sdk": "1.23.0",
    "@openfeature/core": "1.12.0",
    "@redocly/cli": "2.83.0",
  };
  for (const [name, version] of Object.entries(required)) {
    expect(all[name], name).toBe(version);
  }
  for (const [name, version] of Object.entries(all)) {
    expect(version, name).toMatch(/^\d+\.\d+\.\d+([-.][0-9A-Za-z.-]+)?$/);
  }
  const ignore = readFileSync(repoPath(".gitignore"), "utf8");
  for (const line of [".env", ".env.*", "!.env.example", "data/", "runs/", "*.sqlite*"]) {
    expect(ignore.split("\n").map((l) => l.trim())).toContain(line);
  }
  for (const p of [".env", ".env.local", "data/x", "runs/x", "x.sqlite", "x.sqlite-wal"]) {
    expect(run("git", ["check-ignore", "-q", p], { cwd: REPO_ROOT }).code, p).toBe(0);
  }
  expect(run("git", ["check-ignore", "-q", ".env.example"], { cwd: REPO_ROOT }).code).toBe(1);

  const dir = mkdtempSync(join(tmpdir(), "c1-skl-deps-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { "left-pad": "^1.2.3" } }));
    const r = run(process.execPath, [repoPath("gate/driver/index.mjs"), "deps", dir], { cwd: REPO_ROOT });
    expect(r.code).not.toBe(0);
    expect(r.stdout + r.stderr).toContain("left-pad");
    expect(r.stdout + r.stderr).toContain("unpinned");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("SKL-03 v5 orchestration and scope modules export public API and hide legacy v4 names", async () => {
  const fnNames = ["step", "projection", "allowedTools", "emergencyStop", "detectRunaway"];
  for (const name of fnNames) {
    const fn = await importOrFail("src/orchestration/index.ts", name);
    expect(typeof fn, name).toBe("function");
  }
  const Goal = await importOrFail("src/orchestration/index.ts", "Goal");
  expect(typeof Goal.rehydrate).toBe("function");
  const orch = await import(pathToFileURL(join(REPO_ROOT, "src/orchestration/index.ts")).href);
  expect("initialState" in orch).toBe(false);
  expect("fold" in orch).toBe(false);
  for (const name of ["ScopeGlob", "Scope", "matches"]) {
    const exp = await importOrFail("src/shared-kernel/scope/index.ts", name);
    expect(exp, name).toBeDefined();
  }
  await expect(importOrFail("src/execution/index.ts", "runTask")).rejects.toThrow("missing export runTask");
});
