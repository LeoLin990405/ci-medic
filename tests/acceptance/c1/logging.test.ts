// C1-LOG-01, C1-LOG-02 (specs/redaction-and-logging.md)
import { expect, it, vi } from "vitest";
import { infra } from "../../helpers/sut.js";
import { jsonLines } from "../../helpers/proc.js";
import { ID } from "../../helpers/builders.js";
import { synth } from "../../helpers/synth.js";

const FIELDS = ["ts", "level", "msg", "goal_id", "task_id", "trace_id", "request_id", "detail"];

/** A real C1 logger writing into memory; `lines()` flushes and parses what was written. */
async function memoryLogger(known: string[], extra: Record<string, unknown> = {}) {
  const createLogger = await infra("createLogger");
  const written: string[] = [];
  const logger = createLogger({ sink: { write: (line: string) => void written.push(line) }, known, level: "debug", ...extra });
  return {
    logger,
    async lines() {
      await logger.flush();
      const raw = written.join("\n");
      for (const l of raw.split("\n").filter((x) => x.trim() !== "")) {
        expect(() => JSON.parse(l), `single-line JSON: ${l.slice(0, 200)}`).not.toThrow();
      }
      const parsed = jsonLines(raw);
      for (const p of parsed) expect(Object.keys(p).sort()).toEqual([...FIELDS].sort());
      return { raw, parsed };
    },
  };
}

// ---------- C1-LOG-01a ----------
const LOG01A = "C1-LOG-01a log line shape and filtering";
const T = synth.token("log-T", 32);
const K = synth.knownKeyShaped("log-K", 24);
const K1 = synth.knownKeyShaped("log-K1", 24);
const K2 = synth.knownKeyShaped("log-K2", 24);

it(`Scenario: ${LOG01A} [no-context]`, async () => {
  const m = await memoryLogger([T]);
  m.logger.info({}, "hello");
  const { parsed } = await m.lines();
  expect(parsed).toHaveLength(1);
  expect(parsed[0]).toMatchObject({ level: "info", msg: "hello", goal_id: null, task_id: null, trace_id: null, request_id: null });
});

it(`Scenario: ${LOG01A} [child]`, async () => {
  const m = await memoryLogger([T]);
  m.logger.child({ goal_id: ID.goal }).info({}, "bound");
  const { parsed } = await m.lines();
  expect(parsed[0]?.goal_id).toBe(ID.goal);
});

it(`Scenario: ${LOG01A} [fallback]`, async () => {
  const m = await memoryLogger([T], { faults: { filterThrows: true } });
  m.logger.child({ goal_id: ID.goal }).info({ detail: { secret_note: "original content" } }, "original message");
  const { raw, parsed } = await m.lines();
  expect(parsed).toHaveLength(1);
  expect(parsed[0]).toMatchObject({ msg: "log_filter_error", detail: null, goal_id: ID.goal });
  expect(raw).not.toContain("original");
});

it(`Scenario: ${LOG01A} [deep-dynamic]`, async () => {
  const m = await memoryLogger([T]);
  m.logger.info({ detail: { a: { b: { c: { d: T } } }, ["k_" + T]: 1 }, extra: T }, "x");
  const { raw, parsed } = await m.lines();
  expect(raw).not.toContain(T);
  const detail = parsed[0]?.detail as Record<string, { b: { c: unknown } }>;
  // Depth counts a=1, b=2, c=3, d=4: the level-4 subtree is replaced (whether the marker sits at c or at c.d).
  const c = detail.a?.b.c as { d?: unknown } | string;
  expect(c === "[dropped]" || (typeof c === "object" && c?.d === "[dropped]"), JSON.stringify(detail)).toBe(true);
  expect(Object.keys(parsed[0] ?? {})).not.toContain("extra");
});

it(`Scenario: ${LOG01A} [secret-key]`, async () => {
  const m = await memoryLogger([K]);
  m.logger.info({ detail: { [K]: 1 } }, "y");
  const { raw, parsed } = await m.lines();
  expect(raw).not.toContain(K);
  expect(Object.keys(parsed[0]?.detail as object)).toEqual(["[REDACTED:known_secret]"]);
});

it(`Scenario: ${LOG01A} [collision]`, async () => {
  const m = await memoryLogger([K1, K2]);
  m.logger.info({ detail: { [K1]: 1, [K2]: 2 } }, "z");
  const { raw, parsed } = await m.lines();
  expect(raw).not.toContain(K1);
  expect(raw).not.toContain(K2);
  expect(Object.entries(parsed[0]?.detail as object)).toEqual([
    ["[REDACTED:known_secret]", 1],
    ["[REDACTED:known_secret]__2", 2],
  ]);
});

it(`Scenario: ${LOG01A} [path]`, async () => {
  const hostHome = ["/", "Users", "/someone"].join("");
  const m = await memoryLogger([]);
  m.logger.info({}, `reading ${hostHome}/proj/x.ts`);
  const { parsed } = await m.lines();
  const msg = String(parsed[0]?.msg);
  expect(msg).not.toContain(hostHome);
  expect(msg === "reading <home>/proj/x.ts" || msg.includes("<path>")).toBe(true);
});

it(`Scenario: ${LOG01A} [error]`, async () => {
  const hostHome = ["/", "Users", "/someone"].join("");
  const key = synth.anthropicKey("log-err");
  const m = await memoryLogger([]);
  const err = new Error(`failed at ${hostHome}/x/y.ts with ${key}`, { cause: new Error("inner cause") });
  m.logger.error({ detail: { err } }, "boom");
  const { raw, parsed } = await m.lines();
  for (const forbidden of ["stack", "cause", hostHome, key, "inner cause"]) expect(raw).not.toContain(forbidden);
  const serialized = (parsed[0]?.detail as { err?: Record<string, unknown> }).err ?? {};
  expect(Object.keys(serialized).sort()).toEqual(expect.arrayContaining(["message", "name"]));
  for (const k of Object.keys(serialized)) expect(["name", "code", "message"]).toContain(k);
});

// ---------- C1-LOG-02a ----------
const LOG02A = "C1-LOG-02a telemetry output is filtered and none is silent";

it(`Scenario: ${LOG02A}`, async () => {
  const createTelemetry = await infra("createTelemetry");
  const tok = synth.token("tel-T", 32);
  const written: string[] = [];
  const consoleTel = createTelemetry("console", { sink: { write: (l: string) => void written.push(l) }, known: [tok] });
  const span = consoleTel.startSpan(`op ${tok}`, { k: tok });
  const err = new Error(`failed with ${tok}`);
  span.recordError(err);
  span.end();
  consoleTel.counter(`c_${tok}`, { l: tok }).inc(1);
  await consoleTel.flush?.();
  const out = written.join("\n");
  expect(out.length).toBeGreaterThan(0);
  expect(out).not.toContain(tok);
  expect(out).not.toContain("stack");
  for (const frame of (err.stack ?? "").split("\n").slice(1)) if (frame.trim()) expect(out).not.toContain(frame.trim());

  const noneWritten: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write");
  const stderr = vi.spyOn(process.stderr, "write");
  try {
    const none = createTelemetry("none", { sink: { write: (l: string) => void noneWritten.push(l) }, known: [tok] });
    expect(() => {
      const s = none.startSpan("op", { k: "v" });
      s.setAttr("a", "b");
      s.recordError(new Error("x"));
      s.end();
      none.counter("c", { l: "v" }).inc(1);
      none.histogram("h", { l: "v" }).observe(1.5);
    }).not.toThrow();
    await none.flush?.();
    expect(noneWritten).toEqual([]);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
});
