// D6 unit tests for graceful shutdown. The gate suite is not this file.
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../../helpers/importOrFail.js";

function watchShutdownCap(calls: string[]): { restore(): void } {
  const original = globalThis.setTimeout.bind(globalThis);
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms === 5_000) calls.push("cap");
    return original(fn, ms, ...(rest as []));
  }) as typeof setTimeout);
  return {
    restore() {
      spy.mockRestore();
    },
  };
}

it("on the first signal stops claiming, aborts turns without events, and releases leases", async () => {
  const beginShutdown = await importOrFail("src/orchestration/application/shutdown.ts", "beginShutdown");
  const calls: string[] = [];
  const cap = watchShutdownCap(calls);
  try {
    const result = await beginShutdown({
      runningCommands: ["c1"],
      stopClaiming() {
        calls.push("stopClaiming");
      },
      abortTurns(reason: string) {
        calls.push(`abort:${reason}`);
      },
      async pause(point: string) {
        calls.push(`pause:${point}`);
      },
      async waitTransactions(budgetMs: number) {
        calls.push(`wait:${budgetMs}`);
        return "done" as const;
      },
      releaseLeases() {
        calls.push("releaseLeases");
      },
    });
    expect(calls.indexOf("cap")).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("cap")).toBeLessThan(calls.indexOf("abort:shutdown"));
    expect(calls.indexOf("cap")).toBeLessThan(calls.indexOf("pause:shutdown.waiting_tx"));
    expect(calls).toEqual([
      "cap",
      "stopClaiming",
      "abort:shutdown",
      "pause:shutdown.waiting_tx",
      "wait:5000",
      "releaseLeases",
    ]);
    expect(result).toEqual({ exitCode: 0, commandsLeftClaimed: ["c1"] });
  } finally {
    cap.restore();
  }
});

it("exits 130 when a second signal arrives during the wait", async () => {
  const beginShutdown = await importOrFail("src/orchestration/application/shutdown.ts", "beginShutdown");
  const calls: string[] = [];
  const cap = watchShutdownCap(calls);
  try {
    const result = await beginShutdown({
      runningCommands: ["c1"],
      stopClaiming() {
        calls.push("stopClaiming");
      },
      abortTurns(reason: string) {
        calls.push(`abort:${reason}`);
      },
      async pause(point: string) {
        calls.push(`pause:${point}`);
      },
      async waitTransactions(budgetMs: number) {
        calls.push(`wait:${budgetMs}`);
        return "second" as const;
      },
      releaseLeases() {
        calls.push("releaseLeases");
      },
    });
    expect(calls.indexOf("cap")).toBeLessThan(calls.indexOf("abort:shutdown"));
    expect(result).toEqual({ exitCode: 130, commandsLeftClaimed: ["c1"] });
    expect(calls).toEqual(["cap", "stopClaiming", "abort:shutdown", "pause:shutdown.waiting_tx", "wait:5000"]);
  } finally {
    cap.restore();
  }
});

it("exits 130 within the pause when a second signal arrives before the pause ends", async () => {
  const beginShutdown = await importOrFail("src/orchestration/application/shutdown.ts", "beginShutdown");
  const calls: string[] = [];
  let signal: (() => void) | undefined;
  const started = Date.now();
  const result = await beginShutdown({
    runningCommands: ["c1"],
    stopClaiming() {
      calls.push("stopClaiming");
    },
    abortTurns(reason: string) {
      calls.push(`abort:${reason}`);
    },
    pause() {
      calls.push("pause:shutdown.waiting_tx");
      return new Promise<void>(() => undefined);
    },
    async waitTransactions() {
      calls.push("wait");
      return "done" as const;
    },
    releaseLeases() {
      calls.push("releaseLeases");
    },
    signals: {
      once(_event: "SIGINT" | "SIGTERM", listener: () => void) {
        if (signal === undefined) calls.push("arm-second");
        signal = listener;
      },
    },
    onArmed() {
      signal?.();
    },
  });
  expect(Date.now() - started).toBeLessThan(500);
  expect(result).toEqual({ exitCode: 130, commandsLeftClaimed: ["c1"] });
  expect(calls.indexOf("arm-second")).toBeLessThan(calls.indexOf("abort:shutdown"));
  expect(calls.indexOf("arm-second")).toBeLessThan(calls.indexOf("pause:shutdown.waiting_tx"));
  expect(calls).toEqual(["arm-second", "stopClaiming", "abort:shutdown", "pause:shutdown.waiting_tx"]);
});

