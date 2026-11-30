// C1-ARCH-01, C1-ARCH-02 (specs/architecture-and-skeleton.md)
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { requireFile, requireOneOf, useTmpDirs } from "../../helpers/repo.js";
import { run } from "../../helpers/proc.js";
import { copyWorkingTree, writeFiles } from "../../helpers/gate.js";
import { ENTRY, infra, sk } from "../../helpers/sut.js";
import { aHostEnv, someTokens } from "../../helpers/builders.js";
import { requireScript, runCli } from "../../helpers/host.js";

const tmp = useTmpDirs();
const ESLINT_CONFIGS = ["eslint.config.js", "eslint.config.mjs", "eslint.config.cjs", "eslint.config.ts"];

/** Copy of the clean skeleton under os.tmpdir(), with `files` written and `support` files created if absent. */
function skeleton(label: string, files: Record<string, string> = {}, support: Record<string, string> = {}): string {
  requireFile(".dependency-cruiser.cjs");
  requireOneOf("eslint.config", ESLINT_CONFIGS);
  const dir = copyWorkingTree(join(tmp(label), "repo"));
  for (const [rel, text] of Object.entries(support)) {
    if (!existsSync(join(dir, rel))) writeFiles(dir, { [rel]: text });
  }
  writeFiles(dir, files);
  return dir;
}

function archAndLint(dir: string) {
  const arch = run("npx", ["--no-install", "depcruise", "--config", ".dependency-cruiser.cjs", "src"], { cwd: dir, timeoutMs: 300_000 });
  const lint = run("npx", ["--no-install", "eslint", "--max-warnings", "0", "."], { cwd: dir, timeoutMs: 300_000 });
  return { arch, lint, output: `${arch.stdout}\n${arch.stderr}\n${lint.stdout}\n${lint.stderr}` };
}

// ---------- C1-ARCH-01a ----------
const ARCH01A = "C1-ARCH-01a every rule catches its violation";

interface Violation {
  row: string;
  file: string;
  text: string;
  rules: string[];
  support?: Record<string, string>;
}

const VIOLATIONS: Violation[] = [
  { row: "domain-fs", file: "src/orchestration/domain/x.ts", text: `import { readFileSync } from "node:fs";\nexport const probe = readFileSync;\n`, rules: ["domain-no-io"] },
  { row: "domain-pkg", file: "src/execution/domain/x.ts", text: `import { z } from "zod";\nexport const probe = z;\n`, rules: ["domain-no-io"] },
  { row: "app-adapter", file: "src/orchestration/application/x.ts", text: `import * as y from "../adapters/y.js";\nexport const probe = y;\n`, rules: ["app-no-adapters"], support: { "src/orchestration/adapters/y.ts": "export const y = 1;\n" } },
  { row: "cross-context", file: "src/control/adapters/http/x.ts", text: `import * as p from "../../../orchestration/domain/policy.js";\nexport const probe = p;\n`, rules: ["context-public-entry-only"], support: { "src/orchestration/domain/policy.ts": "export const policy = 1;\n" } },
  { row: "infra-from-context", file: "src/orchestration/application/x.ts", text: `import * as s from "../../infra/store/postgres/index.js";\nexport const probe = s;\n`, rules: ["no-infra-from-contexts"], support: { "src/infra/store/postgres/index.ts": "export const store = 1;\n" } },
  { row: "env", file: "src/orchestration/application/x.ts", text: `export const probe = process.env.FOO;\n`, rules: ["no-restricted-properties"] },
  {
    row: "third-root", file: "src/tools-main.ts",
    text: `import * as a from "./execution/adapters/probe-a.js";\nimport * as b from "./review/adapters/probe-b.js";\nexport const probe = [a, b];\n`,
    rules: ["composition-roots-only"],
    support: { "src/execution/adapters/probe-a.ts": "export const a = 1;\n", "src/review/adapters/probe-b.ts": "export const b = 1;\n" },
  },
  { row: "shared-kernel", file: "src/shared-kernel/x.ts", text: `import * as o from "../orchestration/index.js";\nexport const probe = o;\n`, rules: ["shared-kernel-leaf"] },
  {
    row: "cycle", file: "src/audit/domain/a.ts", text: `import { b } from "./b.js";\nexport const a = (): unknown => b;\n`, rules: ["no-circular"],
    support: { "src/audit/domain/b.ts": `import { a } from "./a.js";\nexport const b = (): unknown => a;\n` },
  },
  { row: "test-in-src", file: "src/intake/domain/x.test.ts", text: `export const probe = 1;\n`, rules: ["no-tests-in-src"] },
  { row: "pi", file: "src/orchestration/application/x.ts", text: `import type { AgentTool } from "@earendil-works/pi-agent-core";\nexport type Probe = AgentTool;\n`, rules: ["pi-only-in-reasoning-adapter"] },
  {
    row: "concrete-adapter", file: "src/orchestration/application/x.ts", text: `import * as r from "../../execution/adapters/worker/mock/runner.js";\nexport const probe = r;\n`,
    rules: ["adapter-only-via-factory"], support: { "src/execution/adapters/worker/mock/runner.ts": "export const runner = 1;\n" },
  },
  {
    row: "testing-hook", file: "src/reasoning/adapters/pi/x.ts", text: `import * as t from "../../testing.js";\nexport const probe = t;\n`,
    rules: ["testing-only-from-tests"], support: { "src/reasoning/testing.ts": "export const testing = 1;\n" },
  },
];

