// Process lifecycle recorder (C6-TR-12, design D-8, C8 U4-23, R-C7r4b2-03).
import path from "node:path";
import { redact } from "../../../shared-kernel/index.js";
import { readBoundedRegularFileWithin, safeAppendFileWithin, safeAppendFileWithinAsync } from "../fs/safe-fs.js";

const MAX_LIFECYCLE_READ_BYTES = 16 * 1024 * 1024;

export type LifecycleReadResult =
  | { readonly status: "missing" }
  | { readonly status: "ok"; readonly records: LifecycleRecord[] }
  | { readonly status: "corrupt"; readonly detail: string };

export type LifecycleKind = "notified" | "start" | "exec_failed" | "signal" | "exit" | "refused";
export type LifecycleRole = "worker" | "review" | "precheck";
export type LifecycleSource = "supervisor" | "process";

export type LifecyclePhase = "base" | "head";

export interface LifecycleRecord {
  readonly kind: LifecycleKind;
  readonly role: LifecycleRole;
  readonly goal_id: string | null;
  readonly task_id: string | null;
  readonly outbox_id: string | null;
  // R20-04 (A2 #4 / C6-REV-08c): explicit review phase. Legacy untagged rows are treated as `base`.
  readonly phase?: LifecyclePhase;
  readonly pgid: number | null;
  readonly argv?: readonly string[];
  readonly signal?: string | null;
  readonly source: LifecycleSource;
  readonly exit_code?: number | null;
  readonly reason?: string;
  readonly monotonic_ms: number;
  readonly wall_ts: string;
}

export interface AppendLifecycleOptions {
  readonly precheckKey?: string;
  readonly knownSecrets?: readonly string[];
  readonly fsync?: boolean;
}

export interface ReadLifecycleOptions {
  readonly task_id?: string;
}

function redactArgvList(argv: readonly string[], knownSecrets?: readonly string[]): string[] {
  const known = knownSecrets ?? [];
  return argv.map((item) => redact(item, known).text);
}

export function lifecycleFilePath(dataDir: string, goalId: string): string {
  return path.join(dataDir, "lifecycle", `${goalId}.jsonl`);
}

export function precheckLifecycleFilePath(dataDir: string, precheckKey: string): string {
  return path.join(dataDir, "lifecycle", `precheck-${precheckKey}.jsonl`);
}

export function appendLifecycleEvent(
  dataDir: string,
  row: LifecycleRecord,
  options?: AppendLifecycleOptions,
): void {
  const filePath =
    row.role === "precheck"
      ? precheckLifecycleFilePath(dataDir, options?.precheckKey ?? row.outbox_id ?? "run")
      : lifecycleFilePath(dataDir, row.goal_id ?? "unknown");

  const sanitized: LifecycleRecord =
    row.argv !== undefined
      ? { ...row, argv: redactArgvList(row.argv, options?.knownSecrets) }
      : row;

  safeAppendFileWithin(
    dataDir,
    filePath,
    `${JSON.stringify(sanitized)}\n`,
    options?.fsync ? { fsync: true } : undefined,
  );
}

export async function appendLifecycleEventAsync(
  dataDir: string,
  row: LifecycleRecord,
  options?: AppendLifecycleOptions,
): Promise<void> {
  const filePath =
    row.role === "precheck"
      ? precheckLifecycleFilePath(dataDir, options?.precheckKey ?? row.outbox_id ?? "run")
      : lifecycleFilePath(dataDir, row.goal_id ?? "unknown");

  const sanitized: LifecycleRecord =
    row.argv !== undefined
      ? { ...row, argv: redactArgvList(row.argv, options?.knownSecrets) }
      : row;

  await safeAppendFileWithinAsync(
    dataDir,
    filePath,
    `${JSON.stringify(sanitized)}\n`,
    options?.fsync ? { fsync: true } : undefined,
  );
}

export function hostMonotonicMs(): number {
  const hrtime = (process as unknown as { hrtime?: { bigint?: () => bigint } }).hrtime;
  if (hrtime && typeof hrtime.bigint === "function") {
    return Number(hrtime.bigint() / 1_000_000n);
  }
  return Date.now();
}

function causalLifecycleRank(row: LifecycleRecord): number {
  if (row.kind === "notified") return 10;
  if (row.kind === "start") return 20;
  if (row.kind === "refused" || row.kind === "exec_failed") return 25;
  if (row.kind === "signal") {
    if (row.signal === "SIGTERM") return 30;
    return 40;
  }
  if (row.kind === "exit") {
    return row.source === "process" ? 50 : 60;
  }
  return 70;
}

function parseJsonlBounded(dataDir: string, filePath: string): LifecycleReadResult {
  const read = readBoundedRegularFileWithin(dataDir, filePath, MAX_LIFECYCLE_READ_BYTES);
  if (!read.ok) {
    if (read.code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "corrupt", detail: read.code };
  }
  const raw = Buffer.from(read.bytes).toString("utf8");
  const indexed: Array<{ readonly row: LifecycleRecord; readonly index: number }> = [];
  let idx = 0;
  try {
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = JSON.parse(trimmed) as LifecycleRecord;
      if (!parsed || typeof parsed !== "object" || typeof parsed.kind !== "string") {
        return { status: "corrupt", detail: "malformed_lifecycle_row" };
      }
      indexed.push({ row: parsed, index: idx });
      idx += 1;
    }
  } catch {
    return { status: "corrupt", detail: "invalid_json" };
  }
  indexed.sort((a, b) => {
    const dt = a.row.monotonic_ms - b.row.monotonic_ms;
    if (dt !== 0) return dt;
    const dr = causalLifecycleRank(a.row) - causalLifecycleRank(b.row);
    if (dr !== 0) return dr;
    return a.index - b.index;
  });
  return { status: "ok", records: indexed.map((item) => item.row) };
}

export function readLifecycleStateFromDir(
  dataDir: string,
  goalId: string,
  opts?: ReadLifecycleOptions,
): LifecycleReadResult {
  const res = parseJsonlBounded(dataDir, lifecycleFilePath(dataDir, goalId));
  if (res.status !== "ok") return res;
  if (opts?.task_id !== undefined) {
    return { status: "ok", records: res.records.filter((r) => r.task_id === opts.task_id) };
  }
  return res;
}

export function readLifecycleFromDir(
  dataDir: string,
  goalId: string,
  opts?: ReadLifecycleOptions,
): LifecycleRecord[] {
  const res = readLifecycleStateFromDir(dataDir, goalId, opts);
  return res.status === "ok" ? res.records : [];
}

export function readPrecheckLifecycle(dataDir: string, precheckKey: string): LifecycleRecord[] {
  const res = parseJsonlBounded(dataDir, precheckLifecycleFilePath(dataDir, precheckKey));
  return res.status === "ok" ? res.records : [];
}

export function hasLifecycleNotifiedOrStart(
  dataDir: string,
  goalId: string,
  outboxId: string,
  phase?: LifecyclePhase,
): boolean {
  const rows = readLifecycleFromDir(dataDir, goalId);
  return rows.some(
    (row) =>
      row.outbox_id === outboxId &&
      (row.kind === "notified" || row.kind === "start") &&
      // R20-04 (A2 #4): phase-isolated custody — a head query must never match base-phase evidence.
      // Legacy untagged rows count as `base` only.
      (phase === undefined || (row.phase ?? "base") === phase),
  );
}
