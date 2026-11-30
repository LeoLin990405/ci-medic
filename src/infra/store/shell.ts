// Unopened port object. create() returns this. start() grows a real backend later.
import type { EventStore } from "../../orchestration/index.js";
import { StoreUnavailable } from "./errors.js";

export interface StoreHooks {
  afterSeqAllocated?: () => void | Promise<void>;
  beforeFenceCheck?: () => void | Promise<void>;
  afterBulkheadCount?: () => void | Promise<void>;
  afterAdmissionCount?: () => void | Promise<void>;
  beforeCommandDone?: () => void | Promise<void>;
  afterKillMemberCommit?: () => void | Promise<void>;
  inAdvanceFn?: () => void | Promise<void>;
}

export interface StoreCreateOptions {
  hooks?: StoreHooks;
  migrationsDir?: string;
}

export interface Session {
  readonly kind: "postgres" | "fake";
  readonly config: unknown;
  readonly options?: StoreCreateOptions;
}

const sessions = new WeakMap<object, Session>();

function unavailable(): Promise<never> {
  return Promise.reject(new StoreUnavailable());
}

export function buildShell(
  kind: "postgres" | "fake",
  config: unknown,
  options: StoreCreateOptions | undefined,
): EventStore {
  const session: Session = options === undefined ? { kind, config } : { kind, config, options };
  const configRecord = config !== null && typeof config === "object" ? (config as Record<string, unknown>) : {};
  const tenantId = typeof configRecord["tenant_id"] === "string" && configRecord["tenant_id"].length > 0
    ? configRecord["tenant_id"]
    : "default";
  let starting: Promise<void> | undefined;
  const shellSubscribe = (channel: "goal_events" | "commands_ready", onSignal: () => void): Promise<() => void> => {
    if (starting === undefined) return unavailable();
    return starting.then(() => (store.subscribe !== shellSubscribe ? store.subscribe(channel, onSignal) : unavailable()));
  };
  const store: EventStore & { bound_tenant_id?: string } = {
    ...(kind === "postgres" ? { bound_tenant_id: tenantId } : {}),
    start: async () => {
      const run = (async () => {
        if (kind === "fake") {
          const { startFake } = await import("./fake/engine.js");
          await startFake(store, config, options?.hooks);
          return;
        }
        const { startPostgres } = await import("./postgres.js");
        await startPostgres(store, session);
      })();
      starting = run;
      try {
        await run;
      } finally {
        starting = undefined;
      }
    },
    dispose: async () => {
      if (kind === "fake") {
        const { disposeFake } = await import("./fake/engine.js");
        await disposeFake(store);
        return;
      }
      const { disposePostgres } = await import("./postgres.js");
      await disposePostgres(store);
    },
    createGoal: unavailable,
    getGoal: unavailable,
    listGoalsToAdvance: unavailable,
    listKillPending: unavailable,
    requestKill: unavailable,
    listIncompleteKills: unavailable,
    takeOverForKill: unavailable,
    resumeKill: unavailable,
    withGoalTx: unavailable,
    withEmergencyTx: unavailable,
    readEvents: unavailable,
    readSnapshot: unavailable,
    subscribe: shellSubscribe,
    getTask: unavailable,
    acquireLease: unavailable,
    renewLease: unavailable,
    releaseLease: unavailable,
    recordHeartbeat: unavailable,
    schedulerAlive: unavailable,
    claimCommands: unavailable,
    assertCommandLive: unavailable,
    beginSpawn: unavailable,
    appendCommandEvents: unavailable,
    completeCommand: unavailable,
    failCommand: unavailable,
    getCommand: unavailable,
    findCommandByIdemKey: unavailable,
    noteDelivery: unavailable,
    countRecentEvents: unavailable,
    revokeLease: unavailable,
    recordOperatorAction: unavailable,
    migrationStatus: async () => {
      if (kind !== "postgres") return unavailable();
      const { migrationStatus } = await import("./postgres.js");
      return migrationStatus(store, session);
    },
    appRoleCanMutateEvents: async () => {
      if (kind !== "postgres") return unavailable();
      const { appRoleCanMutateEvents } = await import("./postgres.js");
      return appRoleCanMutateEvents(store);
    },
    putBlob: unavailable,
    putArtifact: unavailable,
    getArtifact: unavailable,
  };
  sessions.set(store, session);
  return store;
}

export function storeSession(store: object): Session | undefined {
  return sessions.get(store);
}
