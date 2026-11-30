/** R22-02: one queued lifecycle JSONL row handed to the durable post-reap barrier. */
export interface LifecycleIoRow {
  /** Trusted root every ancestor of `targetPath` is pinned and verified against. */
  readonly trustedRoot: string;
  /** Absolute append target below `trustedRoot`. */
  readonly targetPath: string;
  /** One complete JSONL line including its trailing newline. */
  readonly line: string;
  /** fsync(2) the descriptor once this row reached the kernel. */
  readonly fsync?: boolean;
}

export interface LifecycleIoFlushResult {
  /** `false` when at least one row could not be handed to the kernel (flush incomplete). */
  readonly ok: boolean;
  /** Rows written, synchronously or acknowledged by the worker. */
  readonly written: number;
  /** `true` when the worker never accepted the batch and rows were written synchronously instead. */
  readonly fallback: boolean;
}

export interface LifecycleIoWriter {
  /** Queues a row with zero filesystem I/O (boots the worker in parallel). */
  enqueue(row: LifecycleIoRow): void;
  pending(): number;
  /** Boots the I/O worker ahead of the flush so thread startup never lands inside the flush bound. */
  ensureWorker(): void;
  /** Durable barrier; call only after Group B and escaped descendants are confirmed empty. */
  flush(maxWaitMs: number, syncRows?: readonly LifecycleIoRow[]): Promise<LifecycleIoFlushResult>;
}

export interface LifecycleIoWriterOptions {
  readonly workerScript: string;
  /** Test-only artificial delay (ms) applied by the worker before writing a batch. */
  readonly delayMs?: () => number;
}

export function createLifecycleIoWriter(opts: LifecycleIoWriterOptions): LifecycleIoWriter;
