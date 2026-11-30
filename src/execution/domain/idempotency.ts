// Deterministic event idempotency keys for Execution and Review (design D-11, R40a, R46).

export const EXECUTION_IDEM_KEYS = {
  workerStarted(outboxId: string): string {
    return `${outboxId}:worker.started`;
  },
  workerOutput(outboxId: string, lineNo: number): string {
    return `${outboxId}:worker.output:${lineNo}`;
  },
  workerProgress(outboxId: string, sampleSeq: number): string {
    return `worker.progress:${outboxId}:${sampleSeq}`;
  },
  guardEscalated(outboxId: string, detector: string): string {
    return `${outboxId}:guard:${detector}`;
  },
  workerExited(startOutboxId: string): string {
    return `${startOutboxId}:worker.exited`;
  },
  taskEvidence(outboxId: string): string {
    return `${outboxId}:task.evidence`;
  },
  reviewStarted(outboxId: string): string {
    return `${outboxId}:review.started`;
  },
  reviewResult(reviewOutboxId: string): string {
    return `${reviewOutboxId}:review.result`;
  },
} as const;
