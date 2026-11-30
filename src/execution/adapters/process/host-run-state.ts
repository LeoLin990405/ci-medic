// Host-owned durable per-outbox run state strictly OUTSIDE child-writable workspaces/, reviews/, and <metaDir>
// (`<dataDir>/.host-run-state/<outboxId>.json`, 0700 dir / 0600 file, denied read/write in macOS Seatbelt).
// Binds confinement mode (`write_confinement`), custody key trust (`key_source`, `trust_disk_ledger`),
// durable pre-go release evidence (`released`, `custody_required`), and L0 unresolved state so child-writable
// `.cimedic/<outboxId>` files can NEVER spoof confinement or evade mandatory custody verification (R16-03, R16-04).
import fs from "node:fs";
import path from "node:path";
import type { HostRunStateReadResult, HostRunStateRecord } from "../../ports/runtime.js";
import {
  atomicSafeWriteFile,
  ensureSafeDirWithin,
  readBoundedRegularFileWithin,
  safeUnlinkFileWithin,
} from "../fs/safe-fs.js";
import { readLifecycleFromDir } from "../lifecycle/recorder.js";
import { isReviewHeadCustodyOutboxId, reviewHeadCustodyOutboxId } from "../../domain/review-phase-custody.js";

export const HOST_RUN_STATE_DIRNAME = ".host-run-state";
export const HOST_EXIT_AUDIT_PENDING_DIRNAME = ".host-exit-audit-pending";

const MAX_HOST_RUN_STATE_BYTES = 32 * 1024;
const SAFE_HOST_RUN_STATE_ID_RE = /^[A-Za-z0-9._:-]{1,160}$/;

export function isSafeHostRunStateId(outboxId: string): boolean {
  return (
    typeof outboxId === "string" &&
    outboxId.length > 0 &&
    outboxId.length <= 160 &&
    outboxId !== "." &&
    outboxId !== ".." &&
    !outboxId.includes("..") &&
    !outboxId.includes("/") &&
    !outboxId.includes("\\") &&
    SAFE_HOST_RUN_STATE_ID_RE.test(outboxId)
  );
}

export function resolveHostRunStateDir(dataDir: string): string {
  return path.join(path.resolve(dataDir), HOST_RUN_STATE_DIRNAME);
}

