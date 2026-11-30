import { configDefaults, defineConfig } from "vitest/config";

const storeContract = "tests/contract/event-store/**/*.test.ts";

// R28-06: unbounded default workers (≈CPU count) oversubscribe process-heavy
// execution/review suites on this host and cause timeout / exit-137 flakes under
// default concurrency. Cap the pool; `--maxWorkers=1` still overrides for serial gates.
export default defineConfig({
  test: {
    maxWorkers: 4,
    minWorkers: 1,
    project: ["default", process.env.GATE_DATABASE_URL ? "postgres" : "fake"],
    projects: [
      { test: { name: "default", exclude: [...configDefaults.exclude, storeContract] } },
      { test: { name: "postgres", include: [storeContract], provide: { eventStoreKind: "postgres" } } },
      { test: { name: "fake", include: [storeContract], provide: { eventStoreKind: "fake" } } },
    ],
  },
});
