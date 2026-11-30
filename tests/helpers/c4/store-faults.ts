import {
  IdempotencyConflict,
  KillRequested,
  StoreUnavailable,
} from "../../../src/infra/store/errors.js";
import type { StoreFault } from "./harness.js";

export type StoreFaultOperation = "withGoalTx" | "appendEvent" | "enqueueCommand" | "advanceCursor";

export interface StoreFaultCounts {
  calls: Record<StoreFaultOperation, number>;
  matched: Record<StoreFaultOperation, number>;
  injected: Record<StoreFaultOperation, number>;
}

const TX_APPEND_ALIASES = new Set(["appendEvent", "appendEvents", "append"]);
const FAULT_ERRORS = new Set<StoreFault["error"]>(["StoreUnavailable", "KillRequested", "IdempotencyConflict", "Boom"]);

function configuredOperation(method: string): StoreFaultOperation | undefined {
  if (method === "withGoalTx" || method === "enqueueCommand" || method === "advanceCursor") return method;
  if (method === "appendEvent") return "appendEvent";
  return undefined;
}

function observedOperation(method: string): StoreFaultOperation | undefined {
  if (method === "withGoalTx" || method === "enqueueCommand" || method === "advanceCursor") return method;
  if (TX_APPEND_ALIASES.has(method)) return "appendEvent";
  return undefined;
}

function matchesText(args: readonly unknown[], text: string | undefined): boolean {
  if (text === undefined) return true;
  try {
    return JSON.stringify(args).includes(text);
  } catch {
    return false;
  }
}

function faultError(kind: StoreFault["error"]): Error {
  switch (kind) {
    case "StoreUnavailable": return new StoreUnavailable();
    case "KillRequested": return new KillRequested();
    case "IdempotencyConflict": return new IdempotencyConflict();
    case "Boom": {
      const error = new Error("Boom");
      error.name = "Boom";
      return error;
    }
    default: throw new TypeError("unsupported C4 store fault error");
  }
}

/**
 * Test-only decorator for C4 store fault operations. Goal transactions and their tx
 * objects remain the real C2 objects; only selected method calls are rejected before delegation.
 * It emits only operation counters and never records or returns call arguments.
 */
export function wrapStoreFaults<T extends object>(rawStore: T, plans: readonly StoreFault[]): {
  store: T;
  counts(): StoreFaultCounts;
} {
  if (!Array.isArray(plans)) throw new TypeError("invalid C4 store fault plans");
  const entries = plans.map((plan) => {
    if (typeof plan !== "object" || plan === null || Array.isArray(plan)) {
      throw new TypeError("invalid C4 store fault plan");
    }
    const operation = configuredOperation(plan.method);
    if (operation === undefined) {
      throw new TypeError("unsupported C4 store fault method");
    }
    if (!FAULT_ERRORS.has(plan.error)) throw new TypeError("unsupported C4 store fault error");
    if (plan.match !== undefined && typeof plan.match !== "string") {
      throw new TypeError("invalid C4 store fault match");
    }
    const after = plan.after ?? 0;
    const times = plan.times ?? 1;
    if (!Number.isSafeInteger(after) || after < 0 || (times !== "always" && (!Number.isSafeInteger(times) || times < 1))) {
      throw new TypeError("invalid C4 store fault count");
    }
    return { plan, operation, after, times, injected: 0 };
  });
  const counts: StoreFaultCounts = {
    calls: { withGoalTx: 0, appendEvent: 0, enqueueCommand: 0, advanceCursor: 0 },
    matched: { withGoalTx: 0, appendEvent: 0, enqueueCommand: 0, advanceCursor: 0 },
    injected: { withGoalTx: 0, appendEvent: 0, enqueueCommand: 0, advanceCursor: 0 },
  };

  const injectedError = (operation: StoreFaultOperation, args: readonly unknown[]): Error | undefined => {
    counts.calls[operation]++;
    for (const entry of entries) {
      if (entry.operation !== operation || !matchesText(args, entry.plan.match)) continue;
      counts.matched[operation]++;
      if (entry.after > 0) {
        entry.after--;
        continue;
      }
      if (entry.times !== "always" && entry.injected >= entry.times) continue;
      entry.injected++;
      counts.injected[operation]++;
      return faultError(entry.plan.error);
    }
    return undefined;
  };

  const wrapTransaction = (transaction: object): object => new Proxy(transaction, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      const operation = observedOperation(String(property));
      if (typeof value !== "function") return value;
      if (operation === undefined || operation === "withGoalTx") return value.bind(target);
      return function wrappedTransactionMethod(this: unknown, ...args: unknown[]): unknown {
        const error = injectedError(operation, args);
        if (error !== undefined) return Promise.reject(error);
        return Reflect.apply(value, target, args);
      };
    },
  });

  const store = new Proxy(rawStore, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      const operation = observedOperation(String(property));
      if (typeof value !== "function") return value;
      if (operation === undefined) return value.bind(target);
      return function wrappedStoreMethod(this: unknown, ...args: unknown[]): unknown {
        const error = injectedError(operation, args);
        if (error !== undefined) return Promise.reject(error);
        if (operation !== "withGoalTx" || typeof args[2] !== "function") {
          return Reflect.apply(value, target, args);
        }
        const callback = args[2] as (transaction: object, ...rest: unknown[]) => unknown;
        const wrappedArgs = [...args];
        wrappedArgs[2] = (transaction: object, ...rest: unknown[]) =>
          callback(wrapTransaction(transaction), ...rest);
        return Reflect.apply(value, target, wrappedArgs);
      };
    },
  });

  return { store, counts: () => structuredClone(counts) };
}
