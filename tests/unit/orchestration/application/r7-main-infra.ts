// Composition root -> `./infra/index.js`. The real C1 infra plus a test `EventStoreFactory`.
export * from "../../../../src/infra/index.js";
import { createWorldStore, log } from "./r7-main-world.js";

export const EventStoreFactory = {
  create(kind: string, config: unknown) {
    log({ call: "store.create", kind, config });
    const record = typeof config === "object" && config !== null ? (config as Record<string, unknown>) : {};
    if (kind === "postgres" && typeof record.database_url !== "string") {
      throw Object.assign(new Error("factory_invalid_config"), { code: "factory_invalid_config" });
    }
    return createWorldStore();
  },
};
