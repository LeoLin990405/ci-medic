// Telemetry port. `console` writes filtered lines through the logger queue.
// `none` calls nothing and writes nothing. OTel is c8b.
import { createLogger, type LogSink } from "./logger.js";

export interface Span {
  setAttr(key: string, value: unknown): void;
  recordError(error: unknown): void;
  end(): void;
}

export interface Telemetry {
  startSpan(name: string, attrs?: unknown, parent?: unknown): Span;
  counter(name: string, labels?: unknown): { inc(n?: number): void };
  histogram(name: string, labels?: unknown): { observe(v: number): void };
  flush(): Promise<void>;
}

export function createTelemetry(mode: "console" | "none", opts: { sink: LogSink; known: readonly string[] }): Telemetry {
  if (mode === "none") {
    const span: Span = { setAttr() {}, recordError() {}, end() {} };
    return {
      startSpan() {
        return span;
      },
      counter() {
        return { inc() {} };
      },
      histogram() {
        return { observe() {} };
      },
      flush() {
        return Promise.resolve();
      },
    };
  }

  const logger = createLogger({ sink: opts.sink, known: opts.known, level: "debug" });

  return {
    startSpan(name, attrs) {
      const bag: Record<string, unknown> = {};
      if (attrs && typeof attrs === "object" && !Array.isArray(attrs)) Object.assign(bag, attrs);
      let recorded: unknown;
      return {
        setAttr(key, value) {
          bag[key] = value;
        },
        recordError(error) {
          recorded = error;
        },
        end() {
          const detail: Record<string, unknown> = { name, attrs: bag };
          if (recorded !== undefined) detail.error = recorded;
          logger.info({ detail }, "span");
        },
      };
    },
    counter(name, labels) {
      return {
        inc(n) {
          logger.info({ detail: { name, labels: asRecord(labels), n: n ?? 1 } }, "counter");
        },
      };
    },
    histogram(name, labels) {
      return {
        observe(v) {
          logger.info({ detail: { name, labels: asRecord(labels), v } }, "histogram");
        },
      };
    },
    flush: () => logger.flush(),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}
