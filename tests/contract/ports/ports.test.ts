// C1-PORT-01 contract: the same cases run against the fake and the real adapter.
// Red on the pre-implementation tree: the fake constructors and createLogger are missing.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { aScript, someTokens } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { synth } from "../../helpers/synth.js";

const INFRA = "src/infra/index.ts";

interface SecretProvider {
  get(name: string): string | undefined;
  allValues(): string[];
}
interface Clock {
  now(): string | Promise<string>;
}
interface Flags {
  isEnabled(name: string): boolean;
  ready?: Promise<void>;
}
interface Logger {
  info(obj: unknown, msg?: string): void;
  child(bindings: unknown): Logger;
  flush?: () => Promise<void>;
  records?: Array<{ msg?: string; goal_id?: string | null }>;
}
interface Telemetry {
  startSpan(name: string, attrs?: unknown): { setAttr(key: string, value: unknown): void; recordError(error: unknown): void; end(): void };
  counter(name: string, labels?: unknown): { inc(n?: number): void };
  histogram(name: string, labels?: unknown): { observe(v: number): void };
  flush?: () => Promise<void>;
  events?: unknown[];
}
interface Created<T> {
  port: T;
  dispose?: () => void | Promise<void>;
}
interface PortFactory<T> {
  create(kind: string, config: unknown): Created<T>;
}
interface PortFactories {
  SecretProvider: PortFactory<SecretProvider>;
  Clock: PortFactory<Clock>;
  Flags: PortFactory<Flags>;
  Telemetry: PortFactory<Telemetry>;
  Logger: PortFactory<Logger>;
}

const kinds = ["fake", "real"] as const;

async function portFactories(): Promise<PortFactories> {
  const exported = await importOrFail<PortFactories | (() => PortFactories)>(INFRA, "c1PortFactories");
  return typeof exported === "function" ? exported() : exported;
}

async function secretProvider(kind: (typeof kinds)[number], env: Record<string, string>): Promise<SecretProvider> {
  return (await portFactories()).SecretProvider.create(kind, { env }).port;
}

async function clock(kind: (typeof kinds)[number]): Promise<Clock> {
  return (await portFactories()).Clock.create(kind, {}).port;
}

async function flags(kind: (typeof kinds)[number]): Promise<Flags> {
  const loadConfig = await importOrFail<
    (env: Record<string, string>, fileText?: string | null) => { ok: true; config: unknown } | { ok: false; errors: string[] }
  >(INFRA, "loadConfig");
  const dir = mkdtempSync(join(tmpdir(), "c1-port-"));
  const script = join(dir, "script.json");
  writeFileSync(script, JSON.stringify(aScript()));
  const tokens = someTokens("port");
  const loaded = loadConfig(
    {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/home",
      DATABASE_URL: `postgres://app:${tokens.dbPassword}@127.0.0.1:1/cimedic`,
      CIMEDIC_LLM_PROVIDER: "scripted",
      CIMEDIC_SCRIPT_PATH: script,
      CIMEDIC_TOKEN_VIEWER: tokens.viewer,
      CIMEDIC_TOKEN_OPERATOR: tokens.operator,
      CIMEDIC_TOKEN_ADMIN: tokens.admin,
      CIMEDIC_FLAG_WORKFLOW_LARGE: "true",
    },
    null,
  );
  if (!loaded.ok) throw new Error(loaded.errors.join("; "));
  const created = (await portFactories()).Flags.create(kind, loaded.config);
  const lifecycle = created as { start?: () => Promise<void> };
  if (lifecycle.start) await lifecycle.start();
  if (created.port.ready) await created.port.ready;
  return created.port;
}

async function telemetry(kind: (typeof kinds)[number]): Promise<{ tel: Telemetry; wrote: () => boolean }> {
  const lines: string[] = [];
  const tel = (await portFactories()).Telemetry.create(kind, {
    mode: "console",
    sink: { write: (line: string) => void lines.push(line) },
    known: [],
  }).port;
  return { tel, wrote: () => (Array.isArray(tel.events) ? tel.events.length > 0 : lines.length > 0) };
}

async function logger(kind: (typeof kinds)[number]): Promise<{ log: Logger; goalOf: () => Promise<string | null> }> {
  const lines: string[] = [];
  const log = (await portFactories()).Logger.create(kind, {
    sink: { write: (line: string) => void lines.push(line) },
    known: [],
    level: "debug",
  }).port;
  return {
    log,
    goalOf: async () => {
      await log.flush?.();
      const recorded = log.records?.find((row) => row.msg === "hello")?.goal_id;
      if (recorded !== undefined) return recorded;
      const row = lines.map((line) => JSON.parse(line) as { msg?: string; goal_id?: string | null }).find((item) => item.msg === "hello");
      return row?.goal_id ?? null;
    },
  };
}

for (const kind of kinds) {
  it(`[${kind}] SecretProvider hides non-secret names`, async () => {
    const token = synth.known("port-admin", 16);
    const provider = await secretProvider(kind, { HOME: "/x", PATH: "/bin", CIMEDIC_TOKEN_ADMIN: token });
    expect(provider.get("HOME")).toBeUndefined();
    expect(provider.get("PATH")).toBeUndefined();
    expect(provider.get("CIMEDIC_TOKEN_ADMIN")).toBe(token);
    expect(provider.allValues()).toEqual([token]);
  });

  it(`[${kind}] Clock now returns an ISO timestamp`, async () => {
    const port = await clock(kind);
    const value = await port.now();
    expect(value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  it(`[${kind}] Flags isEnabled returns the configured booleans`, async () => {
    const port = await flags(kind);
    expect(port.isEnabled("telemetry.otlp")).toBe(false);
    expect(port.isEnabled("workflow.large")).toBe(true);
  });

  it(`[${kind}] Telemetry accepts span, counter, and histogram calls`, async () => {
    const { tel, wrote } = await telemetry(kind);
    const span = tel.startSpan("op", { k: "v" });
    span.setAttr("a", "b");
    span.recordError(new Error("x"));
    span.end();
    tel.counter("c", { l: "v" }).inc(1);
    tel.histogram("h", { l: "v" }).observe(1.5);
    await tel.flush?.();
    expect(wrote()).toBe(true);
  });

  it(`[${kind}] Logger keeps msg and a child goal id`, async () => {
    const { log, goalOf } = await logger(kind);
    log.child({ goal_id: "g_contract" }).info({ detail: { n: 1 } }, "hello");
    expect(await goalOf()).toBe("g_contract");
  });
}