it("releases leases when the transaction wait never returns within 5s", async () => {
  const beginShutdown = await importOrFail("src/orchestration/application/shutdown.ts", "beginShutdown");
  const calls: string[] = [];
  vi.useFakeTimers();
  try {
    const pending = beginShutdown({
      runningCommands: ["c1"],
      stopClaiming() {
        calls.push("stopClaiming");
      },
      abortTurns(reason: string) {
        calls.push(`abort:${reason}`);
      },
      async pause(point: string) {
        calls.push(`pause:${point}`);
      },
      waitTransactions(budgetMs: number) {
        calls.push(`wait:${budgetMs}`);
        return new Promise<"done">(() => undefined);
      },
      releaseLeases() {
        calls.push("releaseLeases");
      },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toEqual({ exitCode: 0, commandsLeftClaimed: ["c1"] });
    expect(calls).toEqual([
      "stopClaiming",
      "abort:shutdown",
      "pause:shutdown.waiting_tx",
      "wait:5000",
      "releaseLeases",
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("still drains when the pause rejects", async () => {
  const beginShutdown = await importOrFail("src/orchestration/application/shutdown.ts", "beginShutdown");
  const calls: string[] = [];
  const result = await beginShutdown({
    runningCommands: ["c1"],
    stopClaiming() {
      calls.push("stopClaiming");
    },
    abortTurns(reason: string) {
      calls.push(`abort:${reason}`);
    },
    pause() {
      calls.push("pause:shutdown.waiting_tx");
      return Promise.reject(new Error("pause failed"));
    },
    async waitTransactions(budgetMs: number) {
      calls.push(`wait:${budgetMs}`);
      return "done" as const;
    },
    releaseLeases() {
      calls.push("releaseLeases");
    },
  });
  expect(result).toEqual({ exitCode: 0, commandsLeftClaimed: ["c1"] });
  expect(calls).toEqual([
    "stopClaiming",
    "abort:shutdown",
    "pause:shutdown.waiting_tx",
    "wait:5000",
    "releaseLeases",
  ]);
});

it("still releases leases when an earlier shutdown step throws", async () => {
  const beginShutdown = await importOrFail("src/orchestration/application/shutdown.ts", "beginShutdown");
  const calls: string[] = [];
  const result = await beginShutdown({
    runningCommands: ["c1"],
    stopClaiming() {
      throw new Error("stop failed");
    },
    abortTurns(reason: string) {
      calls.push(`abort:${reason}`);
    },
    async pause(point: string) {
      calls.push(`pause:${point}`);
    },
    async waitTransactions(budgetMs: number) {
      calls.push(`wait:${budgetMs}`);
      return "done" as const;
    },
    releaseLeases() {
      calls.push("releaseLeases");
    },
  });
  expect(result).toEqual({ exitCode: 0, commandsLeftClaimed: ["c1"] });
  expect(calls).toEqual(["abort:shutdown", "pause:shutdown.waiting_tx", "wait:5000", "releaseLeases"]);
});

it("returns non-zero and redacts a rejected lease release", async () => {
  const beginShutdown = await importOrFail("src/orchestration/application/shutdown.ts", "beginShutdown");
  const secret = "sk-synthetic-key-0123456789abcdef";
  const logs: string[] = [];
  const result = await beginShutdown({
    runningCommands: ["c1"],
    stopClaiming() {},
    abortTurns() {},
    async pause() {},
    async waitTransactions() {
      return "done" as const;
    },
    releaseLeases() {
      return {
        then(_resolve: (value: unknown) => void, reject?: (error: unknown) => void) {
          reject?.(new Error(`lease ${secret} /tmp/work/goal`));
        },
      };
    },
    knownSecrets: [secret],
    log(line: string) {
      logs.push(line);
    },
  });
  expect(result.exitCode).not.toBe(0);
  expect(result.exitCode).not.toBe(130);
  expect(logs.length).toBeGreaterThan(0);
  expect(logs.join("\n")).not.toContain(secret);
  expect(logs.join("\n")).not.toContain("/tmp/work");
});
