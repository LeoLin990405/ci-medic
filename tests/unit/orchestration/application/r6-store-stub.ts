import { delayed } from "./r6-helpers.js";

export function baseAsyncStore(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    async start() {},
    async dispose() {},
    async claimCommands() {
      return [];
    },
    subscribe() {
      return () => {};
    },
    async recordHeartbeat() {},
    async acquireLease() {
      return delayed({ epoch: 1 });
    },
    async renewLease() {
      return true;
    },
    async releaseLease() {
      return delayed(true);
    },
    async completeCommand() {
      return { ok: true };
    },
    async failCommand() {
      return { ok: true };
    },
    withGoalTx(_goalId: string, _lease: unknown, run: (tx: unknown) => unknown) {
      return Promise.resolve(run({}));
    },
    withEmergencyTx(_goalId: string, _lease: unknown, run: (tx: unknown) => unknown) {
      return Promise.resolve(run({}));
    },
    async listGoalsToAdvance() {
      return [];
    },
    async listKillPending() {
      return [];
    },
    takeOverForKill() {},
    resumeKill() {},
    async listIncompleteKills() {
      return [];
    },
    async readEvents() {
      return [];
    },
    async waitTransactions() {
      return delayed(undefined);
    },
    ...overrides,
  };
}