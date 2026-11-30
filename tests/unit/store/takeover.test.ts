// C2 takeover has its own wait budget; ordinary advances retain their session policy.
import { expect, it } from "vitest";
import type { EventStore } from "../../../src/orchestration/ports/event-store.js";
import type { bindPostgres, PgLease, PgQueryable } from "../../../src/infra/store/postgres/engine.js";
import { importAllOrFail } from "../../helpers/importOrFail.js";

it("C2-LEASE-03 applies the age limit only to a blocker authorized for this Goal", async () => {
  const api = await importAllOrFail<Record<string, number>>("src/infra/store/takeover.ts", [
    "TAKEOVER_WAIT_MS",
    "TAKEOVER_MIN_TX_AGE_MS",
    "TAKEOVER_LOCK_TIMEOUT_MS",
  ]);
  expect(api["TAKEOVER_WAIT_MS"]).toBe(500);
  expect(api["TAKEOVER_MIN_TX_AGE_MS"]).toBe(1000);
  expect(api["TAKEOVER_LOCK_TIMEOUT_MS"]).toBe(3000);
  const sql = await importAllOrFail<Record<string, string>>("src/infra/store/postgres/sql.ts", [
    "SQL_ADVANCE_TX_GUARD",
    "SQL_INTERRUPT_KILL_BLOCKER",
  ]);
  expect(sql["SQL_ADVANCE_TX_GUARD"]).toBe("SELECT set_config('application_name', $1, true)");
  const interrupt = sql["SQL_INTERRUPT_KILL_BLOCKER"];
  expect(interrupt).toContain("pg_blocking_pids");
  expect(interrupt).toContain("current_database()");
  expect(interrupt).toContain("current_user");
  expect(interrupt).toContain("starts_with(blocker.application_name");
  expect(interrupt).toContain("blocker.xact_start");
  expect(interrupt).toContain("g.goal_id = $3");
  expect(interrupt).toContain("k.tenant_id = $1");
});

it("uses the bypass when a replacement cancel connection does not become ready", async () => {
  const { bindPostgres: bind } = await importAllOrFail<{ bindPostgres: typeof bindPostgres }>(
    "src/infra/store/postgres/engine.ts", ["bindPostgres"],
  );
  const sql = await importAllOrFail<Record<string, string>>("src/infra/store/postgres/sql.ts", [
    "SQL_KILL_TAKEOVER_AUTH", "SQL_LOCK_GOAL", "SQL_KILL_TAKEOVER_LEASE", "SQL_INTERRUPT_KILL_BLOCKER",
  ]);
  const goalId = "g_01JD00000000000000000000A1";
  const goalRow = { id: goalId, tenant_id: "default", state: "working", last_seq: 1, kill_requested: true };
  const goalLock = Promise.withResolvers<{ rows: Record<string, unknown>[] }>();
  const replacement = Promise.withResolvers<PgLease>();
  const lateReturn = Promise.withResolvers<void>();
  const transaction: PgQueryable = {
    async query(statement) {
      if (statement === sql.SQL_KILL_TAKEOVER_AUTH) return { rows: [{ authorized: 1 }] };
      if (statement === "SELECT pg_backend_pid() AS pid") return { rows: [{ pid: 91 }] };
      if (statement === sql.SQL_LOCK_GOAL) return goalLock.promise;
      if (statement === sql.SQL_KILL_TAKEOVER_LEASE) return { rows: [{ epoch: 2 }] };
      return { rows: [] };
    },
  };
  let attempts = 0;
  let interrupts = 0;
  const bypass: PgQueryable = {
    async query(statement) {
      expect(statement).toBe(sql.SQL_INTERRUPT_KILL_BLOCKER);
      interrupts += 1;
      goalLock.resolve({ rows: [goalRow] });
      return { rows: [{ terminated: true }] };
    },
  };
  const store = {} as EventStore;
  bind(store, transaction, { tenant_id: "default", host_id: "host-b" }, undefined, undefined, {
    async lease(kind) {
      if (kind === "cancel") return replacement.promise;
      expect(kind).toBe("bypass");
      attempts += 1;
      return { client: attempts === 1 ? transaction : bypass, release() {} };
    },
  });
  const taken = store.takeOverForKill(goalId, "kill-fixture", "host-b");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      taken,
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 2_000); }),
    ]);
    expect(result).toEqual({ epoch: 2 });
    expect(interrupts).toBe(1);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    goalLock.resolve({ rows: [goalRow] });
    replacement.resolve({ client: transaction, release: () => lateReturn.resolve() });
    await taken.catch(() => undefined);
  }
  await lateReturn.promise;
});
