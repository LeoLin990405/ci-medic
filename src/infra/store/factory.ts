// EventStoreFactory. Uses C1 createFactory for kind, config, and production-fake checks.
// create() does no IO. start() opens resources; D1's postgres start waits for the migrator.
import { createFactory, type Created } from "../../shared-kernel/index.js";
import type { EventStore } from "../../orchestration/index.js";
import { buildShell, type StoreCreateOptions, type StoreHooks } from "./shell.js";

export type { StoreCreateOptions, StoreHooks } from "./shell.js";

interface Coded extends Error {
  code: string;
}

function coded(code: string, detail: string): Coded {
  const error = new Error(detail.length > 0 ? `${code} ${detail}` : code) as Coded;
  error.name = code;
  error.code = code;
  return error;
}

function nodeEnv(): string | undefined {
  // C2-FACT-01 reads NODE_ENV here. C1's helper does the same inside shared-kernel,
  // which the src env rule does not cover.
  // eslint-disable-next-line no-restricted-properties
  return process.env["NODE_ENV"];
}

function validatePostgres(config: unknown): { path: string }[] {
  if (typeof config !== "object" || config === null) return [{ path: "/database_url" }];
  const url = (config as { database_url?: unknown }).database_url;
  if (typeof url !== "string" || !/^postgres(ql)?:\/\/\S+$/.test(url)) return [{ path: "/database_url" }];
  const tenant = (config as { tenant_id?: unknown }).tenant_id;
  if (tenant !== undefined && (typeof tenant !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(tenant))) {
    return [{ path: "/tenant_id" }];
  }
  return [];
}

function validateFake(config: unknown): { path: string }[] {
  if (typeof config !== "object" || config === null || Array.isArray(config)) return [{ path: "/" }];
  return [];
}

function parseOptions(options: unknown): StoreCreateOptions {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw coded("factory_invalid_config", "/options");
  }
  const record = options as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "hooks" && key !== "migrationsDir") throw coded("factory_invalid_config", "/options");
  }
  const parsed: StoreCreateOptions = {};
  if ("hooks" in record) {
    const hooks = record["hooks"];
    if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
      throw coded("factory_invalid_config", "/options");
    }
    for (const value of Object.values(hooks)) {
      if (value !== undefined && typeof value !== "function") throw coded("factory_invalid_config", "/options");
    }
    parsed.hooks = hooks as StoreHooks;
  }
  if ("migrationsDir" in record) {
    const dir = record["migrationsDir"];
    if (typeof dir !== "string" || dir.length === 0) throw coded("factory_invalid_config", "/options");
    parsed.migrationsDir = dir;
  }
  return parsed;
}

let pendingOptions: StoreCreateOptions | undefined;

const inner = createFactory<EventStore>("EventStore");
inner.register("postgres", {
  validate: validatePostgres,
  create: (config): Created<EventStore> => ({ port: buildShell("postgres", config, pendingOptions) }),
});
inner.register("fake", {
  validate: validateFake,
  create: (config): Created<EventStore> => ({ port: buildShell("fake", config, pendingOptions) }),
});

export const EventStoreFactory = {
  create(kind: string, config: unknown, options?: unknown): EventStore {
    if (options !== undefined && nodeEnv() !== "test") throw coded("factory_invalid_config", "/options");
    const parsed = options === undefined ? undefined : parseOptions(options);
    pendingOptions = parsed;
    try {
      return inner.create(kind, config).port;
    } finally {
      pendingOptions = undefined;
    }
  },
};
