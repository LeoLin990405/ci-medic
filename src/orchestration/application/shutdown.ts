// First-signal shutdown. One 5s cap and the second-signal listener arm before any wait.
// Both race pause, the transaction drain, and lease release. A second signal exits 130.
// A rejected pause still drains. The cap ends a hang instead of leaving shutdown pending.
import { scrubPublicFailure } from "./dispatcher.js";

const WAIT_MS = 5_000;
const RELEASE_MS = 2_000;

function boundedWait(ms: number): { promise: Promise<"timeout">; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  return {
    promise,
    cancel() {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

export async function beginShutdown(deps: {
  runningCommands: readonly string[];
  stopClaiming(): void;
  abortTurns(reason: "shutdown"): void;
  pause(point: string): Promise<void>;
  waitTransactions(budgetMs: number): Promise<"done" | "second" | "timeout">;
  releaseLeases(): void | PromiseLike<void>;
  /**
   * R19-02: how many lease operations of this host — an acquire, a renewal or a takeover — have not
   * had their receipt applied yet. A drain that ran out of time may have left one in flight whose
   * epoch the store already granted, so the exit is 0 only when none is outstanding.
   */
  unresolvedLeaseOperations?(): number | PromiseLike<number>;
  knownSecrets?: readonly string[];
  log?(line: string): void;
  secondSignal?: Promise<"second">;
  signals?: { once(event: "SIGINT" | "SIGTERM", listener: () => void): void };
  onArmed?: () => void;
}): Promise<{ exitCode: 0 | 1 | 130; commandsLeftClaimed: readonly string[] }> {
  const cap = boundedWait(WAIT_MS);
  const second = new Promise<"second">((resolve) => {
    const mark = () => resolve("second");
    if (deps.secondSignal) void deps.secondSignal.then(mark);
    deps.signals?.once("SIGINT", mark);
    deps.signals?.once("SIGTERM", mark);
  });
  deps.onArmed?.();
  const left = { exitCode: 130 as const, commandsLeftClaimed: deps.runningCommands };
  const stage = async <T>(work: Promise<T>): Promise<T | "second" | "timeout"> => {
    void work.catch(() => undefined);
    return Promise.race([work, second, cap.promise]);
  };
  /**
   * R19-02: whether no lease operation of this host is outstanding. An operation still unanswered
   * — or a port that cannot say within the budget — is not a confirmation.
   */
  const leaseOperationsSettled = async (): Promise<boolean | "second"> => {
    if (deps.unresolvedLeaseOperations === undefined) return true;
    const answer = new Promise<boolean>((resolve) => {
      void Promise.resolve(deps.unresolvedLeaseOperations?.()).then(
        (count) => resolve(typeof count === "number" && Number.isFinite(count) && count <= 0),
        () => resolve(false),
      );
    });
    const limit = boundedWait(RELEASE_MS);
    try {
      return await Promise.race([answer, limit.promise.then(() => false), second.then(() => "second" as const)]);
    } finally {
      limit.cancel();
    }
  };
  try {
    try {
      deps.stopClaiming();
    } catch {
      // A failed stop must not skip abort, the drain, or the lease release.
    }
    try {
      deps.abortTurns("shutdown");
    } catch {
      // A failed abort must not skip the drain or the lease release.
    }
    try {
      const paused = await stage(deps.pause("shutdown.waiting_tx").then(() => "paused" as const));
      if (paused === "second") return left;
    } catch {
      // A rejected pause must not skip the drain or the lease release.
    }
    let drainTimedOut = false;
    try {
      const waitPromise = Promise.resolve(deps.waitTransactions(WAIT_MS));
      let fulfilled: "done" | "second" | "timeout" | undefined;
      const tracked = waitPromise.then((value) => {
        fulfilled = value;
        return value;
      });
      const raced = await stage(tracked);
      if (raced === "second" || fulfilled === "second") return left;
      await Promise.resolve();
      if (fulfilled !== "done") drainTimedOut = true;
    } catch {
      drainTimedOut = true;
    }
    const releaseCap = boundedWait(RELEASE_MS);
    const stageRelease = async <T>(work: Promise<T>): Promise<T | "second" | "timeout"> => {
      void work.catch(() => undefined);
      return Promise.race([work, second, releaseCap.promise]);
    };
    try {
      const maybe = deps.releaseLeases();
      const releasePromise = Promise.resolve(maybe);
      let releasedOk = false;
      const trackedRelease = releasePromise.then(() => {
        releasedOk = true;
        return "released" as const;
      });
      const released = await stageRelease(trackedRelease);
      if (released === "second") return left;
      await Promise.resolve();
      if (!releasedOk) return { exitCode: 1, commandsLeftClaimed: deps.runningCommands };
    } catch (error) {
      const message = error instanceof Error ? error.message : "lease release failed";
      deps.log?.(`lease.release.failed ${scrubPublicFailure(message, deps.knownSecrets ?? [])}`);
      return { exitCode: 1, commandsLeftClaimed: deps.runningCommands };
    } finally {
      releaseCap.cancel();
    }
    // R19-02: the drain cap ending is read here, not merely noted. A lease operation still in flight
    // at that moment may already have granted this host an epoch whose receipt has not arrived, so
    // nothing outstanding — or a port that cannot say — is not a confirmed release.
    // R32-03: recovery claimCommands and emergencyFlushInflight are part of waitTransactions.
    // releaseLeases refuses dispose when either is still unsettled after the lease-settle budget,
    // and that refusal is the non-zero exit from the release stage above. Exit 0 requires both
    // to have settled inside the drain plus that budget.
    if (drainTimedOut) {
      const settled = await leaseOperationsSettled();
      if (settled === "second") return left;
      if (!settled) {
        deps.log?.("lease.release.unconfirmed");
        return { exitCode: 1, commandsLeftClaimed: deps.runningCommands };
      }
    }
    return { exitCode: 0, commandsLeftClaimed: deps.runningCommands };
  } finally {
    cap.cancel();
  }
}