// v5: a port must not depend on an adapter; v6 (#10): nor on the application layer.
describe(`Scenario: ${ARCH01A} [port-to-adapter]`, () => {
  const file = "src/execution/ports/x.ts";
  const cases: Array<[string, string, Record<string, string>]> = [
    ["imports an adapter", `import * as r from "../adapters/worker/mock/runner.js";\nexport const probe = r;\n`, { "src/execution/adapters/worker/mock/runner.ts": "export const runner = 1;\n" }],
    ["imports the application layer", `import * as y from "../application/y.js";\nexport const probe = y;\n`, { "src/execution/application/y.ts": "export const y = 1;\n" }],
  ];
  for (const [label, text, support] of cases) {
    it(label, () => {
      const dir = skeleton("arch01a-port", { [file]: text }, support);
      expectCaught(dir, file, ["ports-leaf"]);
    }, 600_000);
  }
});

function expectCaught(dir: string, file: string, rules: string[]) {
  const { arch, lint, output } = archAndLint(dir);
  expect(arch.code !== 0 || lint.code !== 0, "arch or lint exits non-zero").toBe(true);
  expect(rules.some((rule) => output.includes(rule)), `output names one of ${rules.join(" / ")}`).toBe(true);
  expect(output).toContain(file);
}

for (const v of VIOLATIONS) {
  it(`Scenario: ${ARCH01A} [${v.row}]`, () => {
    const dir = skeleton(`arch01a-${v.row}`, { [v.file]: v.text }, v.support ?? {});
    expectCaught(dir, v.file, v.rules);
  }, 600_000);
}

describe(`Scenario: ${ARCH01A} [domain-globals]`, () => {
  const file = "src/review/domain/x.ts";
  const cases: Array<[string, string]> = [
    ["Date.now()", "export const probe = (): number => Date.now();\n"],
    ["Math.random()", "export const probe = (): number => Math.random();\n"],
    ["fetch()", `export const probe = (): unknown => fetch("http://example.invalid/");\n`],
    ["process.env", "export const probe = (): unknown => process.env;\n"],
    ["setTimeout", "export const probe = (): unknown => setTimeout(() => undefined, 1);\n"],
    ["dynamic import()", `export const probe = (): unknown => import("./y.js");\n`],
  ];
  for (const [label, text] of cases) {
    it(label, () => {
      const dir = skeleton("arch01a-globals", { [file]: text }, { "src/review/domain/y.ts": "export const y = 1;\n" });
      expectCaught(dir, file, ["no-restricted-globals", "no-restricted-syntax"]);
    }, 600_000);
  }
});

