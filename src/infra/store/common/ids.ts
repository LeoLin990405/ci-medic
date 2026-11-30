import { ulid } from "ulid";

export function newEventId(timeMs: number, prng?: () => number): string {
  return scopedId("e", timeMs, prng);
}

export function newGoalId(timeMs: number, prng?: () => number): string {
  return scopedId("g", timeMs, prng);
}

export function newOutboxId(timeMs: number, prng?: () => number): string {
  return scopedId("o", timeMs, prng);
}

function scopedId(prefix: string, timeMs: number, prng?: () => number): string {
  const body = prng === undefined ? ulid(timeMs) : ulid(timeMs, prng);
  return `${prefix}_${body}`;
}
