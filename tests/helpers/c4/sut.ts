// The stable entry points the C4 acceptance tests call. Module paths are public context entries
// (`src/<context>/index.ts`) or the host composition root started through `npm start`; export
// names follow the C4/C2/C5 specs. Every assumption beyond the specs is a QUESTION in
// docs/changes/c4-scheduler-outbox/reports/tester-T2-*.md (Q-C4-01 … Q-C4-12).
import { importOrFail } from "../importOrFail.js";
import { ENTRY } from "../sut.js";

export const C4_ENTRY = {
  orchestration: ENTRY.orchestration,
  infra: ENTRY.infra,
  hostMain: ENTRY.hostMain,
} as const;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** An export of `src/orchestration/index.ts` (C4 factories, store error classes). */
export function orch(name: string): Promise<Any> {
  return importOrFail(C4_ENTRY.orchestration, name);
}

/** An export of `src/infra/index.ts` (`EventStoreFactory`, C2-FACT-01). */
export function infraC4(name: string): Promise<Any> {
  return importOrFail(C4_ENTRY.infra, name);
}

/** The C4 public names the acceptance tests rely on; loading them first makes B0 fail inside the case. */
export const C4_EXPORTS = ["CommandExecutorRegistry", "FaultsFactory", "GoalScopeFactory"] as const;

export async function requireC4(): Promise<Record<(typeof C4_EXPORTS)[number], Any>> {
  const out: Record<string, Any> = {};
  for (const name of C4_EXPORTS) out[name] = await orch(name);
  return out as Record<(typeof C4_EXPORTS)[number], Any>;
}

// ---------- closed lists from the specs (C4-FAULT-01, C4-GRD-03, C1-CON-07) ----------
export const KILL_POINTS = [
  "sched.before_tx_commit", "sched.after_tx_commit", "turn.after_started", "turn.mid_tools", "turn.before_decision_commit",
  "disp.after_claim", "disp.after_begin_spawn", "disp.after_os_spawn", "disp.after_spawn", "disp.before_complete",
] as const;
export const PAUSE_POINTS = [
  "turn.after_context_build", "turn.inprocess_poll", "disp.after_claim", "disp.before_begin_spawn", "disp.after_begin_spawn",
  "disp.after_os_spawn", "disp.between_recheck_and_release", "disp.after_spawn", "shutdown.waiting_tx",
] as const;
/** C6 pause points the C4 [handover] row uses (X4b3-3). */
export const C6_PAUSE_POINTS = ["stop.after_read_records", "launcher.after_pid_record"] as const;
export type PausePoint = (typeof PAUSE_POINTS)[number] | (typeof C6_PAUSE_POINTS)[number];
export type KillPoint = (typeof KILL_POINTS)[number];

export const LADDER = ["warn", "narrow_tools", "abort", "terminate", "revoke_lease", "stop"] as const;
export type Level = (typeof LADDER)[number];