function parseHostRunStateObject(raw: string): HostRunStateRecord | null {
  let parsed: Record<string, unknown>;
  try {
    const val = JSON.parse(raw) as unknown;
    if (!val || typeof val !== "object" || Array.isArray(val)) return null;
    parsed = val as Record<string, unknown>;
  } catch {
    return null;
  }
  if (parsed["v"] !== 1) return null;
  if (typeof parsed["outbox_id"] !== "string" || !isSafeHostRunStateId(parsed["outbox_id"])) return null;
  if (typeof parsed["goal_id"] !== "string" || parsed["goal_id"].length === 0) return null;
  if (typeof parsed["task_id"] !== "string" || parsed["task_id"].length === 0) return null;
  if (parsed["role"] !== "worker" && parsed["role"] !== "review" && parsed["role"] !== "precheck") return null;
  if (typeof parsed["meta_dir"] !== "string" || parsed["meta_dir"].length === 0) return null;
  if (parsed["write_confinement"] !== "seatbelt" && parsed["write_confinement"] !== "none") return null;
  if (parsed["key_source"] !== "memory" && parsed["key_source"] !== "disk") return null;
  if (typeof parsed["trust_disk_ledger"] !== "boolean") return null;
  if (typeof parsed["custody_required"] !== "boolean") return null;
  if (typeof parsed["released"] !== "boolean") return null;

  // R17-01 (A1 C1): On a same-UID host, `.host-run-state` JSON on disk can NEVER independently prove
  // write-confinement across processes (an unconfined `write_confinement="none"` same-UID Worker can
  // rewrite any same-UID file). Never authorize cross-process disk custody ledgers from disk JSON!
  const trustDiskLedger = false;

  const optPositiveInt = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isInteger(v) && v > 1 ? v : undefined;
  const optNonEmptyStr = (v: unknown): string | undefined =>
    typeof v === "string" && v.length > 0 ? v : undefined;

  const launcherPid = optPositiveInt(parsed["launcher_pid"]);
  const launcherStart = optNonEmptyStr(parsed["launcher_start"]);
  const pgidA = optPositiveInt(parsed["pgid_A"]);
  const pgidB = optPositiveInt(parsed["pgid_B"]);
  const leaderPid = optPositiveInt(parsed["leader_pid"]);
  const leaderStart = optNonEmptyStr(parsed["leader_start"]);
  const releasedAt = optNonEmptyStr(parsed["released_at"]);
  const l0State =
    parsed["l0_state"] === "armed" ||
    parsed["l0_state"] === "breach_pending" ||
    parsed["l0_state"] === "breached" ||
    parsed["l0_state"] === "clean"
      ? parsed["l0_state"]
      : undefined;
  const l0BreachUnresolved =
    typeof parsed["l0_breach_unresolved"] === "boolean" ? parsed["l0_breach_unresolved"] : undefined;
  const lifecycleAuditMissing =
    parsed["lifecycle_audit_missing"] === true ? true : undefined;
  const exitAuditPending = parsed["exit_audit_pending"] === true ? true : undefined;
  const hostSealRaw = parsed["host_seal_hmac"];
  const hostSealHmac =
    typeof hostSealRaw === "string" && /^[0-9a-f]{64}$/i.test(hostSealRaw)
      ? hostSealRaw.toLowerCase()
      : undefined;

  return {
    v: 1,
    outbox_id: parsed["outbox_id"],
    goal_id: parsed["goal_id"],
    task_id: parsed["task_id"],
    role: parsed["role"],
    meta_dir: parsed["meta_dir"],
    write_confinement: parsed["write_confinement"],
    key_source: parsed["key_source"],
    trust_disk_ledger: trustDiskLedger,
    ...(hostSealHmac !== undefined ? { host_seal_hmac: hostSealHmac } : {}),
    custody_required: parsed["custody_required"],
    released: parsed["released"],
    ...(releasedAt !== undefined ? { released_at: releasedAt } : {}),
    ...(launcherPid !== undefined ? { launcher_pid: launcherPid } : {}),
    ...(launcherStart !== undefined ? { launcher_start: launcherStart } : {}),
    ...(pgidA !== undefined ? { pgid_A: pgidA } : {}),
    ...(pgidB !== undefined ? { pgid_B: pgidB } : {}),
    ...(leaderPid !== undefined ? { leader_pid: leaderPid } : {}),
    ...(leaderStart !== undefined ? { leader_start: leaderStart } : {}),
    ...(l0State !== undefined ? { l0_state: l0State } : {}),
    ...(l0BreachUnresolved !== undefined ? { l0_breach_unresolved: l0BreachUnresolved } : {}),
    ...(lifecycleAuditMissing !== undefined ? { lifecycle_audit_missing: lifecycleAuditMissing } : {}),
    ...(exitAuditPending !== undefined ? { exit_audit_pending: exitAuditPending } : {}),
  };
}

export function writeHostRunState(dataDir: string, record: HostRunStateRecord): void {
  if (!isSafeHostRunStateId(record.outbox_id)) {
    throw new Error(`unsafe host run state outbox_id: ${record.outbox_id}`);
  }
  const stateDir = ensureSafeDirWithin(dataDir, resolveHostRunStateDir(dataDir), 0o700);
  const filePath = path.join(stateDir, `${record.outbox_id}.json`);
  atomicSafeWriteFile(dataDir, filePath, `${JSON.stringify(record)}\n`, 0o600);
}

