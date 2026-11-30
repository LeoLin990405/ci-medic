// C1 port fakes. createFakeLogger still records the call object as `detail`,
// so `warn({ flag }, "flag_eval_failed")` keeps `detail.flag` for C1-FLAG-01b.

const SECRET_KEYS = [
  "DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "CIMEDIC_TOKEN_VIEWER",
  "CIMEDIC_TOKEN_OPERATOR",
  "CIMEDIC_TOKEN_ADMIN",
] as const;

const ID_KEYS = ["goal_id", "task_id", "trace_id", "request_id"] as const;
type IdKey = (typeof ID_KEYS)[number];

export interface FakeSecretProvider {
  get(name: string): string | undefined;
  allValues(): string[];
}

export function createFakeSecretProvider(env: Record<string, string | undefined>): FakeSecretProvider {
  const values = new Map<string, string>();
  for (const key of SECRET_KEYS) {
    const value = env[key];
    if (typeof value === "string" && value.length > 0) values.set(key, value);
  }
  return {
    get(name: string): string | undefined {
      return values.get(name);
    },
    allValues(): string[] {
      return SECRET_KEYS.flatMap((key) => {
        const value = values.get(key);
        return value === undefined ? [] : [value];
      });
    },
  };
}

export interface FakeClock {
  now(): string;
  failWith(cause: unknown): void;
}

export function createFakeClock(): FakeClock {
  let failed = false;
  return {
    now(): string {
      if (failed) {
        const error = new Error("clock unavailable");
        error.name = "ClockUnavailable";
        (error as Error & { code: string }).code = "ClockUnavailable";
        throw error;
      }
      return "2020-01-01T00:00:00.000Z";
    },
    failWith(_cause: unknown): void {
      failed = true;
    },
  };
}

export interface FakeFlags {
  isEnabled(name: string): boolean;
  flagsSnapshot(): Record<string, boolean>;
}

export function createFakeFlags(values: Record<string, boolean>): FakeFlags {
  const snapshot = { ...values };
  return {
    isEnabled(name: string): boolean {
      return snapshot[name] === true;
    },
    flagsSnapshot(): Record<string, boolean> {
      return { ...snapshot };
    },
  };
}

export interface FakeTelemetryEvent {
  kind: string;
  name: string;
  attrs?: Record<string, unknown>;
  labels?: Record<string, unknown>;
  error?: unknown;
  n?: number;
  v?: number;
}

export interface FakeTelemetry {
  events: FakeTelemetryEvent[];
  startSpan(name: string, attrs?: unknown, parent?: unknown): {
    setAttr(key: string, value: unknown): void;
    recordError(error: unknown): void;
    end(): void;
  };
  counter(name: string, labels?: unknown): { inc(n?: number): void };
  histogram(name: string, labels?: unknown): { observe(v: number): void };
  flush(): Promise<void>;
}

export function createFakeTelemetry(): FakeTelemetry {
  const events: FakeTelemetryEvent[] = [];
  return {
    events,
    startSpan(name, attrs) {
      const bag = asRecord(attrs);
      let error: unknown;
      return {
        setAttr(key, value) {
          bag[key] = value;
        },
        recordError(next) {
          error = next;
        },
        end() {
          const row: FakeTelemetryEvent = { kind: "span", name, attrs: bag };
          if (error !== undefined) row.error = error;
          events.push(row);
        },
      };
    },
    counter(name, labels) {
      return {
        inc(n) {
          events.push({ kind: "counter", name, labels: asRecord(labels), n: n ?? 1 });
        },
      };
    },
    histogram(name, labels) {
      return {
        observe(v) {
          events.push({ kind: "histogram", name, labels: asRecord(labels), v });
        },
      };
    },
    flush() {
      return Promise.resolve();
    },
  };
}

export interface FakeLogRecord {
  level: string;
  msg: string;
  detail?: Record<string, unknown>;
  goal_id?: string | null;
  task_id?: string | null;
  trace_id?: string | null;
  request_id?: string | null;
}

export interface FakeLogger {
  records: FakeLogRecord[];
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  child(bindings: unknown): FakeLogger;
}

export function createFakeLogger(): FakeLogger {
  const records: FakeLogRecord[] = [];
  return bind(records, {});
}

function bind(records: FakeLogRecord[], bindings: Record<string, unknown>): FakeLogger {
  const push = (level: string, obj: unknown, msg?: string): void => {
    const row: FakeLogRecord = { level, msg: "" };
    if (typeof obj === "string" && msg === undefined) row.msg = obj;
    else {
      row.msg = msg ?? "";
      if (obj !== null && typeof obj === "object" && !Array.isArray(obj)) row.detail = obj as Record<string, unknown>;
    }
    for (const key of ID_KEYS) {
      const value = bindings[key];
      if (typeof value === "string" || value === null) row[key] = value;
    }
    records.push(row);
  };
  return {
    records,
    debug(obj, msg) {
      push("debug", obj, msg);
    },
    info(obj, msg) {
      push("info", obj, msg);
    },
    warn(obj, msg) {
      push("warn", obj, msg);
    },
    error(obj, msg) {
      push("error", obj, msg);
    },
    child(next) {
      const merged: Record<string, unknown> = { ...bindings };
      if (next && typeof next === "object") Object.assign(merged, next);
      return bind(records, merged);
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return { ...(value as Record<string, unknown>) };
  return {};
}
