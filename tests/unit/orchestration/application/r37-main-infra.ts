// Composition root -> `./infra/index.js`. Real C1 infra, with a store whose subscribe can fault.
export * from "../../../../src/infra/index.js";
import { existsSync } from "node:fs";
import { createWorldStore, log } from "./r7-main-world.js";

const MARKER = "/tmp/r37-secret-marker";

function waitForFile(file: string | undefined): Promise<void> {
  if (file === undefined) return Promise.resolve();
  return new Promise((resolve) => {
    const poll = (): void => {
      try {
        // A release file is a tiny marker; existence is enough.
        if (existsSync(file)) { resolve(); return; }
      } catch { /* keep polling */ }
      setTimeout(poll, 10);
    };
    poll();
  });
}

/** R38-01: a store that buffers one doorbell during startup and can hold its dispose. */
function startupSignalStore(base: ReturnType<typeof createWorldStore>, scenario: string) {
  let fired = false;
  return {
    ...base,
    subscribe(channel: string, onSignal: () => void) {
      log({ call: "store.subscribe", channel });
      if (scenario === "async-rejection") {
        // R40-07: the first subscription rejects asynchronously while dispose is held open, so the
        // composition root enters its async startup-rejection cleanup instead of the sync wiring one.
        return new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(startupFailure("async subscribe failed")), 120);
        });
      }
      if (!fired) {
        fired = true;
        // The notification arrives while doorbells are still closed: exactly the buffered case.
        onSignal();
      }
      return () => log({ call: "store.unsubscribe", channel });
    },
    async dispose() {
      log({ call: "store.dispose.enter" });
      if (scenario === "second-signal") return new Promise(() => undefined);
      await waitForFile(process.env["R38_RELEASE_DISPOSE"]);
      log({ call: "store.dispose" });
    },
    async claimCommands(input: { kinds?: readonly string[] }) {
      log({ call: "store.claimCommands", kinds: input.kinds });
      return [];
    },
    async acquireLease(goalId: string, holder: string) {
      log({ call: "store.acquireLease", goalId, holder });
      return { epoch: 1 };
    },
    async renewLease(goalId: string, holder: string, epoch: number) {
      log({ call: "store.renewLease", goalId, holder, epoch });
      return true;
    },
  };
}

function startupFailure(what: string): Error {
  const secret = process.env["DATABASE_URL"] ?? "";
  return Object.assign(new Error(`${what} ${secret} ${MARKER}`), { exitCode: 78 });
}

export const EventStoreFactory = {
  create(kind: string, config: unknown) {
    log({ call: "store.create", kind, config });
    const record = typeof config === "object" && config !== null ? (config as Record<string, unknown>) : {};
    if (kind === "postgres" && typeof record["database_url"] !== "string") {
      throw Object.assign(new Error("factory_invalid_config"), { code: "factory_invalid_config" });
    }
    const store = createWorldStore();
    const r38 = process.env["R38_SCENARIO"];
    if (r38 === "startup-signal" || r38 === "second-signal" || r38 === "sync-rejection" || r38 === "async-rejection") {
      return startupSignalStore(store, r38);
    }
    if (process.env["R37_FAULT"] !== "subscribe") return store;
    let subscriptions = 0;
    return {
      ...store,
      subscribe(channel: string) {
        subscriptions += 1;
        log({ call: "store.subscribe", channel });
        if (subscriptions === 1) return Promise.reject(startupFailure("subscribe failed"));
        const timer = setInterval(() => undefined, 60_000);
        void timer;
        return new Promise(() => undefined);
      },
    };
  },
};
