// Per-provider per-host circuit breaker registry shared within one host process (C5-LLM-02).

import type { LLMErrorKind, MonotonicClock } from "../ports/ports.js";

export type BreakerState = "closed" | "open" | "half_open";

export interface BreakerKey {
  providerId: string;
  hostKey: string;
}

export type BreakerSlot =
  | { ok: true; isProbe: boolean; generation: number }
  | { ok: false };

interface Entry {
  state: BreakerState;
  consecutiveFailures: number;
  openedAt: number;
  probeInFlight: boolean;
  generation: number;
}

const FAILURE_THRESHOLD = 5;
const DEFAULT_OPEN_DURATION_MS = 30_000;

const COUNTED_FAILURE_KINDS: ReadonlySet<LLMErrorKind> = new Set([
  "http_5xx",
  "http_429",
  "unknown_outcome",
  "pre_send_connection",
]);

function mapKey(key: BreakerKey): string {
  return `${key.providerId}::${key.hostKey}`;
}

/** One process-wide registry. The host composition root calls this by name. */
export function createBreakerRegistry(clock?: MonotonicClock, openDurationMs?: number): BreakerRegistry {
  return new BreakerRegistry(clock, openDurationMs);
}

export class BreakerRegistry {
  private readonly clock: MonotonicClock;
  private readonly openDurationMs: number;
  private readonly entries = new Map<string, Entry>();

  constructor(clock?: MonotonicClock, openDurationMs = DEFAULT_OPEN_DURATION_MS) {
    this.clock = clock ?? { now: () => performance.now() };
    this.openDurationMs = openDurationMs;
  }

  private getOrCreate(key: BreakerKey): Entry {
    const k = mapKey(key);
    let entry = this.entries.get(k);
    if (!entry) {
      entry = {
        state: "closed",
        consecutiveFailures: 0,
        openedAt: 0,
        probeInFlight: false,
        generation: 1,
      };
      this.entries.set(k, entry);
    }
    return entry;
  }

  getState(key: BreakerKey): BreakerState {
    return this.getOrCreate(key).state;
  }

  /** Returns the current monotonic breaker generation for stale-attempt isolation (R10-04). */
  getGeneration(key: BreakerKey): number {
    return this.getOrCreate(key).generation;
  }

  /** Non-claiming availability check (used before counting or during retry back-off). */
  isOpenOrProbeBusy(key: BreakerKey, nowMs?: number): boolean {
    const now = nowMs ?? this.clock.now();
    const entry = this.getOrCreate(key);
    if (entry.state === "closed") return false;
    if (entry.state === "open") {
      return now - entry.openedAt < this.openDurationMs;
    }
    return entry.probeInFlight;
  }

  /**
   * Atomically claims a send slot immediately before sending an attempt (after deadline, budget,
   * and credential checks have passed). Only one half-open probe is admitted at a time.
   */
  tryClaimSendSlot(key: BreakerKey, nowMs?: number): BreakerSlot {
    const now = nowMs ?? this.clock.now();
    const entry = this.getOrCreate(key);
    if (entry.state === "closed") {
      return { ok: true, isProbe: false, generation: entry.generation };
    }
    if (entry.state === "open") {
      if (now - entry.openedAt < this.openDurationMs) {
        return { ok: false };
      }
      entry.state = "half_open";
      entry.probeInFlight = true;
      entry.generation += 1;
      return { ok: true, isProbe: true, generation: entry.generation };
    }
    // half_open
    if (entry.probeInFlight) {
      return { ok: false };
    }
    entry.probeInFlight = true;
    entry.generation += 1;
    return { ok: true, isProbe: true, generation: entry.generation };
  }

  /** Releases a claimed probe slot when the request was never actually sent (zero-outbound). */
  releaseUnsentSlot(key: BreakerKey, slot: Extract<BreakerSlot, { ok: true }>, nowMs?: number): void {
    const now = nowMs ?? this.clock.now();
    const entry = this.getOrCreate(key);
    if (slot.generation !== entry.generation) return;
    if (slot.isProbe && entry.state === "half_open") {
      entry.probeInFlight = false;
      entry.state = "open";
      entry.openedAt = now - this.openDurationMs;
      entry.generation += 1;
    }
  }

