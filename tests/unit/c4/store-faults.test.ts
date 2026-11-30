import { expect, it } from "vitest";
import { IdempotencyConflict, KillRequested, StoreUnavailable } from "../../../src/infra/store/errors.js";
import type { StoreFault } from "../../helpers/c4/harness.js";
import { wrapStoreFaults } from "../../helpers/c4/store-faults.js";

interface TestTx {
  appendEvents(drafts: readonly unknown[]): Promise<void>;
  append?(draft: unknown): Promise<void>;
  enqueueCommand(command: { kind: string }): Promise<number>;
  readCount?(): number;
  enqueued: number;
}

function realStore(tx: TestTx) {
  let committed = false;
  return {
    async withGoalTx(_goalId: string, _lease: unknown, callback: (transaction: TestTx) => Promise<unknown>) {
      try {
        const result = await callback(tx);
        committed = true;
        return result;
      } catch (error) {
        throw error;
      }
    },
    committed: () => committed,
  };
}

it("wraps the actual C2 transaction append method and preserves rejection/rollback", async () => {
  const tx: TestTx = {
    enqueued: 0,
    async appendEvents() { throw new Error("unreached"); },
    async append() { throw new Error("unreached"); },
    async enqueueCommand() { return 0; },
  };
  const raw = realStore(tx);
  const wrapped = wrapStoreFaults(raw, [{ method: "appendEvent", match: "read_evidence", error: "StoreUnavailable" }]);

  await expect(wrapped.store.withGoalTx("goal", {}, async (transaction) =>
    transaction.appendEvents([{ type: "agent.tool.called", tool: "read_evidence" }]),
  )).rejects.toBeInstanceOf(StoreUnavailable);
  expect(raw.committed()).toBe(false);
  expect(wrapped.counts()).toEqual({
    calls: { withGoalTx: 1, appendEvent: 1, enqueueCommand: 0, advanceCursor: 0 },
    matched: { withGoalTx: 0, appendEvent: 1, enqueueCommand: 0, advanceCursor: 0 },
    injected: { withGoalTx: 0, appendEvent: 1, enqueueCommand: 0, advanceCursor: 0 },
  });
});

it("maps appendEvent plans to the actual tx.append alias without changing this", async () => {
  const tx: TestTx = {
    enqueued: 0,
    async appendEvents() { return; },
    async append(draft) {
      expect(this).toBe(tx);
      expect(draft).toMatchObject({ type: "synthetic-k" });
    },
    async enqueueCommand() { return 0; },
  };
  const raw = realStore(tx);
  const wrapped = wrapStoreFaults(raw, [{ method: "appendEvent", match: "synthetic-k", error: "IdempotencyConflict" }]);
  await expect(wrapped.store.withGoalTx("goal", {}, (transaction) =>
    transaction.append?.({ type: "synthetic-k" }) ?? Promise.resolve(),
  )).rejects.toBeInstanceOf(IdempotencyConflict);
  expect(raw.committed()).toBe(false);
});

it("applies match and skip counts to the real store call and preserves typed C2 errors", async () => {
  const tx: TestTx = {
    enqueued: 0,
    async appendEvents() { return; },
    async enqueueCommand() { return 0; },
  };
  const raw = realStore(tx);
  const wrapped = wrapStoreFaults(raw, [{ method: "withGoalTx", match: "goal-A", error: "KillRequested", after: 1, times: 1 }]);
  await wrapped.store.withGoalTx("goal-A", {}, async () => "first call passed");
  await expect(wrapped.store.withGoalTx("goal-A", {}, async () => "unreachable")).rejects.toBeInstanceOf(KillRequested);
  expect(raw.committed()).toBe(true);
  expect(wrapped.counts()).toEqual({
    calls: { withGoalTx: 2, appendEvent: 0, enqueueCommand: 0, advanceCursor: 0 },
    matched: { withGoalTx: 2, appendEvent: 0, enqueueCommand: 0, advanceCursor: 0 },
    injected: { withGoalTx: 1, appendEvent: 0, enqueueCommand: 0, advanceCursor: 0 },
  });
});

it("faults transaction enqueueCommand once, then delegates with the original receiver", async () => {
  const tx: TestTx = {
    enqueued: 0,
    async appendEvents() { return; },
    async enqueueCommand(command) {
      this.enqueued++;
      return this.enqueued + command.kind.length;
    },
    readCount() { return this.enqueued; },
  };
  const wrapped = wrapStoreFaults(realStore(tx), [{ method: "enqueueCommand", match: "start_worker", error: "StoreUnavailable" }]);
  await expect(wrapped.store.withGoalTx("goal", {}, (transaction) =>
    transaction.enqueueCommand({ kind: "start_worker" }),
  )).rejects.toBeInstanceOf(StoreUnavailable);
  await expect(wrapped.store.withGoalTx("goal", {}, (transaction) =>
    transaction.enqueueCommand({ kind: "start_worker" }),
  )).resolves.toBe(13);
  await wrapped.store.withGoalTx("goal", {}, async (transaction) => {
    expect(transaction.readCount?.()).toBe(1);
  });
  expect(tx.enqueued).toBe(1);
  expect(wrapped.counts().injected.enqueueCommand).toBe(1);
});

it("rejects methods outside the C4 fault allowlist", () => {
  const raw = realStore({
    enqueued: 0,
    async appendEvents() { return; },
    async enqueueCommand() { return 0; },
  });
  expect(() => wrapStoreFaults(raw, [{ method: "requestKill", error: "KillRequested" }])).toThrow(/unsupported C4 store fault method/);
});

it("fails closed on malformed fault plans", () => {
  const raw = realStore({
    enqueued: 0,
    async appendEvents() { return; },
    async enqueueCommand() { return 0; },
  });
  expect(() => wrapStoreFaults(raw, [null as unknown as StoreFault])).toThrow(/invalid C4 store fault plan/);
  expect(() => wrapStoreFaults(raw, [{ method: "withGoalTx", error: "other" } as unknown as StoreFault])).toThrow(/unsupported C4 store fault error/);
  expect(() => wrapStoreFaults(raw, [{ method: "withGoalTx", error: "StoreUnavailable", match: 1 } as unknown as StoreFault])).toThrow(/invalid C4 store fault match/);
  expect(() => wrapStoreFaults(raw, "bad" as unknown as readonly StoreFault[])).toThrow(/invalid C4 store fault plans/);
});
