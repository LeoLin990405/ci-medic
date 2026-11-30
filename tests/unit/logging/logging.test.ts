// D8: one log-line shape, shared telemetry filter, bounded logger queue.
// Red on the pre-implementation tree: createLogger / createTelemetry are missing.
import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { jsonLines } from "../../helpers/proc.js";
import { synth } from "../../helpers/synth.js";

const INFRA = "src/infra/index.ts";
const FIELDS = ["ts", "level", "msg", "goal_id", "task_id", "trace_id", "request_id", "detail"];

interface Logger {
  info(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  child(bindings: unknown): Logger;
  flush(): Promise<void>;
}

interface Telemetry {
  startSpan(name: string, attrs?: unknown, parent?: unknown): {
    setAttr(key: string, value: unknown): void;
    recordError(error: unknown): void;
    end(): void;
  };
  counter(name: string, labels?: unknown): { inc(n?: number): void };
  histogram(name: string, labels?: unknown): { observe(v: number): void };
  flush?: () => Promise<void>;
}

async function memoryLogger(known: string[], extra: Record<string, unknown> = {}) {
  const createLogger = await importOrFail<
    (opts: { sink: { write(line: string): void }; known: string[]; level: string }) => Logger
  >(INFRA, "createLogger");
  const written: string[] = [];
  const logger = createLogger({ sink: { write: (line) => void written.push(line) }, known, level: "debug", ...extra });
  return {
    logger,
    async lines() {
      await logger.flush();
      const raw = written.join("\n");
      const parsed = jsonLines(raw);
      for (const row of parsed) expect(Object.keys(row).sort()).toEqual([...FIELDS].sort());
      return { raw, parsed };
    },
  };
}

it("writes eight fields and null correlation ids", async () => {
  const m = await memoryLogger([]);
  m.logger.info({}, "hello");
  const { parsed } = await m.lines();
  expect(parsed).toHaveLength(1);
  expect(parsed[0]).toMatchObject({
    level: "info",
    msg: "hello",
    goal_id: null,
    task_id: null,
    trace_id: null,
    request_id: null,
  });
});

it("keeps a child goal id", async () => {
  const m = await memoryLogger([]);
  m.logger.child({ goal_id: "g_bound" }).info({}, "bound");
  const { parsed } = await m.lines();
  expect(parsed[0]?.goal_id).toBe("g_bound");
});

it("emits a fallback line when filtering throws", async () => {
  const m = await memoryLogger([], { faults: { filterThrows: true } });
  m.logger.child({ goal_id: "g_bound" }).info({ detail: { secret_note: "original content" } }, "original message");
  const { raw, parsed } = await m.lines();
  expect(parsed).toHaveLength(1);
  expect(parsed[0]).toMatchObject({ msg: "log_filter_error", detail: null, goal_id: "g_bound" });
  expect(raw).not.toContain("original");
});

it("drops depth past 3, dynamic keys, and extra fields", async () => {
  const token = synth.token("log-T", 32);
  const m = await memoryLogger([token]);
  m.logger.info({ detail: { a: { b: { c: { d: token } } }, [`k_${token}`]: 1 }, extra: token }, "x");
  const { raw, parsed } = await m.lines();
  expect(raw).not.toContain(token);
  const detail = parsed[0]?.detail as { a?: { b?: { c?: unknown } } };
  const c = detail.a?.b?.c as { d?: unknown } | string;
  expect(c === "[dropped]" || (typeof c === "object" && c?.d === "[dropped]")).toBe(true);
  expect(Object.keys(parsed[0] ?? {})).not.toContain("extra");
});

it("redacts a secret-shaped key", async () => {
  const key = synth.knownKeyShaped("log-K", 24);
  const m = await memoryLogger([key]);
  m.logger.info({ detail: { [key]: 1 } }, "y");
  const { raw, parsed } = await m.lines();
  expect(raw).not.toContain(key);
  expect(Object.keys(parsed[0]?.detail as object)).toEqual(["[REDACTED:known_secret]"]);
});

it("renames keys that collide after redaction", async () => {
  const k1 = synth.knownKeyShaped("log-K1", 24);
  const k2 = synth.knownKeyShaped("log-K2", 24);
  const m = await memoryLogger([k1, k2]);
  m.logger.info({ detail: { [k1]: 1, [k2]: 2 } }, "z");
  const { raw, parsed } = await m.lines();
  expect(raw).not.toContain(k1);
  expect(raw).not.toContain(k2);
  expect(Object.entries(parsed[0]?.detail as object)).toEqual([
    ["[REDACTED:known_secret]", 1],
    ["[REDACTED:known_secret]__2", 2],
  ]);
});

it("rewrites an absolute home path", async () => {
  const m = await memoryLogger([]);
  const home = ["", "Users", "someone"].join("/");
  m.logger.info({}, `reading ${home}/proj/x.ts`);
  const { parsed } = await m.lines();
  const msg = String(parsed[0]?.msg);
  expect(msg).not.toContain(home);
  expect(msg === "reading <home>/proj/x.ts" || msg.includes("<path>")).toBe(true);
});

it("serializes errors as name, code, and message", async () => {
  const key = synth.anthropicKey("log-err");
  const m = await memoryLogger([]);
  const home = ["", "Users", "someone"].join("/");
  const err = new Error(`failed at ${home}/x/y.ts with ${key}`, { cause: new Error("inner cause") });
  m.logger.error({ detail: { err } }, "boom");
  const { raw, parsed } = await m.lines();
  for (const forbidden of ["stack", "cause", home, key, "inner cause"]) expect(raw).not.toContain(forbidden);
  const serialized = (parsed[0]?.detail as { err?: Record<string, unknown> }).err ?? {};
  expect(Object.keys(serialized).sort()).toEqual(expect.arrayContaining(["message", "name"]));
  for (const name of Object.keys(serialized)) expect(["name", "code", "message"]).toContain(name);
});

it("returns from info before the sink write runs", async () => {
  const createLogger = await importOrFail<
    (opts: { sink: { write(line: string): void | Promise<void> }; known: string[]; level: string }) => Logger
  >(INFRA, "createLogger");
  let writes = 0;
  const logger = createLogger({
    sink: {
      write() {
        writes += 1;
      },
    },
    known: [],
    level: "info",
  });
  logger.info({ detail: { n: 1 } }, "hello");
  expect(writes).toBe(0);
  await logger.flush();
  expect(writes).toBe(1);
});

it("stdout sink waits for drain when write returns false", async () => {
  const createStdoutSink = await importOrFail<() => { write(line: string): void | Promise<void> }>(
    "src/infra/stdout-sink.ts",
    "createStdoutSink",
  );
  const write = vi.spyOn(process.stdout, "write").mockImplementation(() => false);
  try {
    const sink = createStdoutSink();
    let settled = false;
    const pending = Promise.resolve(sink.write("hello")).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    process.stdout.emit("drain");
    await pending;
    expect(settled).toBe(true);
    expect(write).toHaveBeenCalledWith("hello\n");
    write.mockImplementation(() => true);
    await Promise.resolve(sink.write("next"));
    expect(write).toHaveBeenCalledWith("next\n");
  } finally {
    write.mockRestore();
  }
});

it("drops lines past the 1000-line queue and reports the count", async () => {
  const createLogger = await importOrFail<
    (opts: { sink: { write(line: string): Promise<void> }; known: string[]; level: string }) => Logger
  >(INFRA, "createLogger");
  const written: string[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let stuck = true;
  const logger = createLogger({
    sink: {
      write(line: string): Promise<void> {
        written.push(line);
        return stuck ? gate : Promise.resolve();
      },
    },
    known: [],
    level: "info",
  });
  const durations: number[] = [];
  for (let i = 0; i < 1500; i += 1) {
    const t0 = performance.now();
    logger.info({ detail: { i } }, "line");
    durations.push(performance.now() - t0);
  }
  expect(Math.max(...durations.slice(1))).toBeLessThan(1);
  stuck = false;
  release();
  await logger.flush();
  const lines = jsonLines(written.join("\n"));
  const normal = lines.filter((line) => line.msg === "line");
  const dropped = lines.filter((line) => line.msg === "log_dropped");
  expect(normal).toHaveLength(1000);
  expect(normal.map((line) => (line.detail as { i: number }).i)).toEqual([...Array(1000).keys()]);
  expect(dropped).toHaveLength(1);
  expect((dropped[0]?.detail as { count?: number } | undefined)?.count).toBe(500);
});

it("filters console telemetry and stays silent for none", async () => {
  const createTelemetry = await importOrFail<(mode: string, opts: { sink: { write(line: string): void }; known: string[] }) => Telemetry>(
    INFRA,
    "createTelemetry",
  );
  const token = synth.token("tel-T", 32);
  const written: string[] = [];
  const consoleTel = createTelemetry("console", { sink: { write: (line) => void written.push(line) }, known: [token] });
  const span = consoleTel.startSpan(`op ${token}`, { k: token });
  const err = new Error(`failed with ${token}`);
  span.recordError(err);
  span.end();
  consoleTel.counter(`c_${token}`, { l: token }).inc(1);
  await consoleTel.flush?.();
  const out = written.join("\n");
  expect(out.length).toBeGreaterThan(0);
  expect(out).not.toContain(token);
  expect(out).not.toContain("stack");
  for (const frame of (err.stack ?? "").split("\n").slice(1)) if (frame.trim()) expect(out).not.toContain(frame.trim());

  const noneWritten: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write");
  const stderr = vi.spyOn(process.stderr, "write");
  try {
    const none = createTelemetry("none", { sink: { write: (line) => void noneWritten.push(line) }, known: [token] });
    expect(() => {
      const quiet = none.startSpan("op", { k: "v" });
      quiet.setAttr("a", "b");
      quiet.recordError(new Error("x"));
      quiet.end();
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