  recordSuccess(key: BreakerKey, slot: Extract<BreakerSlot, { ok: true }>): void {
    const entry = this.getOrCreate(key);
    if (slot.generation !== entry.generation) return;
    const wasHalfOpen = entry.state === "half_open";
    entry.state = "closed";
    entry.consecutiveFailures = 0;
    entry.probeInFlight = false;
    if (wasHalfOpen) {
      entry.generation += 1;
    }
  }

  recordFailure(
    key: BreakerKey,
    slot: Extract<BreakerSlot, { ok: true }>,
    kind: LLMErrorKind,
    nowMs?: number,
  ): void {
    const now = nowMs ?? this.clock.now();
    const entry = this.getOrCreate(key);
    if (slot.generation !== entry.generation) return;
    if (!COUNTED_FAILURE_KINDS.has(kind)) {
      if (slot.isProbe) {
        this.releaseUnsentSlot(key, slot, now);
      }
      return;
    }
    if (slot.isProbe) {
      entry.state = "open";
      entry.openedAt = now;
      entry.probeInFlight = false;
      entry.generation += 1;
      return;
    }
    if (entry.state === "closed") {
      entry.consecutiveFailures += 1;
      if (entry.consecutiveFailures >= FAILURE_THRESHOLD) {
        entry.state = "open";
        entry.openedAt = now;
        entry.probeInFlight = false;
        entry.generation += 1;
      }
    }
  }

  /**
   * R10-04 (A2 #4 / C5-LLM-02a [connection] + C5-LLM-02c):
   * Counts a zero-byte pre-write connection/handshake failure ONLY when the breaker is STILL
   * `closed` in the exact `attemptStartGeneration` observed when the attempt started.
   * NEVER claims a half-open probe slot, NEVER transitions `open -> half_open`, and NEVER
   * resets `openedAt` or increments failures in a newer generation.
   */
  recordPreWriteConnectionFailure(
    key: BreakerKey,
    attemptStartGeneration: number,
    kind: LLMErrorKind,
    nowMs?: number,
  ): void {
    if (!COUNTED_FAILURE_KINDS.has(kind)) return;
    const now = nowMs ?? this.clock.now();
    const entry = this.getOrCreate(key);
    if (entry.state !== "closed") return;
    if (entry.generation !== attemptStartGeneration) return;
    entry.consecutiveFailures += 1;
    if (entry.consecutiveFailures >= FAILURE_THRESHOLD) {
      entry.state = "open";
      entry.openedAt = now;
      entry.probeInFlight = false;
      entry.generation += 1;
    }
  }

  /**
   * Counts a failed token-count request in the provider/host breaker without claiming the
   * completion half-open probe slot. The request-start generation prevents an older count
   * response from mutating a breaker that another attempt has since opened or recovered.
   * A failure started in an expired open generation may renew that open window once; if a real
   * completion probe has started, its newer generation wins.
   */
  recordCountFailure(
    key: BreakerKey,
    attemptStartGeneration: number,
    kind: LLMErrorKind,
    nowMs?: number,
  ): void {
    if (!COUNTED_FAILURE_KINDS.has(kind)) return;
    const now = nowMs ?? this.clock.now();
    const entry = this.getOrCreate(key);
    if (entry.generation !== attemptStartGeneration) return;
    if (entry.state === "closed") {
      entry.consecutiveFailures += 1;
      if (entry.consecutiveFailures >= FAILURE_THRESHOLD) {
        entry.state = "open";
        entry.openedAt = now;
        entry.probeInFlight = false;
        entry.generation += 1;
      }
      return;
    }
    if (entry.state === "open" && now - entry.openedAt >= this.openDurationMs) {
      // The count request started while this exact open generation was expired. Do not claim the
      // probe slot; renew only once so concurrent/stale count failures cannot extend it again.
      entry.openedAt = now;
      entry.generation += 1;
    }
  }

  /** On probe abort: return to `open` with zero remaining wait so the next turn may probe immediately. */
  recordProbeAbort(key: BreakerKey, slot: Extract<BreakerSlot, { ok: true }>, nowMs?: number): void {
    const now = nowMs ?? this.clock.now();
    const entry = this.getOrCreate(key);
    if (slot.generation !== entry.generation) return;
    if (slot.isProbe) {
      entry.state = "open";
      entry.openedAt = now - this.openDurationMs;
      entry.probeInFlight = false;
      entry.generation += 1;
    }
  }
}