// v5 (#24): shared-kernel does no IO; `node:crypto` is the allowed exception.
describe(`Scenario: ${ARCH01A} [kernel-io]`, () => {
  const file = "src/shared-kernel/x.ts";
  for (const mod of ["node:fs", "node:child_process", "node:net"]) {
    it(`import ${mod} is rejected`, () => {
      const dir = skeleton("arch01a-kernel-io", { [file]: `import * as m from "${mod}";\nexport const probe = m;\n` });
      expectCaught(dir, file, ["shared-kernel-no-io"]);
    }, 600_000);
  }
  it("import node:crypto is allowed", () => {
    const dir = skeleton("arch01a-kernel-crypto", { [file]: `import { createHash } from "node:crypto";\nexport const probe = (s: string): string => createHash("sha256").update(s).digest("hex");\n` });
    const { arch, lint, output } = archAndLint(dir);
    expect({ arch: arch.code, lint: lint.code }, output.slice(0, 4000)).toEqual({ arch: 0, lint: 0 });
  }, 600_000);
});

// ---------- C1-ARCH-01b ----------
const ARCH01B = "C1-ARCH-01b allowed imports pass";

function prepend(dir: string, rel: string, head: string, tail = ""): void {
  const abs = join(dir, rel);
  const text = existsSync(abs) ? readFileSync(abs, "utf8") : "";
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${head}${text}${tail}`);
}

const ALLOWED: Array<{ row: string; apply: (dir: string) => void }> = [
  { row: "public-entry", apply: (dir) => writeFiles(dir, { "src/control/adapters/http/x.ts": `import * as o from "../../../orchestration/index.js";\nexport const probe = o;\n` }) },
  {
    row: "cli-root",
    apply: (dir) => {
      for (const [rel, text] of Object.entries({ "src/control/adapters/cli/index.ts": "export const cli = 1;\n", "src/infra/config/index.ts": "export const config = 1;\n" })) {
        if (!existsSync(join(dir, rel))) writeFiles(dir, { [rel]: text });
      }
      prepend(
        dir, "src/cli-main.ts",
        `import * as probeCli from "./control/adapters/cli/index.js";\nimport * as probeConfig from "./infra/config/index.js";\n`,
        `\nexport const probeRoot = [probeCli, probeConfig, process.env.CIMEDIC_API_URL];\n`,
      );
    },
  },
  { row: "pi-adapter", apply: (dir) => writeFiles(dir, { "src/reasoning/adapters/pi/x.ts": `import type { AgentTool } from "@earendil-works/pi-agent-core";\nexport type Probe = AgentTool;\n` }) },
  {
    row: "factory",
    apply: (dir) => {
      const rel = "src/execution/adapters/worker-runner-factory.ts";
      if (!existsSync(join(dir, rel))) writeFiles(dir, { [rel]: "export const factory = 1;\n" });
      prepend(dir, "src/main.ts", `import * as probeFactory from "./execution/adapters/worker-runner-factory.js";\n`, `\nexport const probeMain = probeFactory;\n`);
    },
  },
  { row: "skeleton", apply: () => undefined },
];

for (const a of ALLOWED) {
  it(`Scenario: ${ARCH01B} [${a.row}]`, () => {
    const dir = skeleton(`arch01b-${a.row}`);
    a.apply(dir);
    const { arch, lint, output } = archAndLint(dir);
    expect({ arch: arch.code, lint: lint.code }, output.slice(0, 4000)).toEqual({ arch: 0, lint: 0 });
  }, 600_000);
}

// ---------- C1-ARCH-02a ----------
const ARCH02A = "C1-ARCH-02a factory contract";
const PORTS: Record<string, string[]> = {
  SecretProvider: ["get", "allValues"],
  Clock: ["now"],
  Flags: ["isEnabled"],
  Telemetry: ["startSpan", "counter", "histogram"],
  Logger: ["debug", "info", "warn", "error", "child"],
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** The C1 test factory built with the factory helper: kinds `real` (holds a counted resource) and `fake`. */
async function testFactory(resources: { open: number }) {
  const createFactory = await sk("createFactory");
  const factory = createFactory("TestPort");
  factory.register("real", {
    validate: (config: Any) => (config && typeof config.name === "string" ? [] : [{ path: "/name" }]),
    create: (config: Any) => {
      resources.open += 1;
      let open = true;
      return {
        port: { hello: () => `hi ${config.name}` },
        dispose: () => {
          if (open) {
            open = false;
            resources.open -= 1;
          }
        },
      };
    },
  });
  factory.register("fake", { validate: () => [], create: () => ({ port: { hello: () => "fake" } }) });
  return factory;
}

async function portFactories(): Promise<Record<string, Any>> {
  const factories = await infra("c1PortFactories");
  return typeof factories === "function" ? factories() : factories;
}

const portOf = (created: Any) => (created && typeof created === "object" && "port" in created ? created.port : created);

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return `${err.code ?? ""} ${err.message ?? ""}`;
  }
  return "(no error)";
}

function watchIo() {
  const targets: Array<[Any, string[]]> = [
    [fs, ["readFileSync", "readFile", "writeFileSync", "writeFile", "openSync", "open", "existsSync", "statSync", "stat", "readdirSync", "readdir", "createReadStream", "createWriteStream", "mkdirSync"]],
    [fsp, ["readFile", "writeFile", "open", "stat", "readdir", "mkdir"]],
    [net, ["connect", "createConnection", "createServer"]],
    [http, ["request", "get", "createServer"]],
    [https, ["request", "get"]],
    [dns, ["lookup", "resolve"]],
    [cp, ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]],
    [globalThis, ["fetch"]],
  ];
  const spies = targets.flatMap(([obj, names]) => names.filter((n) => typeof obj[n] === "function").map((n) => vi.spyOn(obj, n)));
  syncBuiltinESMExports();
  return {
    calls: () => spies.reduce((sum, s) => sum + s.mock.calls.length, 0),
    restore: () => {
      for (const s of spies) s.mockRestore();
      syncBuiltinESMExports();
    },
  };
}

it(`Scenario: ${ARCH02A} [each-kind]`, async () => {
  const resources = { open: 0 };
  const tf = await testFactory(resources);
  expect(portOf(tf.create("real", { name: "x" })).hello()).toBe("hi x");
  expect(portOf(tf.create("fake", {})).hello()).toBe("fake");
  const factories = await portFactories();
  expect(Object.keys(factories).sort()).toEqual(Object.keys(PORTS).sort());
  for (const [port, methods] of Object.entries(PORTS)) {
    const f = factories[port];
    for (const kind of f.kinds() as string[]) {
      vi.stubEnv("NODE_ENV", "test");
      const impl = portOf(f.create(kind, f.exampleConfig(kind)));
      vi.unstubAllEnvs();
      for (const m of methods) expect(typeof impl[m], `${port}/${kind}.${m}`).toBe("function");
    }
  }
});

it(`Scenario: ${ARCH02A} [invalid]`, async () => {
  const tf = await testFactory({ open: 0 });
  const secretish = someTokens().admin;
  const msg = errorCode(() => tf.create("real", { other: secretish }));
  expect(msg).toContain("factory_invalid_config");
  expect(msg).toContain("/name");
  expect(msg).not.toContain(secretish);
  const factories = await portFactories();
  for (const [port, f] of Object.entries(factories)) {
    for (const kind of f.kinds() as string[]) {
      const example = f.exampleConfig(kind);
      if (!example || typeof example !== "object" || Object.keys(example).length === 0) continue; // nothing required
      vi.stubEnv("NODE_ENV", "test");
      expect(errorCode(() => f.create(kind, {})), `${port}/${kind}`).toContain("factory_invalid_config");
      vi.unstubAllEnvs();
    }
  }
});

it(`Scenario: ${ARCH02A} [unknown]`, async () => {
  const tf = await testFactory({ open: 0 });
  expect(errorCode(() => tf.create("nope", {}))).toContain("factory_unknown_kind");
  for (const [port, f] of Object.entries(await portFactories())) {
    expect(errorCode(() => f.create("nope", {})), port).toContain("factory_unknown_kind");
  }
});

it(`Scenario: ${ARCH02A} [duplicate]`, async () => {
  const tf = await testFactory({ open: 0 });
  expect(errorCode(() => tf.register("real", { validate: () => [], create: () => ({ port: {} }) }))).toContain("factory_duplicate_kind");
  for (const [port, f] of Object.entries(await portFactories())) {
    const kind = (f.kinds() as string[])[0] as string;
    expect(errorCode(() => f.register(kind, { validate: () => [], create: () => ({ port: {} }) })), port).toContain("factory_duplicate_kind");
  }
});

it(`Scenario: ${ARCH02A} [fake-prod]`, async () => {
  const tf = await testFactory({ open: 0 });
  vi.stubEnv("NODE_ENV", "production");
  try {
    expect(errorCode(() => tf.create("fake", {}))).toContain("factory_fake_in_production");
    for (const [port, f] of Object.entries(await portFactories())) {
      if (!(f.kinds() as string[]).includes("fake")) continue;
      expect(errorCode(() => f.create("fake", f.exampleConfig("fake"))), port).toContain("factory_fake_in_production");
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it(`Scenario: ${ARCH02A} [dispose]`, async () => {
  const resources = { open: 0 };
  const tf = await testFactory(resources);
  const created = tf.create("real", { name: "x" });
  expect(resources.open).toBe(1);
  await created.dispose();
  expect(resources.open).toBe(0);
  await created.dispose();
  expect(resources.open).toBe(0);
  for (const [port, f] of Object.entries(await portFactories())) {
    for (const kind of f.kinds() as string[]) {
      vi.stubEnv("NODE_ENV", "test");
      const c = f.create(kind, f.exampleConfig(kind));
      vi.unstubAllEnvs();
      if (c && typeof c.dispose === "function") {
        await c.dispose();
        await expect(Promise.resolve().then(() => c.dispose()), `${port}/${kind} second dispose`).resolves.not.toThrow();
      }
    }
  }
});

it(`Scenario: ${ARCH02A} [no-io]`, async () => {
  const tf = await testFactory({ open: 0 });
  const factories = await portFactories();
  vi.stubEnv("NODE_ENV", "test");
  const io = watchIo();
  try {
    tf.create("real", { name: "x" });
    for (const f of Object.values(factories)) for (const kind of f.kinds() as string[]) f.create(kind, f.exampleConfig(kind));
    expect(io.calls()).toBe(0);
  } finally {
    io.restore();
    vi.unstubAllEnvs();
  }
});

it(`Scenario: ${ARCH02A} [list]`, async () => {
  requireScript(ENTRY.cliMain, "cimedic");
  const factories = await portFactories();
  const expected = Object.entries(factories).flatMap(([port, f]) => (f.kinds() as string[]).map((kind) => `${port} ${kind}`)).sort();
  const dir = tmp("arch02-list");
  const scriptPath = join(dir, "script.json");
  writeFileSync(scriptPath, "{}");
  const tokens = someTokens("list");
  const full = aHostEnv(scriptPath, tokens) as Record<string, string>;
  const { DATABASE_URL: _omitted, ...withoutDb } = full;
  // v5 (#25, D0 Q-10): `npm run cimedic -- factories`, once with a valid environment and once without DATABASE_URL.
  for (const [label, env] of [["valid", full], ["no DATABASE_URL", withoutDb]] as const) {
    const r = runCli(["factories"], env, join(dir, "home"));
    expect(r.code, `${label}: ${r.stderr.slice(0, 1000)}`).toBe(0);
    const lines = r.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "");
    for (const l of lines) expect(l, `${label}: line format <port> <kind>`).toMatch(/^\S+ \S+$/);
    expect([...lines].sort(), label).toEqual(expected);
    for (const secret of [tokens.viewer, tokens.operator, tokens.admin, tokens.dbPassword, scriptPath]) {
      expect(r.stdout + r.stderr, label).not.toContain(secret);
    }
  }
}, 300_000);
