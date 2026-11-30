// Shared R45 / R45b / H-18 S8 independent Group A & Group B stop & confirmation helper
// (design D-3, C6-TR-03b, C6-TR-08a [j-m], C6-STOP-01).
// - Verifies Group A (launcher.json) via 4-tuple (pid, startTime, pgid_A, --outbox <id>).
// - Verifies Group B ({worker,review}.pid) via pgid_B + CIMEDIC_OUTBOX_ID env marker on EVERY member.
// - H-18 S8 (TR-08a [m]): Group A failure never blocks independent verification & stop of Group B,
//   while overall confirmedGone stays false whenever either group or marker scan is unconfirmed.
// - NEVER signals any unverified pgid discovered only in final marker scan.
import { isSubsecondStartTime } from "../domain/process-identity.js";
import type { ProcessControl, ScannedProcess } from "../ports/process-control.js";
import type {
  LauncherRecord,
  PidRecord,
  RecordReadResult,
  TrackedDescendantsSnapshot,
} from "../ports/runtime.js";

export interface SignalTimestampMeta {
  readonly monotonicMs: number;
  readonly wallTs: string;
}

export interface StopGroupBOptions {
  readonly processControl: ProcessControl;
  readonly outboxId: string;
  readonly pidRecord: PidRecord | null;
  readonly pidRecordCorrupt?: boolean;
  readonly launcherRecord?: LauncherRecord | null;
  readonly launcherRecordCorrupt?: boolean;
  readonly rereadPidRecord?: () => RecordReadResult<PidRecord>;
  readonly readTrackedDescendants?: () => TrackedDescendantsSnapshot;
  readonly hasLauncherOnly: boolean;
  readonly graceMs: number;
  readonly directSigkill?: boolean;
  readonly writeConfinement?: "seatbelt" | "none";
  readonly kernelConfinementVerified?: boolean;
  readonly hostRecordCorrupt?: boolean;
  readonly hostRecordCorruptDetail?: string;
  readonly allowGracefulLauncherDrainMs?: number;
  readonly postKillDrainBudgetMs?: number;
  readonly pollIntervalMs?: number;
  readonly finalScanTimeoutMs?: number;
  readonly deadlineMs?: number;
  readonly deadlineMonoMs?: number;
  readonly nowMonoMs?: () => number;
  readonly singleScanTimeoutMs?: number;
  readonly onGroupASignaled?: () => void;
  readonly onSignalSent?: (
    signal: "SIGTERM" | "SIGKILL",
    pgid: number,
    meta?: SignalTimestampMeta,
  ) => void | Promise<void>;
  /**
   * R30-01 (A1 #1 / A2 #2): durable out-of-band persistence of signal-audit obligations that could not
   * be flushed within the shared monotonic stop deadline. Invoked SYNCHRONOUSLY for every delivered
   * signal whose async audit callback did not settle before the budget ran out, so the audit debt is
   * never lost and the stop path never blocks on a hung fsync past the deadline.
   */
  readonly persistSignalAuditDebt?: (
    entries: ReadonlyArray<{
      readonly signal: "SIGTERM" | "SIGKILL";
      readonly pgid: number;
      readonly meta: SignalTimestampMeta;
    }>,
  ) => void;
}

export interface StopGroupBResult {
  readonly confirmedGone: boolean;
  readonly reason:
    | "confirmed_empty"
    | "corrupt_record"
    | "unconfirmed_scan_error"
    | "unconfirmed_ownership"
    | "unconfirmed_timeout"
    | "unconfirmed_group_a";
  readonly stage?: "group_a" | "group_b" | "final_scan";
  readonly detail?: string;
}

function classifyMembers(
  members: readonly ScannedProcess[],
  pgid: number,
  pidRec?: PidRecord,
  expectedOutboxId?: string,
): "empty" | "owned" | "unconfirmed" {
  const inGroup = members.filter((m) => m.pgid === pgid);
  if (inGroup.length === 0) return "empty";
  if (pidRec) {
    // R8-02 (A1 #3 / R45b② / C6-TR-03b): Enforce leader_pid === pgid_B, outbox_id binding,
    // and non-empty / non-"unavailable" leader_start BEFORE allowing any group signal!
    const expectedLeaderStart = pidRec.leader_start.trim();
    if (
      pidRec.pgid_B !== pgid ||
      pidRec.leader_pid !== pgid ||
      (expectedOutboxId !== undefined && pidRec.outbox_id !== expectedOutboxId) ||
      expectedLeaderStart.length === 0 ||
      expectedLeaderStart.toLowerCase() === "unavailable"
    ) {
      return "unconfirmed";
    }
  }
  for (const m of inGroup) {
    if (!m.envReadable || !m.hasEnvMarker) return "unconfirmed";
    // R45 / R45b / H-18 S9 / C6-TR-03b [same-tick-reuse]: when group B's original leader PID is still alive,
    // verify its OS startTime carries sub-second precision and matches worker.pid leader_start exactly!
    if (pidRec && m.pid === pidRec.leader_pid) {
      const expected = pidRec.leader_start.trim();
      const actual = m.startTime.trim();
      if (!isSubsecondStartTime(expected) || !isSubsecondStartTime(actual) || actual !== expected) {
        return "unconfirmed";
      }
    }
  }
  return "owned";
}

function commandContainsOutboxArg(command: string, outboxId: string): boolean {
  const tokens = command.trim().split(/\s+/);
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (tokens[i] === "--outbox" && tokens[i + 1] === outboxId) {
      return true;
    }
  }
  return false;
}

function verifyGroupAIdentity(
  members: readonly ScannedProcess[],
  rec: LauncherRecord,
  outboxId: string,
): "empty" | "verified" | "unverifiable" {
  const inGroup = members.filter((m) => m.pgid === rec.pgid_A || m.pid === rec.launcher_pid);
  if (inGroup.length === 0) return "empty";
  const leader = inGroup.find((m) => m.pid === rec.launcher_pid);
  if (!leader) return "unverifiable";
  const expectedStart = rec.launcher_start.trim();
  const actualStart = leader.startTime.trim();
  // Four mandatory checks with sub-second start-time precision (design D-3, C4-DSP-07, R45b, H-18 S9).
  // Coarse 1-second ps lstart or "unavailable" MUST fail closed (never signal potentially reused PID).
  if (
    !isSubsecondStartTime(expectedStart) ||
    !isSubsecondStartTime(actualStart) ||
    leader.pgid !== rec.pgid_A ||
    actualStart !== expectedStart ||
    !commandContainsOutboxArg(leader.command, outboxId)
  ) {
    return "unverifiable";
  }
  return "verified";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withBudget<T>(promise: Promise<T>, timeoutMs: number, label = "scan timeout"): Promise<T> {
  if (timeoutMs <= 0) {
    return Promise.reject(new Error(label));
  }
  const clamped = Math.max(1, Math.floor(timeoutMs));
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), clamped);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function defaultHostMonotonicMs(): number {
  const hrBig = (process as unknown as { hrtime?: { bigint?: () => bigint } }).hrtime?.bigint;
  if (typeof hrBig === "function") {
    return Number(hrBig() / 1_000_000n);
  }
  return Math.floor(performance.now());
}

