// In-memory stand-in for the frozen C2 store. The R5 main subprocess shares the lease file.
import { readFileSync, writeFileSync } from "node:fs";

const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

interface LeaseFile {
  holder?: string;
  epoch?: number;
}

function leasePath(): string {
  return process.env["R5_LEASE_FILE"] ?? "";
}

function readLease(): LeaseFile {
  const path = leasePath();
  if (path.length === 0) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as LeaseFile;
  } catch {
    return {};
  }
}

function writeLease(lease: LeaseFile): void {
  const path = leasePath();
  if (path.length === 0) return;
  writeFileSync(path, JSON.stringify(lease));
}

export const EventStoreFactory = {
  create(_kind: string, _config: unknown) {
    const listeners = new Set<() => void>();
    return {
      async start() {},
      async dispose() {
        listeners.clear();
      },
      claimCommands() {
        return [];
      },
      subscribe(_channel: string, onSignal: () => void) {
        listeners.add(onSignal);
        return () => {
          listeners.delete(onSignal);
        };
      },
      async recordHeartbeat() {},
      async acquireLease(goalId: string, holder: string) {
        if (goalId !== GOAL) return null;
        const current = readLease();
        if (current.holder !== undefined && current.holder !== holder) return null;
        const epoch = (current.epoch ?? 0) + 1;
        writeLease({ holder, epoch });
        return { epoch };
      },
      async renewLease(goalId: string, holder: string, epoch: number) {
        const current = readLease();
        return goalId === GOAL && current.holder === holder && current.epoch === epoch;
      },
      async releaseLease(goalId: string, holder: string, epoch: number) {
        const current = readLease();
        if (goalId !== GOAL || current.holder !== holder || current.epoch !== epoch) return false;
        writeLease({});
        return true;
      },
      async revokeLease() {
        return { epoch: 0 };
      },
      listGoalsToAdvance() {
        return [GOAL];
      },
      listKillPending() {
        return [];
      },
      takeOverForKill() {},
      resumeKill() {},
      listIncompleteKills() {
        return [];
      },
      readEvents() {
        return [];
      },
      async completeCommand() {
        return { ok: true };
      },
      async failCommand() {
        return { ok: true };
      },
      withGoalTx(_goalId: string, _lease: unknown, run: (tx: unknown) => unknown) {
        return run({ append() { return { goal_seq: 1 }; } });
      },
      withEmergencyTx(_goalId: string, run: (tx: unknown) => unknown) {
        return run({});
      },
    };
  },
};

export const Goal = {
  /** Frozen C3 signature: `Goal.rehydrate(events, deps)`, `deps = { hash(utf8) → 64hex }`. */
  rehydrate(_events: unknown[], _deps: { hash(utf8: string): string }) {
    return {
      goal_id: GOAL,
      kill_requested: true,
      terminal: false,
      needs_turn: false,
      narrow_tools: false,
      phase: "dispatch",
      attempt: 1,
      awaiting_seq: 0,
      max_tokens: 100_000,
      spent_tokens: 0,
      max_agent_turns: 4,
      spent_agent_turns: 0,
      turn_token_reserve: 60_000,
      turn_timeout_ms: 500,
      open_turn_id: null,
      operator_kill_written: false,
      stop_reason: "",
    };
  },
};

/** Frozen C3 signature: `step(state, event, deps)`. */
export function step(state: unknown, _event: unknown, _deps: { hash(utf8: string): string }) {
  return { state, effects: [], terminal: false };
}

/** Frozen C3 projection: `{ state, size, outcome, stop_reason, spent, awaiting, needs_turn, guard_narrowed, tasks }`. */
export function projection(state: Record<string, unknown>) {
  return {
    state: "working",
    size: null,
    outcome: null,
    stop_reason: null,
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    awaiting: null,
    needs_turn: false,
    guard_narrowed: false,
    tasks: [],
    ...state,
  };
}

export function emergencyStop() {
  return [];
}

/** Present so formal startup reaches the lease and signal behaviour this child process exercises. */
export function detectRunaway() {
  return undefined;
}

export function allowedTools() {
  return [];
}

export function check() {
  return { allow: true, flags: [] };
}

export const AgentRuntime = {
  async start() {},
  async dispose() {},
  async runTurn() {
    return { kind: "decision", decision: { tool: "finish", args: { outcome: "fixed", summary: "done", evidence: [] } } };
  },
};

export const ContextBuilder = {
  build() {
    return { prompt_version: "p3", system: "s", user: "u" };
  },
};
