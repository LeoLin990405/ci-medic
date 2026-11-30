// Names are the C4-FAULT-01 test contract. Adding a name is allowed; renaming one is not.
export const KILL_POINTS = [
  "sched.before_tx_commit",
  "sched.after_tx_commit",
  "turn.after_started",
  "turn.mid_tools",
  "turn.before_decision_commit",
  "disp.after_claim",
  "disp.after_begin_spawn",
  "disp.after_os_spawn",
  "disp.after_spawn",
  "disp.before_complete",
] as const;

export const PAUSE_POINTS = [
  "turn.after_context_build",
  "turn.inprocess_poll",
  "disp.after_claim",
  "disp.before_begin_spawn",
  "disp.after_begin_spawn",
  "disp.after_os_spawn",
  "disp.between_recheck_and_release",
  "disp.after_spawn",
  "shutdown.waiting_tx",
] as const;

export type KillPoint = (typeof KILL_POINTS)[number];
export type PausePoint = (typeof PAUSE_POINTS)[number];

export interface Faults {
  hit(point: string): void;
  pause(point: string): Promise<void>;
}

export interface FaultsEnv {
  nodeEnv: string;
}