export async function stopAndConfirmGroupB(opts: StopGroupBOptions): Promise<StopGroupBResult> {
  const nowMono = opts.nowMonoMs ?? defaultHostMonotonicMs;
  const pollMs = opts.pollIntervalMs ?? 25;
  const isKillPath = opts.directSigkill === true || opts.graceMs <= 2000;
  const defaultTotalBudgetMs = opts.directSigkill
    ? 1500
    : Math.max(0, opts.graceMs) + (isKillPath ? 1200 : 2500);
  // R12-01 (A1 C3): Drive ALL stop/reclaim budgets from ONE monotonic clock (immune to Date.now() jumps!).
  const totalDeadlineMono =
    opts.deadlineMonoMs !== undefined
      ? opts.deadlineMonoMs
      : opts.deadlineMs !== undefined
        ? nowMono() + Math.max(0, opts.deadlineMs - Date.now())
        : nowMono() + defaultTotalBudgetMs;
  const singleScanMs = Math.max(50, opts.singleScanTimeoutMs ?? (isKillPath ? 600 : 1000));
  const finalScanCapMs = opts.finalScanTimeoutMs ?? (isKillPath ? 800 : 2000);

  function remainingMs(): number {
    return Math.max(0, totalDeadlineMono - nowMono());
  }

  const checkedGroupBPgids = new Set<number>();
  if (opts.pidRecord?.pgid_B) checkedGroupBPgids.add(opts.pidRecord.pgid_B);
  // Scan scope only. A pgid that already reached kernel ESRCH stays here so a later scan can see
  // reuse, but membership is NOT permission to SIGKILL. Every signal re-checks current identity.
  const verifiedSignalPgids = new Set<number>();
  let activePidRecord: PidRecord | null = opts.pidRecord;
  const lastScannedMembersByPgid = new Map<number, readonly ScannedProcess[]>();

  function isUntrustedDegradedLedger(snap: TrackedDescendantsSnapshot): boolean {
    const hasLedgerEvidence =
      snap.entries.length > 0 || snap.drained === true || snap.keySource !== undefined;
    if (!hasLedgerEvidence) return false;
    // R18-02 (A1 #2, A2 #3): Trust disk-loaded custody keys (`keySource === "disk"`) ONLY when
    // verified via host-secret-sealed `host_seal_hmac` + Seatbelt (`snap.diskSealVerified === true`)
    // or explicit `opts.kernelConfinementVerified === true`. Unsealed same-UID disk files fail closed!
    if (snap.keySource === "memory") return false;
    if (snap.keySource === "disk") {
      return snap.diskSealVerified !== true && opts.kernelConfinementVerified !== true;
    }
    return opts.writeConfinement === "none" && opts.kernelConfinementVerified !== true;
  }

  async function scanGroupBounded(pgid: number, capDeadline: number): Promise<ScannedProcess[]> {
    const rem = Math.min(singleScanMs, Math.min(capDeadline, totalDeadlineMono) - nowMono());
    if (rem <= 0) {
      throw new Error("scanGroup budget exceeded");
    }
    const members = await withBudget(
      opts.processControl.scanGroup(pgid, opts.outboxId, { timeoutMs: rem }),
      rem,
      "scanGroup budget exceeded",
    );
    lastScannedMembersByPgid.set(pgid, members);
    return members;
  }

  async function resolveTrackedDescendantIdentity(
    entry: { readonly pid: number; readonly pgid?: number; readonly start_time: string },
    probeBudget: number,
    deferIfGroupBUnscanned: boolean,
  ): Promise<
    | { readonly status: "unverifiable"; readonly detail: string }
    | { readonly status: "recycled" }
    | { readonly status: "in_group_b"; readonly pgid: number }
    | { readonly status: "defer" }
    | { readonly status: "escaped"; readonly pgid: number }
  > {
    if (opts.processControl.readProcIdentity) {
      const id = await withBudget(
        opts.processControl.readProcIdentity(entry.pid, { timeoutMs: probeBudget }),
        probeBudget,
        "readProcIdentity timeout",
      ).catch(() => null);
      if (id === null) {
        return { status: "unverifiable", detail: `cannot verify identity of live tracked descendant pid ${entry.pid}` };
      }
      if (!isSubsecondStartTime(id.startTime)) {
        return { status: "unverifiable", detail: `non-subsecond live start_time for tracked descendant pid ${entry.pid}` };
      }
      if (id.startTime !== entry.start_time) {
        return { status: "recycled" };
      }
      if (checkedGroupBPgids.has(id.pgid)) {
        return { status: "in_group_b", pgid: id.pgid };
      }
      return { status: "escaped", pgid: id.pgid };
    }
    if (!opts.processControl.readProcStartTime) {
      return { status: "unverifiable", detail: `readProcStartTime unavailable for tracked descendant pid ${entry.pid}` };
    }
    const liveStart = await withBudget(
      opts.processControl.readProcStartTime(entry.pid, { timeoutMs: probeBudget }),
      probeBudget,
      "readProcStartTime timeout",
    ).catch(() => null);
    if (liveStart === null) {
      return { status: "unverifiable", detail: `cannot verify start_time of live tracked descendant pid ${entry.pid}` };
    }
    if (!isSubsecondStartTime(liveStart)) {
      return { status: "unverifiable", detail: `non-subsecond live start_time for tracked descendant pid ${entry.pid}` };
    }
    if (liveStart !== entry.start_time) {
      return { status: "recycled" };
    }
    for (const pgidB of checkedGroupBPgids) {
      const members = lastScannedMembersByPgid.get(pgidB);
      if (members && members.some((m) => m.pid === entry.pid)) {
        return { status: "in_group_b", pgid: pgidB };
      }
    }
    if (typeof entry.pgid === "number" && checkedGroupBPgids.has(entry.pgid)) {
      if (!lastScannedMembersByPgid.has(entry.pgid)) {
        return { status: "in_group_b", pgid: entry.pgid };
      }
    }
    if (deferIfGroupBUnscanned) {
      for (const pgidB of checkedGroupBPgids) {
        if (!lastScannedMembersByPgid.has(pgidB)) {
          return { status: "defer" };
        }
      }
    }
    return { status: "escaped", pgid: entry.pgid ?? entry.pid };
  }

  function isKernelGroupEmptyBounded(pgid: number, capDeadline: number): Promise<boolean> {
    const rem = Math.min(singleScanMs, Math.min(capDeadline, totalDeadlineMono) - nowMono());
    if (rem <= 0) {
      return Promise.reject(new Error("isGroupEmpty budget exceeded"));
    }
    return withBudget(
      opts.processControl.isGroupEmpty(pgid),
      rem,
      "isGroupEmpty budget exceeded",
    );
  }

  const queuedSignalLogs: Array<{
    readonly signal: "SIGTERM" | "SIGKILL";
    readonly pgid: number;
    readonly meta: SignalTimestampMeta;
  }> = [];

  async function flushSignalLogsBounded(): Promise<void> {
    if (queuedSignalLogs.length === 0) return;
    const batch = queuedSignalLogs.splice(0);
    // R30-01 (A1 #1 / A2 #2): when a durable out-of-band debt writer is wired, persist EVERY delivered
    // signal's audit obligation synchronously and return immediately — the stop path never awaits a
    // potentially hung async fsync past the shared monotonic deadline, and the audit is never lost.
    if (opts.persistSignalAuditDebt) {
      try {
        opts.persistSignalAuditDebt(batch);
      } catch {
        // Durable debt persistence is best-effort; it must never throw past the stop deadline.
      }
      // R31-02 (A2 C1): wiring the durable debt writer must NOT turn onSignalSent into dead code.
      // R12-01 / R13-02 still dispatch EVERY delivered signal's audit callback fire-and-forget at all
      // five production call sites; a hung async fsync must never block the stop return (zero await).
      if (opts.onSignalSent) {
        const cb = opts.onSignalSent;
        for (const item of batch) {
          Promise.resolve()
            .then(() => cb(item.signal, item.pgid, item.meta))
            .catch(() => undefined);
        }
      }
      return;
    }
    if (!opts.onSignalSent) return;
    // R12-01 / R13-02 (A1 C3, A1 Imp #2): NEVER drop queued lifecycle audit callbacks for signals ALREADY
    // delivered to the OS. Always dispatch every queued callback.
    const cb = opts.onSignalSent;
    const promises = batch.map((item) =>
      Promise.resolve()
        .then(() => cb(item.signal, item.pgid, item.meta))
        .catch(() => undefined),
    );
    const remFlush = remainingMs();
    if (remFlush <= 0) {
      // R30-01: budget exhausted — the callbacks are already dispatched fire-and-forget; add ZERO await
      // past the deadline (a hung fsync must not block the stop return). Fast fsync still settles via the
      // microtask queue.
      return;
    }
    const waitBudget = Math.min(120, Math.max(20, remFlush));
    await Promise.race([Promise.allSettled(promises), sleep(waitBudget)]);
  }

  async function signalGroupLogged(
    pgid: number,
    signal: "SIGTERM" | "SIGKILL",
    capDeadline: number,
  ): Promise<void> {
    const rem = Math.min(capDeadline, totalDeadlineMono) - nowMono();
    if (rem <= 0) {
      throw new Error(`signalGroup(${signal}) budget exceeded`);
    }
    await withBudget(
      opts.processControl.signalGroup(pgid, signal),
      rem,
      `signalGroup(${signal}) timeout`,
    );
    // R8-01 (A2 Imp #4): Capture signal monotonic & wall timestamps at exact signal-send time (not post-reap flush)!
    const meta: SignalTimestampMeta = {
      monotonicMs: nowMono(),
      wallTs: new Date().toISOString(),
    };
    // R6-03 (A2-C4): Queue lifecycle signal audit asynchronously; NEVER block between Group A -> B or SIGTERM -> SIGKILL!
    queuedSignalLogs.push({ signal, pgid, meta });
  }

  try {

  // --- Step 1: Independent Group A (launcher.json) verification & stop (strict frozen R45b ③, D-3, S8) ---
  // Custody watcher runs in its own independent PGID (detached from Group A), so terminating Group A first
  // NEVER kills custody tracking or prevents `drained` from sealing once Group B + escaped descendants exit!
  let groupAGone = true;
  let groupAReason: StopGroupBResult["reason"] = "confirmed_empty";
  let groupADetail: string | undefined;

  async function runStep1GroupA(groupADeadline: number): Promise<void> {
    try {
      if (opts.launcherRecordCorrupt) {
        groupAGone = false;
        groupAReason = "corrupt_record";
        groupADetail = "launcher.json corrupt";
      } else if (opts.launcherRecord) {
        const recA = opts.launcherRecord;
        const membersA = await scanGroupBounded(recA.pgid_A, groupADeadline);
        const stateA = verifyGroupAIdentity(membersA, recA, opts.outboxId);
        if (stateA === "unverifiable") {
          const leaderPresentA = membersA.some((m) => m.pid === recA.launcher_pid);
          let reapedToEsrch = false;
          if (!leaderPresentA) {
            const reapCheckDeadline = Math.min(groupADeadline, nowMono() + 250);
            while (nowMono() < reapCheckDeadline) {
              if (await isKernelGroupEmptyBounded(recA.pgid_A, reapCheckDeadline)) {
                reapedToEsrch = true;
                break;
              }
              const waitA = Math.min(pollMs, reapCheckDeadline - nowMono());
              if (waitA <= 0) break;
              await sleep(waitA);
            }
          }
          if (!reapedToEsrch) {
            groupAGone = false;
            groupAReason = "unconfirmed_group_a";
            groupADetail = `group A pgid ${recA.pgid_A} identity unverifiable`;
          } else {
            verifiedSignalPgids.add(recA.pgid_A);
          }
        } else if (stateA === "empty") {
          let kernelEmptyA = await isKernelGroupEmptyBounded(recA.pgid_A, groupADeadline);
          while (!kernelEmptyA && nowMono() < groupADeadline) {
            const waitA = Math.min(pollMs, groupADeadline - nowMono());
            if (waitA <= 0) break;
            await sleep(waitA);
            if (nowMono() >= groupADeadline) break;
            kernelEmptyA = await isKernelGroupEmptyBounded(recA.pgid_A, groupADeadline);
            if (kernelEmptyA) break;
            const recheckA = await scanGroupBounded(recA.pgid_A, groupADeadline);
            const reStateA = verifyGroupAIdentity(recheckA, recA, opts.outboxId);
            if (reStateA === "unverifiable") {
              groupAGone = false;
              groupAReason = "unconfirmed_group_a";
              groupADetail = `group A pgid ${recA.pgid_A} identity unverifiable on recheck`;
              break;
            }
            if (reStateA === "verified") {
              verifiedSignalPgids.add(recA.pgid_A);
              await signalGroupLogged(recA.pgid_A, "SIGKILL", groupADeadline);
              kernelEmptyA = await isKernelGroupEmptyBounded(recA.pgid_A, groupADeadline);
              if (kernelEmptyA) {
                opts.onGroupASignaled?.();
              }
            }
          }
          if (groupAGone && kernelEmptyA) {
            verifiedSignalPgids.add(recA.pgid_A);
          } else if (groupAGone && !kernelEmptyA) {
            groupAGone = false;
            groupAReason = "unconfirmed_timeout";
            groupADetail = `group A pgid ${recA.pgid_A} still alive in kernel (non-ESRCH) despite empty scan`;
          }
        } else if (stateA === "verified") {
          verifiedSignalPgids.add(recA.pgid_A);
          await signalGroupLogged(recA.pgid_A, "SIGKILL", groupADeadline);
          const deadlineA = Math.min(nowMono() + 300, groupADeadline);
          let kernelEmptyA = false;
          while (nowMono() < deadlineA) {
            if (await isKernelGroupEmptyBounded(recA.pgid_A, deadlineA)) {
              kernelEmptyA = true;
              break;
            }
            const waitA = Math.min(pollMs, deadlineA - nowMono());
            if (waitA <= 0) break;
            await sleep(waitA);
          }
          if (!kernelEmptyA && nowMono() < groupADeadline) {
            kernelEmptyA = await isKernelGroupEmptyBounded(recA.pgid_A, groupADeadline);
          }
          if (kernelEmptyA) {
            opts.onGroupASignaled?.();
          } else {
            groupAGone = false;
            groupAReason = "unconfirmed_timeout";
            groupADetail = `group A pgid ${recA.pgid_A} not confirmed empty after SIGKILL`;
          }
        }
      } else if (!opts.pidRecord && !opts.pidRecordCorrupt && opts.hasLauncherOnly) {
        groupAGone = false;
        groupAReason = "unconfirmed_group_a";
        groupADetail = "launcher.json present without parsed launcherRecord";
      }
    } catch (err) {
      groupAGone = false;
      groupAReason = "unconfirmed_scan_error";
      groupADetail = err instanceof Error ? err.message : String(err);
    }
  }

  // --- Step 2: Post-Group-A PID re-read & independent Group B verification & stop (frozen R45b ③④, TR-08a [k, m]) ---
  let groupBGone = true;
  let groupBReason: StopGroupBResult["reason"] = "confirmed_empty";
  let groupBDetail: string | undefined;

  async function stopSingleGroupBRecord(
    pidRec: PidRecord,
    groupBDeadline: number,
  ): Promise<void> {
    const pgid = pidRec.pgid_B;
    checkedGroupBPgids.add(pgid);
    let lastScanErr: unknown = null;
    let ownership: "empty" | "owned" | "unconfirmed" | null = null;
    let initialScanErrors = 0;

    while (nowMono() < groupBDeadline) {
      try {
        const members = await scanGroupBounded(pgid, groupBDeadline);
        ownership = classifyMembers(members, pgid, pidRec, opts.outboxId);
        lastScanErr = null;
        initialScanErrors = 0;
        if (ownership === "empty") {
          const kernelEmpty = await isKernelGroupEmptyBounded(pgid, groupBDeadline);
          if (kernelEmpty) {
            verifiedSignalPgids.add(pgid);
            break;
          }
          ownership = null;
        } else {
          break;
        }
      } catch (err) {
        lastScanErr = err;
        initialScanErrors += 1;
        if (initialScanErrors >= 3) {
          break;
        }
      }
      const waitB = Math.min(pollMs, groupBDeadline - nowMono());
      if (waitB <= 0) break;
      await sleep(waitB);
    }

    if (ownership === null) {
      groupBGone = false;
      groupBReason = lastScanErr ? "unconfirmed_scan_error" : "unconfirmed_timeout";
      groupBDetail = lastScanErr
        ? (lastScanErr instanceof Error ? lastScanErr.message : String(lastScanErr))
        : `group B pgid ${pgid} still alive in kernel (non-ESRCH) despite empty scan`;
    } else if (ownership === "unconfirmed") {
      verifiedSignalPgids.delete(pgid);
      groupBGone = false;
      groupBReason = "unconfirmed_ownership";
      groupBDetail = `group B pgid ${pgid} ownership unconfirmed`;
    } else if (ownership === "owned") {
      verifiedSignalPgids.add(pgid);
      if (opts.directSigkill || opts.graceMs <= 0) {
        await signalGroupLogged(pgid, "SIGKILL", groupBDeadline);
      } else {
        // R16-01 (A1 C1, A2 C5): Start the FULL nominal grace_ms timer strictly from the moment
        // SIGTERM is dispatched (NEVER deducting Group A stop time, pre-scan latency, or sigkillReserve!).
        await signalGroupLogged(pgid, "SIGTERM", groupBDeadline);
        const sigtermDispatchedMono = nowMono();
        const graceDeadline = Math.min(totalDeadlineMono, sigtermDispatchedMono + Math.max(0, opts.graceMs));
        let exitedCleanlyDuringGrace = false;
        while (nowMono() < graceDeadline) {
          try {
            if (await isKernelGroupEmptyBounded(pgid, graceDeadline)) {
              exitedCleanlyDuringGrace = true;
              break;
            }
          } catch {
            // Transient check failure during grace: keep waiting until grace expires or escalates
          }
          const waitG = Math.min(pollMs, graceDeadline - nowMono());
          if (waitG <= 0) break;
          await sleep(waitG);
        }

        if (groupBGone && !exitedCleanlyDuringGrace) {
          let escalatedOrEmpty = false;
          let postErr: unknown = null;
          const postGraceDeadline = Math.min(totalDeadlineMono, Math.max(groupBDeadline, nowMono() + Math.max(400, singleScanMs)));
          while (nowMono() < postGraceDeadline) {
            try {
              if (await isKernelGroupEmptyBounded(pgid, postGraceDeadline)) {
                escalatedOrEmpty = true;
                break;
              }
              const postGrace = await scanGroupBounded(pgid, postGraceDeadline);
              const postState = classifyMembers(postGrace, pgid, pidRec, opts.outboxId);
              postErr = null;
              if (postState === "unconfirmed") {
                // Identity changed during grace: drop kill authorization and send zero SIGKILL.
                verifiedSignalPgids.delete(pgid);
                groupBGone = false;
                groupBReason = "unconfirmed_ownership";
                groupBDetail = `group B pgid ${pgid} ownership unconfirmed after grace`;
                escalatedOrEmpty = true;
                break;
              }
              if (postState === "owned") {
                verifiedSignalPgids.add(pgid);
                await signalGroupLogged(pgid, "SIGKILL", postGraceDeadline);
                escalatedOrEmpty = true;
                break;
              }
            } catch (err) {
              postErr = err;
            }
            const waitP = Math.min(pollMs, postGraceDeadline - nowMono());
            if (waitP <= 0) break;
            await sleep(waitP);
          }
          if (!escalatedOrEmpty && groupBGone) {
            groupBGone = false;
            groupBReason = postErr ? "unconfirmed_scan_error" : "unconfirmed_timeout";
            groupBDetail = postErr
              ? (postErr instanceof Error ? postErr.message : String(postErr))
              : `group B pgid ${pgid} failed to confirm post-grace escalation within budget`;
          }
        }
      }

      if (groupBGone) {
        let confirmedPostKill = false;
        let confirmErr: unknown = null;
        const postKillDeadline = Math.min(totalDeadlineMono, Math.max(groupBDeadline, nowMono() + 350));
        while (nowMono() < postKillDeadline) {
          try {
            const kernelEmpty = await isKernelGroupEmptyBounded(pgid, postKillDeadline);
            if (kernelEmpty) {
              confirmedPostKill = true;
              break;
            }
          } catch (err) {
            confirmErr = err;
          }
          const waitK = Math.min(pollMs, postKillDeadline - nowMono());
          if (waitK <= 0) break;
          await sleep(waitK);
        }
        if (!confirmedPostKill && groupBGone) {
          groupBGone = false;
          groupBReason = confirmErr ? "unconfirmed_scan_error" : "unconfirmed_timeout";
          groupBDetail = confirmErr
            ? (confirmErr instanceof Error ? confirmErr.message : String(confirmErr))
            : `group B pgid ${pgid} not ESRCH after SIGKILL`;
        }
      }
    }
  }

  async function runStep2GroupB(groupBDeadline: number): Promise<void> {
    try {
      let pidRec: PidRecord | null = opts.pidRecord;
      let pidCorrupt = opts.pidRecordCorrupt === true;
      const priorPidRec: PidRecord | null = opts.pidRecordCorrupt ? null : opts.pidRecord;

      // Frozen R45b ③④ Step 2: Re-read {worker,review}.pid AFTER Group A exits!
      if (opts.rereadPidRecord) {
        const reread = opts.rereadPidRecord();
        if (reread.status === "corrupt") {
          pidRec = null;
          pidCorrupt = true;
        } else if (reread.status === "ok") {
          pidRec = reread.record;
          activePidRecord = reread.record;
          pidCorrupt = false;
        }
      }
      if (pidRec?.pgid_B) checkedGroupBPgids.add(pidRec.pgid_B);

      if (pidCorrupt) {
        groupBGone = false;
        groupBReason = "corrupt_record";
        groupBDetail = "pid record corrupt";
        return;
      }

      if (pidRec) {
        await stopSingleGroupBRecord(pidRec, groupBDeadline);
      }

      // Defensive handover cleanup: if a distinct prior pgid_B existed before Group A exited
      // (e.g., review base->head handover), verify it is also kernel-empty (stopping it if still alive).
      if (
        priorPidRec &&
        pidRec &&
        (priorPidRec.pgid_B !== pidRec.pgid_B ||
          priorPidRec.leader_pid !== pidRec.leader_pid ||
          priorPidRec.leader_start !== pidRec.leader_start) &&
        nowMono() < groupBDeadline
      ) {
        const priorEmpty = await isKernelGroupEmptyBounded(priorPidRec.pgid_B, groupBDeadline).catch(() => false);
        if (!priorEmpty) {
          const prevResult = { gone: groupBGone, reason: groupBReason, detail: groupBDetail };
          groupBGone = true;
          groupBReason = "confirmed_empty";
          groupBDetail = undefined;
          await stopSingleGroupBRecord(priorPidRec, groupBDeadline);
          if (!prevResult.gone && groupBGone) {
            groupBGone = false;
            groupBReason = prevResult.reason;
            groupBDetail = prevResult.detail;
          }
        }
      }
    } catch (err) {
      groupBGone = false;
      groupBReason = "unconfirmed_scan_error";
      groupBDetail = err instanceof Error ? err.message : String(err);
    }
  }

  // Strict frozen R45b ③④ execution order (NEVER Group B before Group A, NEVER parallel A+B):
  //   Step 1: Verify & SIGKILL Group A (launcher_pid), confirm Group A exited;
  //   Step 2: Re-read {worker,review}.pid -> verify & stop Group B (SIGTERM + full nominal grace_ms -> SIGKILL);
  //   Step 2.5: Post-SIGKILL escaped descendant reap + dedicated custody drain confirmation budget;
  //   Step 3: Final complete marker scan.
  const groupASubBudget =
    opts.directSigkill || opts.graceMs <= 0
      ? Math.min(Math.max(450, singleScanMs), Math.max(0, Math.floor(remainingMs() * 0.48)))
      : Math.min(
          Math.max(500, singleScanMs),
          Math.max(
            Math.min(350, Math.floor(remainingMs() / 4)),
            remainingMs() - Math.max(0, opts.graceMs) - 400,
          ),
        );
  const groupADeadline = Math.min(totalDeadlineMono, nowMono() + Math.max(0, groupASubBudget));
  await runStep1GroupA(groupADeadline);

  // R31-01 (A1 C-1): when a custody ledger is wired, reserve a GUARANTEED slice for the escaped-descendant
  // reap + drain confirmation + final marker scan so a slow Group A/B stop under load can never starve the
  // descendant cleanup into an unconfirmed retry that releases a live (or just-killed) orphan unconfirmed.
  // R32-03 (A1 I-3): keep the descendant reserve PROPORTIONAL (<= 40% of remaining) so a tight budget
  // (< 220ms) can never zero Group B's signal/verification share; unused descendant time stays
  // available to the reap/drain/final-scan phases via totalDeadlineMono.
  const reserveAfterGroupB =
    opts.readTrackedDescendants
      ? Math.min(450, Math.floor(remainingMs() * 0.4))
      : remainingMs() > 350
        ? 150
        : 0;
  const groupBDeadline = Math.min(totalDeadlineMono, Math.max(nowMono(), totalDeadlineMono - reserveAfterGroupB));
  await runStep2GroupB(groupBDeadline);

  // --- Step 2.5 (R12-01 / R15-02 / R16-01): Post-SIGKILL escaped descendant reap & dedicated custody drain loop ---
  let descendantsGone = true;
  let descendantReason: StopGroupBResult["reason"] = "confirmed_empty";
  let descendantDetail: string | undefined;
  if (opts.readTrackedDescendants) {
    const finalScanReserveMs =
      remainingMs() > 250 ? Math.min(220, Math.floor(remainingMs() * 0.45)) : 0;
    const requestedDrainBudget = opts.postKillDrainBudgetMs ?? (opts.directSigkill ? 550 : 1200);
    const drainDeadline = Math.min(
      Math.max(nowMono(), totalDeadlineMono - finalScanReserveMs),
      nowMono() + Math.max(50, requestedDrainBudget),
    );
    const confirmedGoneEntries = new Set<string>();
    // R31-01 (A1 C-1 / Imp #4): entries whose LIVE identity (kernel start_time) was verified during this
    // stop. A trusted-ledger entry in this set may still receive a best-effort SIGKILL if the budget
    // expires before its ESRCH confirmation — never silently abandoned, never settled clean.
    const verifiedLiveEntries = new Map<string, number>();
    // R31-01 (A1 C-1): ownership corroboration is a TRI-STATE. A failed / timed-out scan is NEVER
    // collapsed into a verified-empty set; "verified" carries each corroborated pid's kernel start_time
    // so identity can be re-anchored without an extra probe at budget expiry.
    let corroboration:
      | { readonly state: "pending" }
      | { readonly state: "verified"; readonly pids: Map<number, string> }
      | { readonly state: "failed"; readonly detail: string } = { state: "pending" };

    const attemptCorroborationScan = async (): Promise<void> => {
      const corrBudget = Math.min(singleScanMs, remainingMs());
      if (corrBudget <= 0) {
        corroboration = { state: "failed", detail: "corroboration scan budget exhausted" };
        return;
      }
      try {
        const matched = await withBudget(
          opts.processControl.scanByOutbox(opts.outboxId, { timeoutMs: corrBudget }),
          corrBudget,
          "corroboration scan timeout",
        );
        const pids = new Map<number, string>();
        for (const p of matched) {
          if (p.envReadable && p.hasEnvMarker) pids.set(p.pid, p.startTime.trim());
        }
        corroboration = { state: "verified", pids };
      } catch (err) {
        corroboration = {
          state: "failed",
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    };

    // R31-01 (A1 C-1): best-effort final SIGKILL at budget expiry. signalPid is a direct kernel syscall
    // (NOT a blocking probe), so it is safe to attempt at zero budget (R30-01 forbids probes, not kills).
    // Ownership + identity must already be anchored: a VERIFIED corroboration scan with matching kernel
    // start_time (untrusted ledger) or a previously verified-live entry (trusted host-memory ledger).
    const finalBestEffortKill = async (
      entry: { readonly pid: number; readonly start_time: string },
      entryKey: string,
      untrustedDegraded: boolean,
    ): Promise<void> => {
      if (confirmedGoneEntries.has(entryKey)) return;
      const signalPid = opts.processControl.signalPid;
      if (!signalPid) return;
      let pgid: number;
      if (untrustedDegraded) {
        if (corroboration.state !== "verified") return;
        const scannedStart = corroboration.pids.get(entry.pid);
        if (scannedStart === undefined || scannedStart !== entry.start_time.trim()) return;
        pgid = entry.pid;
      } else {
        const verifiedPgid = verifiedLiveEntries.get(entryKey);
        if (verifiedPgid === undefined) return;
        pgid = verifiedPgid;
      }
      try {
        await signalPid(entry.pid, "SIGKILL");
        queuedSignalLogs.push({
          signal: "SIGKILL",
          pgid,
          meta: { monotonicMs: nowMono(), wallTs: new Date().toISOString() },
        });
      } catch {
        // Best-effort: the descendant remains unconfirmed (custody held), never settled clean.
      }
    };

    const reapSnapshotEntries = async (
      snap: TrackedDescendantsSnapshot,
      untrustedDegraded: boolean,
    ): Promise<{ readonly signaledAny: boolean; readonly failed: boolean }> => {
      let signaledAny = false;
      let failed = false;
      if (untrustedDegraded && snap.entries.length > 0 && corroboration.state === "pending") {
        await attemptCorroborationScan();
      }
      for (const entry of snap.entries) {
        const entryKey = `${entry.pid}:${entry.start_time}`;
        if (confirmedGoneEntries.has(entryKey)) continue;
        if (remainingMs() <= 0) {
          descendantsGone = false;
          descendantReason = "unconfirmed_timeout";
          descendantDetail = `monotonic deadline exhausted before reaping descendant pid ${entry.pid}`;
          failed = true;
          // R31-01 (A1 C-1): NEVER silently break past a tracked/corroborated descendant at budget
          // expiry — record unconfirmed and still attempt its SIGKILL, then keep sweeping the rest.
          await finalBestEffortKill(entry, entryKey, untrustedDegraded);
          continue;
        }
        if (
          !opts.processControl.isPidAlive ||
          (!opts.processControl.readProcIdentity && !opts.processControl.readProcStartTime) ||
          !opts.processControl.signalPid
        ) {
          continue;
        }
        let alive = false;
        try {
          alive = await withBudget(opts.processControl.isPidAlive(entry.pid), remainingMs(), "isPidAlive timeout");
        } catch {
          descendantsGone = false;
          descendantReason = "unconfirmed_scan_error";
          descendantDetail = `failed to probe tracked descendant pid ${entry.pid}`;
          failed = true;
          continue;
        }
        if (!alive) {
          confirmedGoneEntries.add(entryKey);
          continue;
        }
        if (untrustedDegraded) {
          // R31-01 (A1 C-1): a FAILED corroboration scan is NOT a verified-empty result — retry it once
          // within budget rather than silently skipping SIGKILL. Only a VERIFIED scan that lacks this pid
          // (the CIMEDIC_OUTBOX_ID marker is gone) is a genuine ownership refusal.
          if (corroboration.state === "failed" && remainingMs() > 0) {
            await attemptCorroborationScan();
          }
          if (corroboration.state === "failed") {
            descendantsGone = false;
            descendantReason = "unconfirmed_scan_error";
            descendantDetail = `corroboration scan failed for tracked descendant pid ${entry.pid}: ${corroboration.detail}`;
            failed = true;
            continue;
          }
          const scannedStart =
            corroboration.state === "verified" ? corroboration.pids.get(entry.pid) : undefined;
          if (scannedStart === undefined) {
            // NEVER signal an uncorroborated live PID from a non-host-memory ledger under write_confinement="none"!
            descendantsGone = false;
            descendantReason = "unconfirmed_ownership";
            descendantDetail = `refusing to signal uncorroborated pid ${entry.pid} under write_confinement=none without CIMEDIC_OUTBOX_ID`;
            failed = true;
            continue;
          }
        }
        if (!isSubsecondStartTime(entry.start_time)) {
          descendantsGone = false;
          descendantReason = "unconfirmed_ownership";
          descendantDetail = `tracked descendant pid ${entry.pid} lacks subsecond start_time`;
          failed = true;
          continue;
        }
        const probeBudget = Math.min(singleScanMs, remainingMs());
        const identity = await resolveTrackedDescendantIdentity(entry, probeBudget, false);
        if (identity.status === "unverifiable") {
          const recheckBudget = remainingMs();
          const stillAlive =
            recheckBudget > 0
              ? await withBudget(
                  opts.processControl.isPidAlive(entry.pid),
                  recheckBudget,
                  "isPidAlive timeout",
                ).catch(() => true)
              : true;
          if (!stillAlive) {
            confirmedGoneEntries.add(entryKey);
            continue;
          }
          descendantsGone = false;
          descendantReason = recheckBudget <= 0 ? "unconfirmed_timeout" : "unconfirmed_ownership";
          descendantDetail = identity.detail;
          failed = true;
          continue;
        }
        if (identity.status === "recycled") {
          // Original descendant exited and OS reused the PID for an unrelated process: NEVER signal!
          confirmedGoneEntries.add(entryKey);
          continue;
        }
        if (identity.status === "in_group_b" || identity.status === "defer") {
          // R14-03 (A1 C3): Process is STILL inside Group B (pgidB). NEVER bypass Group B's four-item R45b
          // ownership predicate via escaped-descendant signalPid! Fail closed as unconfirmed_ownership!
          descendantsGone = false;
          descendantReason = "unconfirmed_ownership";
          descendantDetail = `tracked pid ${entry.pid} is still inside group B pgid ${identity.status === "in_group_b" ? identity.pgid : "unknown"}; refusing to bypass R45b group check`;
          failed = true;
          continue;
        }
        // R31-01 (A1 Imp #4): identity is now kernel-verified live and escaped from Group B — anchor it
        // so a budget expiry before ESRCH confirmation can still deliver a best-effort SIGKILL.
        verifiedLiveEntries.set(entryKey, identity.pgid);
        try {
          const sigBudget = remainingMs();
          if (sigBudget <= 0) {
            descendantsGone = false;
            descendantReason = "unconfirmed_timeout";
            descendantDetail = `monotonic deadline exhausted before signaling descendant pid ${entry.pid}`;
            failed = true;
            // R31-01 (A1 C-1): never silently break — the entry is verified-live, so still attempt its kill.
            await finalBestEffortKill(entry, entryKey, untrustedDegraded);
            continue;
          }
          await withBudget(opts.processControl.signalPid(entry.pid, "SIGKILL"), sigBudget, "signalPid timeout");
          signaledAny = true;
          queuedSignalLogs.push({
            signal: "SIGKILL",
            pgid: identity.pgid,
            meta: { monotonicMs: nowMono(), wallTs: new Date().toISOString() },
          });
          let pidGone = false;
          while (nowMono() < totalDeadlineMono) {
            const aliveRem = remainingMs();
            if (aliveRem <= 0) break;
            const still = await withBudget(
              opts.processControl.isPidAlive(entry.pid),
              aliveRem,
              "isPidAlive timeout",
            ).catch(() => true);
            if (!still) {
              pidGone = true;
              break;
            }
            const w = Math.min(pollMs, totalDeadlineMono - nowMono());
            if (w <= 0) break;
            await sleep(w);
          }
          if (!pidGone) {
            descendantsGone = false;
            descendantReason = "unconfirmed_timeout";
            descendantDetail = `tracked descendant pid ${entry.pid} not ESRCH after SIGKILL`;
            failed = true;
          } else {
            confirmedGoneEntries.add(entryKey);
          }
        } catch (err) {
          descendantsGone = false;
          descendantReason = "unconfirmed_scan_error";
          descendantDetail = err instanceof Error ? err.message : String(err);
          failed = true;
        }
      }
      return { signaledAny, failed };
    };

    while (true) {
      const snap = opts.readTrackedDescendants();
      const untrustedDegradedLedger = isUntrustedDegradedLedger(snap);
      const isStructuralCorrupt =
        snap.structuralCorrupt === true || (snap.corrupt === true && snap.undrained !== true);
      const isHardFailure =
        isStructuralCorrupt ||
        snap.trackErr === true ||
        snap.unauthenticated === true ||
        snap.missing === true;

      if (isHardFailure) {
        descendantsGone = false;
        descendantReason = isStructuralCorrupt || snap.missing ? "corrupt_record" : "unconfirmed_ownership";
        descendantDetail = snap.missing
          ? "descendants custody ledger missing after release"
          : snap.unauthenticated
            ? "descendants custody ledger unauthenticated"
            : isStructuralCorrupt
              ? "descendants custody ledger corrupt"
              : "kernel custody tracker reported track_err";
        // Still attempt safe reap of authenticated entries on trackErr / structuralCorrupt (never unauthenticated!)
        if (!snap.unauthenticated && !snap.missing && snap.entries.length > 0) {
          await reapSnapshotEntries(snap, untrustedDegradedLedger);
        }
        break;
      }

      if (untrustedDegradedLedger) {
        // R17-01 (A1 C1): Untrusted same-UID disk/degraded custody ledger -> emit ZERO signals from
        // ledger entries and remain strictly unconfirmed (retaining capacity)!
        descendantsGone = false;
        descendantReason = "unconfirmed_ownership";
        descendantDetail =
          "custody ledger lacks host-memory HMAC key or unforgeable kernel confinement; emitting 0 ledger signals and retaining unconfirmed";
        break;
      }

      const pass = await reapSnapshotEntries(snap, false);
      if (pass.failed) {
        break;
      }

      if (snap.undrained !== true) {
        // Ledger either sealed `drained: true` or `requireDrained: false` (no custody ledger required)
        if (!pass.signaledAny) {
          break;
        }
        // Re-check once after reaping newly signaled descendants so no straggler was missed
        if (nowMono() >= drainDeadline) {
          break;
        }
        const settleW = Math.min(15, drainDeadline - nowMono());
        if (settleW > 0) await sleep(settleW);
        continue;
      }

      // Structurally valid, authenticated ledger still awaiting independent custody watcher `drained` seal!
      const waitDrain = Math.min(10, drainDeadline - nowMono());
      if (waitDrain <= 0) {
        descendantsGone = false;
        descendantReason = "corrupt_record";
        descendantDetail = "descendants custody ledger undrained after post-SIGKILL drain budget";
        break;
      }
      await sleep(waitDrain);
    }
  }

  async function pidStillAlive(pid: number): Promise<boolean> {
    const probe = opts.processControl.isPidAlive;
    if (!probe) return true;
    const budget = Math.min(50, remainingMs());
    if (budget <= 0) {
      // R30-01 (A1 #1 / A2 #2): once the shared monotonic budget is exhausted, return unconfirmed
      // (fail closed alive) IMMEDIATELY — never start even a best-effort PID probe (the Darwin Python
      // probe could otherwise block past the deadline). No extra probe is permitted at zero budget.
      return true;
    }
    try {
      return await withBudget(probe(pid), budget, "isPidAlive timeout");
    } catch {
      return true;
    }
  }

  async function kernelGroupAlive(pgid: number, capDeadline = totalDeadlineMono): Promise<"gone" | "alive" | "error"> {
    try {
      const empty = await isKernelGroupEmptyBounded(pgid, capDeadline);
      return empty ? "gone" : "alive";
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("budget exceeded") || remainingMs() <= 0) return "error";
      // isGroupEmpty throws only on budget; treat unexpected as alive (fail closed).
      return "alive";
    }
  }

  // Outbox hits only name candidate pgids. Immediately before SIGKILL, re-read every
  // live member of that one pgid (no marker filter) and refuse the signal unless the
  // leader and every member belong to this Goal. An unknown residual is never killed;
  // it is polled until the kernel reports ESRCH or the deadline expires.
  async function authorizeFreshGroupBeforeKill(
    pgid: number,
    members: readonly ScannedProcess[],
  ): Promise<
    | { readonly action: "gone" }
    | { readonly action: "kill" }
    | {
        readonly action: "reject";
        readonly reason: "unconfirmed_ownership" | "unconfirmed_timeout";
        readonly detail: string;
      }
  > {
    if (members.length === 0) {
      return {
        action: "reject",
        reason: "unconfirmed_timeout",
        detail: `group ${pgid} not ESRCH before SIGKILL; remainingMs=${remainingMs()}`,
      };
    }
    const launcher = opts.launcherRecord;
    const matchesA =
      launcher !== undefined &&
      launcher !== null &&
      (pgid === launcher.pgid_A || members.some((m) => m.pid === launcher.launcher_pid));
    if (matchesA && launcher) {
      const state = verifyGroupAIdentity(members, launcher, opts.outboxId);
      const stray = members.find((m) => !commandContainsOutboxArg(m.command, opts.outboxId));
      if (state !== "verified" || stray) {
        const named = stray?.pid ?? members.find((m) => m.pid === launcher.launcher_pid)?.pid ?? members[0]?.pid;
        return {
          action: "reject",
          reason: "unconfirmed_ownership",
          detail: `group A pgid ${pgid} member ${named ?? "unknown"} is not owned before SIGKILL`,
        };
      }
      return { action: "kill" };
    }
    const pidRec = activePidRecord;
    if (pidRec && pgid === pidRec.pgid_B) {
      const state = classifyMembers(members, pgid, pidRec, opts.outboxId);
      if (state !== "owned") {
        const stray = members.find(
          (m) =>
            !m.envReadable ||
            !m.hasEnvMarker ||
            (m.pid === pidRec.leader_pid && m.startTime.trim() !== pidRec.leader_start.trim()),
        );
        return {
          action: "reject",
          reason: "unconfirmed_ownership",
          detail: `group B pgid ${pgid} member ${stray?.pid ?? "unknown"} is not owned before SIGKILL`,
        };
      }
      return { action: "kill" };
    }
    for (const member of members) {
      let alive = await pidStillAlive(member.pid);
      while (alive && remainingMs() > 0) {
        const pause = Math.min(pollMs, remainingMs());
        if (pause <= 0) break;
        await sleep(pause);
        alive = await pidStillAlive(member.pid);
      }
      if (alive) {
        return {
          action: "reject",
          reason: "unconfirmed_ownership",
          detail:
            `final_scan unknown residual still alive ${member.pid}/${member.pgid} ` +
            `(not group A or group B); remainingMs=${remainingMs()}`,
        };
      }
    }
    return { action: "gone" };
  }

  // --- Step 3: Final complete marker scan strictly bounded by shared monotonic remaining budget (ZERO overrun past 0!) ---
  const targetPgids = [...verifiedSignalPgids];
  const remBeforeStep3 = remainingMs();
  if (remBeforeStep3 <= 0) {
    return {
      confirmedGone: false,
      reason: "unconfirmed_timeout",
      stage: "final_scan",
      detail: "monotonic stop deadline exhausted before final scan",
    };
  }
  try {
    const step3Budget = Math.min(finalScanCapMs, remBeforeStep3);
    let byOutbox = await withBudget(
      opts.processControl.scanByOutbox(opts.outboxId, { timeoutMs: step3Budget, targetPgids }),
      step3Budget,
      "final scan timeout",
    );
    if (byOutbox.length > 0 && opts.hasLauncherOnly && byOutbox.every((p) => p.envReadable)) {
      const eofDeadline = Math.min(nowMono() + Math.min(200, pollMs * 6), totalDeadlineMono);
      while (nowMono() < eofDeadline && byOutbox.length > 0) {
        const w = Math.min(pollMs, eofDeadline - nowMono());
        if (w <= 0) break;
        await sleep(w);
        const remStep3 = Math.min(finalScanCapMs, remainingMs());
        if (remStep3 <= 0) break;
        byOutbox = await withBudget(
          opts.processControl.scanByOutbox(opts.outboxId, { timeoutMs: remStep3, targetPgids }),
          remStep3,
          "final scan timeout",
        );
      }
    }
    const targetPgidSet = new Set(targetPgids);
    let sweeps = 0;
    const kernelGonePgids = new Set<number>();
    const deferredUnconfirmed: Array<{
      readonly reason: "unconfirmed_ownership" | "unconfirmed_timeout" | "unconfirmed_scan_error";
      readonly detail: string;
    }> = [];
    while (byOutbox.length > 0 && sweeps < 4 && remainingMs() > 0) {
      const pgids: number[] = [];
      for (const proc of byOutbox) {
        if (!pgids.includes(proc.pgid)) pgids.push(proc.pgid);
      }
      // R28-02: process every independently verified known group BEFORE returning for an
      // unknown residual or a prior group that has not yet reached ESRCH.
      const knownPgids: number[] = [];
      const unknownPgids: number[] = [];
      for (const pgid of pgids) {
        const launcher = opts.launcherRecord;
        const knownA = launcher !== undefined && launcher !== null && pgid === launcher.pgid_A;
        const knownB = activePidRecord !== null && pgid === activePidRecord.pgid_B;
        if (knownA || knownB) knownPgids.push(pgid);
        else unknownPgids.push(pgid);
      }
      for (let gi = 0; gi < knownPgids.length; gi += 1) {
        const pgid = knownPgids[gi]!;
        const remNow = remainingMs();
        if (remNow <= 0) break;
        // R29-02 (A1 #3 / A2 #3): give each remaining known group a fair slice of the shared budget so a
        // hung probe / throwing signal on an earlier group can NEVER starve a later group of verify + SIGKILL.
        const groupsLeft = knownPgids.length - gi;
        const sliceMs = Math.max(1, Math.floor(remNow / groupsLeft));
        const groupDeadline = Math.min(totalDeadlineMono, nowMono() + sliceMs);
        try {
          let full: ScannedProcess[];
          try {
            full = await scanGroupBounded(pgid, groupDeadline);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            deferredUnconfirmed.push({
              reason: "unconfirmed_scan_error",
              detail: `group ${pgid} final-sweep probe failed: ${msg}`,
            });
            continue;
          }
          // R28-01: an empty fresh reread NEVER authorizes SIGKILL from the prior outbox scan.
          // ESRCH + readable matching identity → group already gone (stale outbox ghost).
          // Unreadable env, start_time drift, or kernel-alive empty scan → unconfirmed_ownership.
          if (full.length === 0) {
            // R30-01 (A1 #1 / A2 #2): the empty-reread kernel liveness probe uses THIS group's slice
            // deadline, never the total remaining budget, so a hung probe cannot starve later groups.
            const live = await kernelGroupAlive(pgid, groupDeadline);
            const attributed = byOutbox.filter((p) => p.pgid === pgid || p.pid === pgid);
            const launcher = opts.launcherRecord;
            const knownA = launcher !== undefined && launcher !== null && pgid === launcher.pgid_A;
            const knownB = activePidRecord !== null && pgid === activePidRecord.pgid_B;
            const unreadable = attributed.some((m) => !m.envReadable);
            const drifted = attributed.some((m) => {
              if (knownA && launcher && m.startTime !== launcher.launcher_start) return true;
              if (knownB && activePidRecord && m.startTime !== activePidRecord.leader_start) return true;
              return false;
            });
            if (live === "gone" && !drifted && !unreadable) {
              kernelGonePgids.add(pgid);
              continue;
            }
            deferredUnconfirmed.push({
              reason: "unconfirmed_ownership",
              detail:
                unreadable
                  ? `group ${pgid} fresh reread empty with unreadable outbox candidate env; remainingMs=${remainingMs()}`
                  : drifted
                    ? `group ${pgid} fresh reread empty with outbox start_time drift (possible PGID reuse); remainingMs=${remainingMs()}`
                    : live === "alive"
                      ? `group ${pgid} fresh reread empty but kernel still alive (possible PGID reuse); remainingMs=${remainingMs()}`
                      : `group ${pgid} fresh reread empty and liveness probe exhausted; remainingMs=${remainingMs()}`,
            });
            continue;
          }
          const fresh = await authorizeFreshGroupBeforeKill(pgid, full);
          if (fresh.action === "gone") continue;
          if (fresh.action === "reject") {
            deferredUnconfirmed.push({ reason: fresh.reason, detail: fresh.detail });
            continue;
          }
          await signalGroupLogged(pgid, "SIGKILL", groupDeadline);
          let kernelEmpty = false;
          try {
            kernelEmpty = await isKernelGroupEmptyBounded(pgid, groupDeadline);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            deferredUnconfirmed.push({
              reason: "unconfirmed_scan_error",
              detail: `group ${pgid} final-sweep isGroupEmpty failed: ${msg}`,
            });
            continue;
          }
          if (!kernelEmpty) {
            deferredUnconfirmed.push({
              reason: "unconfirmed_timeout",
              detail: `signaled group ${pgid} not ESRCH after SIGKILL`,
            });
          } else {
            kernelGonePgids.add(pgid);
          }
        } catch (err) {
          // R29-02: isolate a per-group signal/verify throw so it cannot skip the remaining known groups.
          const msg = err instanceof Error ? err.message : String(err);
          deferredUnconfirmed.push({
            reason: "unconfirmed_scan_error",
            detail: `group ${pgid} final-sweep stop failed: ${msg}`,
          });
          continue;
        }
      }
      for (let ui = 0; ui < unknownPgids.length; ui += 1) {
        const pgid = unknownPgids[ui]!;
        const remNow = remainingMs();
        if (remNow <= 0) break;
        const residuals = byOutbox.filter((p) => p.pgid === pgid || p.pid === pgid);
        // R28-02 / R30-01: clamp unknown grace to a fair slice of the shared monotonic remaining budget
        // so an earlier unknown group's sequential member polling cannot exhaust the budget for later ones.
        const groupsLeft = unknownPgids.length - ui;
        const sliceMs = Math.max(1, Math.floor(remNow / groupsLeft));
        const graceBudget = Math.min(300, sliceMs);
        const graceUntil = Math.min(totalDeadlineMono, nowMono() + graceBudget);
        let stillAlive = false;
        for (const member of residuals) {
          let alive = await pidStillAlive(member.pid);
          while (alive && remainingMs() > 0 && nowMono() < graceUntil) {
            const pause = Math.min(pollMs, Math.min(graceUntil - nowMono(), remainingMs()));
            if (pause <= 0) break;
            await sleep(pause);
            alive = await pidStillAlive(member.pid);
          }
          if (alive) stillAlive = true;
        }
        if (stillAlive) {
          const named = residuals.map((m) => `${m.pid}/${m.pgid}`).join(",") || String(pgid);
          deferredUnconfirmed.push({
            reason: "unconfirmed_ownership",
            detail:
              `final_scan unknown residual still alive ${named} (not group A or group B); remainingMs=${remainingMs()}`,
          });
        }
      }
      if (deferredUnconfirmed.length > 0) {
        const first = deferredUnconfirmed[0]!;
        const extra =
          deferredUnconfirmed.length > 1
            ? `; also ${deferredUnconfirmed
                .slice(1)
                .map((u) => u.detail)
                .join("; ")}`
            : "";
        return {
          confirmedGone: false,
          reason: first.reason,
          stage: "final_scan",
          detail: `${first.detail}${extra}`,
        };
      }
      sweeps += 1;
      const remBeforePause = Math.min(finalScanCapMs, remainingMs());
      if (remBeforePause <= 0) break;
      const pause = Math.min(pollMs, remBeforePause);
      if (pause > 0) await sleep(pause);
      // R29-02: recompute the rescan budget AFTER the sleep — reusing the pre-sleep remainder overran
      // the shared monotonic deadline by up to the pause duration.
      const remStep3 = Math.min(finalScanCapMs, remainingMs());
      if (remStep3 <= 0) break;
      byOutbox = await withBudget(
        opts.processControl.scanByOutbox(opts.outboxId, { timeoutMs: remStep3, targetPgids }),
        remStep3,
        "final scan timeout",
      );
    }
    if (byOutbox.length > 0) {
      // Ignore stale outbox rows for pgids we already observed as kernel-empty this stop,
      // when those pids are now ESRCH. Unknown / unreadable / never-gone rows still fail closed.
      const liveResiduals: ScannedProcess[] = [];
      for (const p of byOutbox) {
        if (kernelGonePgids.has(p.pgid) && remainingMs() > 0 && !(await pidStillAlive(p.pid))) {
          continue;
        }
        liveResiduals.push(p);
      }
      if (liveResiduals.length === 0) {
        // all remaining attributed residuals were kernel-gone stale rows
      } else {
        const hasUnreadable = liveResiduals.some((p) => !p.envReadable);
        const outsideVerified = liveResiduals.some(
          (p) => !targetPgidSet.has(p.pgid) && !targetPgidSet.has(p.pid),
        );
        const attribution = liveResiduals
          .map(
            (p) =>
              `${p.pid}/${p.pgid}:${targetPgidSet.has(p.pgid) || targetPgidSet.has(p.pid) ? "owned" : "unknown"}`,
          )
          .join(",");
        return {
          confirmedGone: false,
          reason: hasUnreadable || outsideVerified ? "unconfirmed_ownership" : "unconfirmed_timeout",
          stage: "final_scan",
          detail:
            `${liveResiduals.length} residual candidate(s) in final outbox scan; remainingMs=${remainingMs()}; ` +
            `attribution=${attribution}`,
        };
      }
    }
  } catch (err) {
    return {
      confirmedGone: false,
      reason: "unconfirmed_scan_error",
      stage: "final_scan",
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  if (!groupAGone) {
    return {
      confirmedGone: false,
      reason: groupAReason,
      stage: "group_a",
      ...(groupADetail ? { detail: groupADetail } : {}),
    };
  }
  if (!groupBGone) {
    return {
      confirmedGone: false,
      reason: groupBReason,
      stage: "group_b",
      ...(groupBDetail ? { detail: groupBDetail } : {}),
    };
  }
  if (!descendantsGone) {
    return {
      confirmedGone: false,
      reason: descendantReason,
      stage: "group_b",
      ...(descendantDetail ? { detail: descendantDetail } : {}),
    };
  }
  if (opts.hostRecordCorrupt) {
    return {
      confirmedGone: false,
      reason: "corrupt_record",
      stage: "group_a",
      detail: opts.hostRecordCorruptDetail ?? "corrupt host run state",
    };
  }
  return { confirmedGone: true, reason: "confirmed_empty" };
  } finally {
    await flushSignalLogsBounded();
  }
}