/** R21-05: enumerate authoritative per-Goal host run records (all tasks), not only review targets. */
export function listHostRunRecordsForGoal(
  dataDir: string,
  goalId: string,
): Array<{ readonly taskId: string; readonly outboxId: string }> {
  const dir = resolveHostRunStateDir(dataDir);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: Array<{ readonly taskId: string; readonly outboxId: string }> = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const outboxId = name.slice(0, -".json".length);
    if (!isSafeHostRunStateId(outboxId)) continue;
    const rec = readHostRunState(dataDir, outboxId);
    if (rec.status !== "ok" || rec.record.goal_id !== goalId) continue;
    const key = `${rec.record.task_id}\0${rec.record.outbox_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ taskId: rec.record.task_id, outboxId: rec.record.outbox_id });
  }
  return out;
}

export function readHostRunState(dataDir: string, outboxId: string): HostRunStateReadResult {
  if (!dataDir || !outboxId || !isSafeHostRunStateId(outboxId)) {
    return { status: "missing" };
  }
  const filePath = path.join(resolveHostRunStateDir(dataDir), `${outboxId}.json`);
  const read = readBoundedRegularFileWithin(dataDir, filePath, MAX_HOST_RUN_STATE_BYTES);
  if (!read.ok) {
    if (read.code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "corrupt", detail: `${read.code}: ${read.detail}` };
  }
  const parsed = parseHostRunStateObject(Buffer.from(read.bytes).toString("utf8"));
  if (!parsed || parsed.outbox_id !== outboxId) {
    return { status: "corrupt", detail: `invalid host run state payload for ${outboxId}` };
  }
  return { status: "ok", record: parsed };
}

export function updateHostRunState(
  dataDir: string,
  outboxId: string,
  patch: Partial<
    Pick<
      HostRunStateRecord,
      | "released"
      | "released_at"
      | "custody_required"
      | "launcher_pid"
      | "launcher_start"
      | "pgid_A"
      | "pgid_B"
      | "leader_pid"
      | "leader_start"
      | "l0_state"
      | "l0_breach_unresolved"
      | "lifecycle_audit_missing"
      | "exit_audit_pending"
    >
  >,
): boolean {
  const cur = readHostRunState(dataDir, outboxId);
  if (cur.status !== "ok") return false;
  const next: HostRunStateRecord = {
    ...cur.record,
    ...patch,
    // Monotonically preserve released=true and l0_breach_unresolved=true once latched!
    released: cur.record.released || patch.released === true,
    custody_required: cur.record.custody_required || patch.custody_required === true,
    ...(cur.record.l0_breach_unresolved === true || patch.l0_breach_unresolved === true
      ? { l0_breach_unresolved: true }
      : {}),
    ...(cur.record.lifecycle_audit_missing === true || patch.lifecycle_audit_missing === true
      ? { lifecycle_audit_missing: true }
      : {}),
  };
  writeHostRunState(dataDir, next);
  return true;
}

export const HOST_LIFECYCLE_AUDIT_MISSING_DIRNAME = ".host-lifecycle-audit-missing";

/**
 * R24-03: durable evidence that the leader's `source: process` exit audit was not confirmed.
 * The marker lives outside the child-writable workspace so a restart can see it without a host-run record.
 */
export function markLifecycleAuditMissing(dataDir: string, outboxId: string): void {
  if (!isSafeHostRunStateId(outboxId)) return;
  const dir = ensureSafeDirWithin(
    dataDir,
    path.join(dataDir, HOST_LIFECYCLE_AUDIT_MISSING_DIRNAME),
    0o700,
  );
  atomicSafeWriteFile(
    dataDir,
    path.join(dir, `${outboxId}.json`),
    `${JSON.stringify({ v: 1, outbox_id: outboxId, lifecycle_audit_missing: true })}\n`,
    0o600,
  );
  try {
    updateHostRunState(dataDir, outboxId, { lifecycle_audit_missing: true });
  } catch {
    // The marker file is the restart credential when the host-run record is absent.
  }
}

export function markExitAuditPending(dataDir: string, outboxId: string): void {
  if (!isSafeHostRunStateId(outboxId)) {
    throw new Error(`unsafe host run state outbox_id: ${outboxId}`);
  }
  const dir = ensureSafeDirWithin(dataDir, path.join(dataDir, HOST_EXIT_AUDIT_PENDING_DIRNAME), 0o700);
  atomicSafeWriteFile(
    dataDir,
    path.join(dir, `${outboxId}.json`),
    `${JSON.stringify({ v: 1, outbox_id: outboxId, exit_audit_pending: true })}\n`,
    0o600,
  );
  try {
    updateHostRunState(dataDir, outboxId, { exit_audit_pending: true });
  } catch {
    // The marker file is the restart credential when the host-run record is absent.
  }
}

export function clearExitAuditPending(dataDir: string, outboxId: string): void {
  if (!isSafeHostRunStateId(outboxId)) return;
  const filePath = path.join(dataDir, HOST_EXIT_AUDIT_PENDING_DIRNAME, `${outboxId}.json`);
  // R30-05: anchored deletion — a symlinked/swapped ancestor must never redirect the unlink outside
  // dataDir. Identity drift / permission errors propagate (never swallowed); ENOENT is `missing`.
  safeUnlinkFileWithin(dataDir, filePath);
  try {
    updateHostRunState(dataDir, outboxId, { exit_audit_pending: false });
  } catch {
    // A missing host record cannot keep the pending bit.
  }
}

/**
 * R28-05: when the original host dies after setting exit_audit_pending, the launcher may still
 * have flushed a complete process-sourced exit row. Reconcile that durable evidence so recover /
 * stop_worker are not stuck on lifecycle_exit_audit_incomplete forever.
 */
export function reconcileExitAuditPendingFromDurableLifecycle(
  dataDir: string,
  goalId: string,
  outboxId: string,
): boolean {
  if (!isSafeHostRunStateId(outboxId) || !goalId) return false;
  try {
    // R30-05 (A1 #6 / A2 #5): a missing or corrupt host record FAILS CLOSED — never skip the run-identity
    // binding just because the record is absent. Reconciliation requires an intact host record.
    const host = readHostRunState(dataDir, outboxId);
    if (host.status !== "ok") return false;
    const rec = host.record;
    if (rec.goal_id !== goalId) return false;
    const rows = readLifecycleFromDir(dataDir, goalId);
    const expectedPhase = isReviewHeadCustodyOutboxId(outboxId) ? "head" : "base";

    // A complete process-sourced exit row bound to the EXACT run identity and phase, with strict
    // structured exit fields (integer exit code OR non-empty signal, valid wall timestamp + monotonic).
    const completeExitFor = (
      oid: string,
      phase: "base" | "head",
      hostRec: HostRunStateRecord,
    ): boolean =>
      rows.some((r) => {
        if (r.outbox_id !== oid || r.kind !== "exit" || r.source !== "process") return false;
        if (r.goal_id !== goalId) return false;
        if (r.task_id !== hostRec.task_id) return false;
        if ((r.phase ?? "base") !== phase) return false;
        if (hostRec.pgid_B === undefined || r.pgid !== hostRec.pgid_B) return false;
        const row = r as typeof r & { readonly leader_pid?: unknown; readonly leader_start?: unknown };
        if (hostRec.leader_pid === undefined || row.leader_pid !== hostRec.leader_pid) return false;
        if (
          hostRec.leader_start === undefined ||
          typeof row.leader_start !== "string" ||
          row.leader_start !== hostRec.leader_start
        ) {
          return false;
        }
        const exitOk =
          (typeof r.exit_code === "number" && Number.isInteger(r.exit_code) && r.exit_code >= 0) ||
          (typeof r.signal === "string" && r.signal.length > 0);
        if (!exitOk) return false;
        if (typeof r.wall_ts !== "string" || !Number.isFinite(Date.parse(r.wall_ts))) return false;
        if (!Number.isFinite(r.monotonic_ms)) return false;
        return true;
      });

    // The release-side audit row for this run/phase. The launcher fsyncs `notified` before go (the exact
    // `start` row remains held under S5), so either proves the release-side audit landed on disk.
    const hasReleaseAuditFor = (oid: string, phase: "base" | "head", hostRec: HostRunStateRecord): boolean =>
      rows.some(
        (r) =>
          r.outbox_id === oid &&
          (r.kind === "start" || r.kind === "notified") &&
          r.goal_id === goalId &&
          r.task_id === hostRec.task_id &&
          (r.phase ?? "base") === phase,
      );

    if (!completeExitFor(outboxId, expectedPhase, rec)) return false;

    // R30-05 (A2 #5): a single base process-exit row must NEVER wipe the domain missing marker while the
    // head phase (or the release-side audit) is incomplete. Require the release audit row for this
    // run/phase, and when a head custody host record exists, require head's complete release + exit rows too.
    let missingClearable = hasReleaseAuditFor(outboxId, expectedPhase, rec);
    if (missingClearable && expectedPhase === "base") {
      const headOid = reviewHeadCustodyOutboxId(outboxId);
      const headHost = readHostRunState(dataDir, headOid);
      if (headHost.status === "corrupt") {
        missingClearable = false;
      } else if (headHost.status === "ok") {
        missingClearable =
          completeExitFor(headOid, "head", headHost.record) && hasReleaseAuditFor(headOid, "head", headHost.record);
      }
    }

    // The complete run-bound exit row always clears exit_audit_pending (exit_frame_undelivered case).
    clearExitAuditPending(dataDir, outboxId);
    if (missingClearable) {
      clearLifecycleAuditMissing(dataDir, outboxId);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * R29-05: clear the lifecycle_audit_missing marker AND the host-record missing/pending bits once a
 * complete run-bound durable exit row has been verified. The host-record latch in updateHostRunState
 * only ever sets lifecycle_audit_missing=true, so clearing requires a direct record rewrite.
 */
export function clearLifecycleAuditMissing(dataDir: string, outboxId: string): void {
  if (!isSafeHostRunStateId(outboxId)) return;
  const filePath = path.join(dataDir, HOST_LIFECYCLE_AUDIT_MISSING_DIRNAME, `${outboxId}.json`);
  // R30-05: anchored deletion (see clearExitAuditPending); cleanup failures propagate.
  safeUnlinkFileWithin(dataDir, filePath);
  try {
    const cur = readHostRunState(dataDir, outboxId);
    if (cur.status === "ok") {
      writeHostRunState(dataDir, { ...cur.record, lifecycle_audit_missing: false, exit_audit_pending: false });
    }
  } catch {
    // A missing host record cannot keep the missing bit.
  }
}

export function readLifecycleAuditMissing(dataDir: string, outboxId: string): boolean {
  if (!isSafeHostRunStateId(outboxId)) return true;
  const pendingPath = path.join(dataDir, HOST_EXIT_AUDIT_PENDING_DIRNAME, `${outboxId}.json`);
  const pending = readBoundedRegularFileWithin(dataDir, pendingPath, MAX_HOST_RUN_STATE_BYTES);
  if (pending.ok) return true;
  if (pending.code !== "ENOENT") return true;
  const filePath = path.join(dataDir, HOST_LIFECYCLE_AUDIT_MISSING_DIRNAME, `${outboxId}.json`);
  const read = readBoundedRegularFileWithin(dataDir, filePath, MAX_HOST_RUN_STATE_BYTES);
  if (read.ok) return true;
  if (read.code !== "ENOENT") return true;
  const host = readHostRunState(dataDir, outboxId);
  return host.status === "ok" && (host.record.lifecycle_audit_missing === true || host.record.exit_audit_pending === true);
}

export function listHostRunStatesForGoal(
  dataDir: string,
  goalId: string,
): { readonly ok: true; readonly records: readonly HostRunStateRecord[] } | { readonly ok: false; readonly detail: string } {
  const dirPath = resolveHostRunStateDir(dataDir);
  let st: ReturnType<typeof fs.lstatSync>;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOENT") {
      return { ok: true, records: [] };
    }
    return { ok: false, detail: `lstat .host-run-state failed: ${code ?? "err"}` };
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    return { ok: false, detail: ".host-run-state is not a regular directory" };
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(dirPath);
  } catch (err) {
    return { ok: false, detail: `readdir .host-run-state failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  const records: HostRunStateRecord[] = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const filePath = path.join(dirPath, name);
    const read = readBoundedRegularFileWithin(dataDir, filePath, MAX_HOST_RUN_STATE_BYTES);
    if (!read.ok) {
      if (read.code === "ENOENT") continue;
      return { ok: false, detail: `unreadable host run state ${name}: ${read.code}` };
    }
    const parsed = parseHostRunStateObject(Buffer.from(read.bytes).toString("utf8"));
    if (!parsed) {
      return { ok: false, detail: `corrupt host run state ${name}` };
    }
    if (parsed.goal_id === goalId) {
      records.push(parsed);
    }
  }
  return { ok: true, records };
}
