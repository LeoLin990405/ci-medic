// Logger port. Calls return without waiting for the sink.
// At most 1000 lines are in flight or queued; newer lines are counted and
// reported once the sink accepts another write.
import { filterNode, filterString } from "./log-filter.js";

export interface LogSink {
  write(line: string): void | Promise<void>;
}

export interface Logger {
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  child(bindings: unknown): Logger;
  flush(): Promise<void>;
}

export interface LoggerOptions {
  sink: LogSink;
  known: readonly string[];
  level: string;
  faults?: { filterThrows?: boolean };
  clock?: { now(): string };
}

const RANK: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const ID_KEYS = ["goal_id", "task_id", "trace_id", "request_id"] as const;
type IdKey = (typeof ID_KEYS)[number];
type Ids = Record<IdKey, string | null>;

const CAPACITY = 1000;

interface PendingLine {
  kind: "line";
  level: string;
  obj: unknown;
  msg: string | undefined;
  ids: Ids;
}

interface ReadyLine {
  kind: "ready";
  line: string;
}

type Pending = PendingLine | ReadyLine;

export function createLogger(opts: LoggerOptions): Logger {
  const min = RANK[opts.level] ?? RANK.info ?? 20;
  const queue: Pending[] = [];
  let inflight = false;
  let dropped = 0;
  let scheduled = false;
  let drainWait: Promise<void> = Promise.resolve();

  const clockNow = (): string => opts.clock?.now() ?? new Date().toISOString();

  function droppedLine(count: number): string {
    return JSON.stringify({
      ts: clockNow(),
      level: "warn",
      msg: "log_dropped",
      goal_id: null,
      task_id: null,
      trace_id: null,
      request_id: null,
      detail: { count },
    });
  }

  function render(job: Pending): string {
    if (job.kind === "ready") return job.line;
    return formatLine(job.level, job.obj, job.msg, job.ids);
  }

  function pump(): void {
    if (inflight) return;
    if (queue.length === 0 && dropped > 0) {
      const count = dropped;
      dropped = 0;
      queue.push({ kind: "ready", line: droppedLine(count) });
    }
    const job = queue.shift();
    if (job === undefined) return;
    inflight = true;
    let result: void | Promise<void>;
    try {
      result = opts.sink.write(render(job));
    } catch {
      result = undefined;
    }
    drainWait = Promise.resolve(result).then(
      () => {
        inflight = false;
        pump();
      },
      () => {
        inflight = false;
        pump();
      },
    );
  }

  function schedulePump(): void {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      pump();
    });
  }

  function emit(level: string, obj: unknown, msg: string | undefined, ids: Ids): void {
    if ((RANK[level] ?? 100) < min) return;
    // A full queue only increments the drop count. Copy detail at the call
    // so a later mutation cannot change the line the pump formats.
    const pending = queue.length + (inflight ? 1 : 0);
    if (pending >= CAPACITY) {
      dropped += 1;
      return;
    }
    let copied: unknown;
    try {
      copied = snapshotInput(obj);
    } catch {
      queue.push({ kind: "line", level, obj: undefined, msg: "log_filter_error", ids });
      schedulePump();
      return;
    }
    queue.push({ kind: "line", level, obj: copied, msg, ids });
    schedulePump();
  }

  function formatLine(level: string, obj: unknown, msg: string | undefined, ids: Ids): string {
    const ts = clockNow();
    try {
      if (opts.faults?.filterThrows) throw new Error("injected");
      let message = "";
      let detail: unknown = null;
      if (typeof obj === "string" && msg === undefined) message = obj;
      else if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        message = msg ?? "";
        if ("detail" in obj) detail = filterNode(obj.detail, 0, opts.known);
      } else {
        message = msg ?? "";
      }
      const filtered: Ids = {
        goal_id: ids.goal_id === null ? null : filterString(ids.goal_id, opts.known),
        task_id: ids.task_id === null ? null : filterString(ids.task_id, opts.known),
        trace_id: ids.trace_id === null ? null : filterString(ids.trace_id, opts.known),
        request_id: ids.request_id === null ? null : filterString(ids.request_id, opts.known),
      };
      return JSON.stringify({
        ts,
        level,
        msg: filterString(message, opts.known),
        goal_id: filtered.goal_id,
        task_id: filtered.task_id,
        trace_id: filtered.trace_id,
        request_id: filtered.request_id,
        detail,
      });
    } catch {
      const safe = (value: string | null): string | null => {
        if (value === null) return null;
        try {
          return filterString(value, opts.known);
        } catch {
          return null;
        }
      };
      return JSON.stringify({
        ts,
        level,
        msg: "log_filter_error",
        goal_id: safe(ids.goal_id),
        task_id: safe(ids.task_id),
        trace_id: safe(ids.trace_id),
        request_id: safe(ids.request_id),
        detail: null,
      });
    }
  }

  function flush(): Promise<void> {
    const wait = (): Promise<void> => {
      scheduled = false;
      pump();
      if (!inflight && queue.length === 0 && dropped === 0) return Promise.resolve();
      return drainWait.then(wait, wait);
    };
    return wait();
  }

  function make(ids: Ids): Logger {
    return {
      debug(obj, msg) {
        emit("debug", obj, msg, ids);
      },
      info(obj, msg) {
        emit("info", obj, msg, ids);
      },
      warn(obj, msg) {
        emit("warn", obj, msg, ids);
      },
      error(obj, msg) {
        emit("error", obj, msg, ids);
      },
      child(bindings) {
        return make(mergeIds(ids, bindings));
      },
      flush,
    };
  }

  return make({ goal_id: null, task_id: null, trace_id: null, request_id: null });
}

function cloneDetail(value: unknown, depth: number): unknown {
  if (value instanceof Error) {
    const copy = new Error(value.message);
    copy.name = value.name;
    const code = (value as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") (copy as { code?: unknown }).code = code;
    return copy;
  }
  if (value === null || typeof value !== "object" || depth >= 8) return value;
  if (Array.isArray(value)) return value.map((item) => cloneDetail(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) out[key] = cloneDetail((value as Record<string, unknown>)[key], depth + 1);
  return out;
}

/** Plain objects are copied. `detail` is copied deep so the caller can reuse it. */
function snapshotInput(obj: unknown): unknown {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const rec = obj as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(rec, "detail")) return { ...rec };
  return { ...rec, detail: cloneDetail(rec.detail, 0) };
}

function mergeIds(base: Ids, bindings: unknown): Ids {
  const next: Ids = {
    goal_id: base.goal_id,
    task_id: base.task_id,
    trace_id: base.trace_id,
    request_id: base.request_id,
  };
  if (!bindings || typeof bindings !== "object") return next;
  const rec = bindings as Record<string, unknown>;
  for (const key of ID_KEYS) {
    const value = rec[key];
    if (typeof value === "string") next[key] = value;
    else if (value === null) next[key] = null;
  }
  return next;
}
