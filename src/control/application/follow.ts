// Goal polling follower and shared drain-state evaluator (C7-API-09, design D-5).
// Reusable by future c7c-sse. Always rebuilds drain state from all events since after=0.

export interface FollowTerminal {
  state: "finished" | "stopped";
  detail: string;
  ts: string;
}

export interface DrainState {
  terminal: FollowTerminal | null;
  openWorkerTasks: string[];
  openReviewTasks: string[];
  drained: boolean;
}

export class FollowUnreachableError extends Error {
  constructor(message = "api unreachable") {
    super(message);
    this.name = "FollowUnreachableError";
  }
}

export interface FollowPage {
  events: Record<string, unknown>[];
  next_after: number | null;
  server_now_ms?: number;
}

export interface FollowGoalOptions {
  goalId: string;
  fetchPage: (after: number, limit: number, signal?: AbortSignal) => Promise<FollowPage>;
  onEvent: (event: Record<string, unknown>) => void;
  pageLimit?: number;
  pollIntervalMs?: number;
  drainTimeoutMs?: number;
  unreachableTimeoutMs?: number;
  waitTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
  signal?: AbortSignal;
}

export interface FollowGoalResult {
  terminal: FollowTerminal | null;
  lastSeq: number;
  eventCount: number;
  timedOut: boolean;
  aborted?: boolean;
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function strOrNull(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/**
 * Pure drain evaluator (design D-5). Rebuilds terminal & open task state from the full event sequence.
 * Stops when terminal is reached AND either (a) every enqueued start_worker/run_review has exited/reviewed
 * or (b) `drainTimeoutMs` (default 5000 ms) have elapsed since `terminal.ts`.
 */
export function evaluateDrainState(
  allEvents: readonly Record<string, unknown>[],
  referenceNowMs?: number,
  drainTimeoutMs = 5_000,
): DrainState {
  let terminal: FollowTerminal | null = null;
  const openWorkers = new Set<string>();
  const openReviews = new Set<string>();
  let latestEventMs: number | null = null;

  for (const ev of allEvents) {
    const type = strOrNull(ev["type"]);
    const payload = asObj(ev["payload"]);
    const taskId = strOrNull(payload["task_id"]) ?? strOrNull(ev["task_id"]);
    const ts = strOrNull(ev["ts"]);
    if (ts) {
      const parsed = Date.parse(ts);
      if (Number.isFinite(parsed)) {
        latestEventMs = latestEventMs === null ? parsed : Math.max(latestEventMs, parsed);
      }
    }

    if (type === "outbox.enqueued" && taskId) {
      const kind = strOrNull(payload["kind"]);
      if (kind === "start_worker") openWorkers.add(taskId);
      else if (kind === "run_review") openReviews.add(taskId);
    } else if (type === "worker.exited" && taskId) {
      openWorkers.delete(taskId);
    } else if ((type === "review.passed" || type === "review.rejected") && taskId) {
      openReviews.delete(taskId);
    } else if (type === "goal.finished" && terminal === null) {
      terminal = {
        state: "finished",
        detail: strOrNull(payload["outcome"]) ?? "fixed",
        ts: ts ?? "",
      };
    } else if (type === "goal.stopped" && terminal === null) {
      terminal = {
        state: "stopped",
        detail: strOrNull(payload["reason"]) ?? "internal_error",
        ts: ts ?? "",
      };
    }
  }

  let drained = false;
  if (terminal !== null) {
    if (openWorkers.size === 0 && openReviews.size === 0) {
      drained = true;
    } else {
      const termMs = Date.parse(terminal.ts);
      const clockMs =
        referenceNowMs !== undefined && latestEventMs !== null
          ? Math.max(referenceNowMs, latestEventMs)
          : (referenceNowMs ?? latestEventMs);
      if (Number.isFinite(termMs) && clockMs !== null && clockMs - termMs >= drainTimeoutMs) {
        drained = true;
      }
    }
  }

  return {
    terminal,
    openWorkerTasks: [...openWorkers],
    openReviewTasks: [...openReviews],
    drained,
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableFollowError(err: unknown): boolean {
  if (!err || typeof err !== "object") return true;
  const status = (err as { status?: unknown }).status;
  if (typeof status === "number") {
    return status === 503 || status === 502 || status === 504;
  }
  return true;
}

class WaitBudgetExceeded extends Error {
  constructor() {
    super("follow wait deadline exceeded");
    this.name = "WaitBudgetExceeded";
  }
}

function raceWithWaitBudget<T>(work: Promise<T>, remainingMs: number, ac: AbortController): Promise<T> {
  if (remainingMs <= 0) {
    ac.abort();
    work.catch(() => undefined);
    return Promise.reject(new WaitBudgetExceeded());
  }
  work.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      ac.abort();
      reject(new WaitBudgetExceeded());
    }, remainingMs);
    work.then(
      (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

class FollowAborted extends Error {
  constructor() {
    super("follow aborted");
    this.name = "FollowAborted";
  }
}

function raceWithSignal<T>(work: Promise<T>, signal: AbortSignal | undefined, ac: AbortController): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    ac.abort();
    work.catch(() => undefined);
    return Promise.reject(new FollowAborted());
  }
  work.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      ac.abort();
      reject(new FollowAborted());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (val) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function sleepWithAbort(
  sleepFn: (ms: number) => Promise<void>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(true);
  if (!signal) return sleepFn(ms).then(() => false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve(true);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    sleepFn(ms).then(
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(false);
      },
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(signal.aborted);
      },
    );
  });
}

/**
 * Follows a Goal by polling `GET /v1/goals/{id}/events?after=<last>&limit=500`.
 * Continues immediately when a page is full (`next_after !== null`), otherwise polls every 1 s.
 * Rebuilds drain state from `after=0` on every invocation (design D-5, mutation #14).
 */
export async function followGoal(opts: FollowGoalOptions): Promise<FollowGoalResult> {
  const pageLimit = opts.pageLimit ?? 500;
  const pollIntervalMs = opts.pollIntervalMs ?? 1_000;
  const drainTimeoutMs = opts.drainTimeoutMs ?? 5_000;
  const unreachableTimeoutMs = opts.unreachableTimeoutMs ?? 30_000;
  const sleep = opts.sleep ?? defaultSleep;
  const nowMs = opts.nowMs ?? (() => Date.now());

  const startMs = nowMs();
  const waitDeadlineMs = opts.waitTimeoutMs !== undefined ? startMs + opts.waitTimeoutMs : undefined;
  let after = 0;
  const allEvents: Record<string, unknown>[] = [];
  let firstErrorAtMs: number | null = null;

  for (;;) {
    if (opts.signal?.aborted) {
      return { terminal: null, lastSeq: after, eventCount: allEvents.length, timedOut: false, aborted: true };
    }
    if (waitDeadlineMs !== undefined && nowMs() >= waitDeadlineMs) {
      return { terminal: null, lastSeq: after, eventCount: allEvents.length, timedOut: true };
    }

    let page: FollowPage;
    try {
      const pageAc = new AbortController();
      const onParentAbort = () => pageAc.abort();
      opts.signal?.addEventListener("abort", onParentAbort, { once: true });
      try {
        const fetchPromise = Promise.resolve().then(() => opts.fetchPage(after, pageLimit, pageAc.signal));
        const budgetBounded =
          waitDeadlineMs !== undefined
            ? raceWithWaitBudget(fetchPromise, waitDeadlineMs - nowMs(), pageAc)
            : fetchPromise;
        page = await raceWithSignal(budgetBounded, opts.signal, pageAc);
      } finally {
        opts.signal?.removeEventListener("abort", onParentAbort);
      }
      firstErrorAtMs = null;
    } catch (err) {
      if (err instanceof FollowAborted || opts.signal?.aborted) {
        return { terminal: null, lastSeq: after, eventCount: allEvents.length, timedOut: false, aborted: true };
      }
      if (err instanceof WaitBudgetExceeded) {
        return { terminal: null, lastSeq: after, eventCount: allEvents.length, timedOut: true };
      }
      if (!isRetryableFollowError(err)) throw err;
      const now = nowMs();
      if (firstErrorAtMs === null) firstErrorAtMs = now;
      if (now - firstErrorAtMs >= unreachableTimeoutMs) {
        throw new FollowUnreachableError();
      }
      if (waitDeadlineMs !== undefined && now >= waitDeadlineMs) {
        return { terminal: null, lastSeq: after, eventCount: allEvents.length, timedOut: true };
      }
      const boundedSleep =
        waitDeadlineMs !== undefined ? Math.min(pollIntervalMs, Math.max(1, waitDeadlineMs - now)) : pollIntervalMs;
      if (await sleepWithAbort(sleep, boundedSleep, opts.signal)) {
        return { terminal: null, lastSeq: after, eventCount: allEvents.length, timedOut: false, aborted: true };
      }
      continue;
    }

    for (const ev of page.events) {
      const seq = typeof ev["goal_seq"] === "number" ? ev["goal_seq"] : 0;
      if (seq > after) {
        after = seq;
        allEvents.push(ev);
        opts.onEvent(ev);
      }
    }

    // Always exhaust full pages before evaluating the drain cutoff so late worker.exited
    // events on subsequent pages are never dropped when restarting after terminal state.
    if (page.next_after !== null) {
      continue;
    }

    // Evaluate drain strictly from database event timestamps + authoritative server DB clock
    // (immune to client clock skew/jumps; NEVER close drain early on client wall clock when
    // authoritative DB clock is absent — R12-02 / A1 Imp #2 / A2 Imp #2).
    const drain = evaluateDrainState(allEvents, page.server_now_ms, drainTimeoutMs);

    if (drain.drained) {
      return {
        terminal: drain.terminal,
        lastSeq: after,
        eventCount: allEvents.length,
        timedOut: false,
      };
    }

    if (waitDeadlineMs !== undefined && nowMs() >= waitDeadlineMs) {
      return { terminal: null, lastSeq: after, eventCount: allEvents.length, timedOut: true };
    }

    const sleepMs =
      waitDeadlineMs !== undefined
        ? Math.min(pollIntervalMs, Math.max(1, waitDeadlineMs - nowMs()))
        : pollIntervalMs;
    if (await sleepWithAbort(sleep, sleepMs, opts.signal)) {
      return { terminal: null, lastSeq: after, eventCount: allEvents.length, timedOut: false, aborted: true };
    }
  }
}
