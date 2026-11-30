// worker.progress identity (C1-CON-07, v6). C6 decides when to sample.
// Same sample_seq is one observation: same tree_hash is a duplicate,
// a different tree_hash is an idempotency conflict. A later return to
// the same tree uses a new sample_seq and is appended.

export type ProgressRetry = "duplicate" | "conflict";

/** `worker.progress:<outbox_id>:<sample_seq>`. */
export function workerProgressKey(outboxId: string, sampleSeq: number): string {
  return `worker.progress:${outboxId}:${sampleSeq}`;
}

/** Next sample_seq is the count of existing worker.progress rows for that outbox, plus one. */
export function nextSampleSeq(existingCount: number): number {
  return existingCount + 1;
}

/**
 * Retry of one observation. `prior` is the event already stored under the same key.
 * Absent prior means the caller should append, not retry.
 */
export function classifyProgressRetry(priorTree: string, nextTree: string): ProgressRetry {
  return priorTree === nextTree ? "duplicate" : "conflict";
}
