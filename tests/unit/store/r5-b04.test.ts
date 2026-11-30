// A configured host id and caller-supplied payload keys must not copy a known secret.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const SECRET = "alphasecretvalue01";
const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const CAUSE = "e_01JD00000000000000000000C2";
const TS = "2026-11-28T00:00:00.000Z";
const SHA = "ab".repeat(32);

interface Call {
  sql: string;
  params: readonly unknown[];
}

class Client {
  readonly calls: Call[] = [];

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ sql, params });
    if (sql.includes("UPDATE goal_leases") && sql.includes("RETURNING epoch")) return { rows: [{ epoch: 1 }] };
    return { rows: [] };
  }
}

interface Store {
  renewLease(goalId: string, holder: string, epoch: number, ttl: number): Promise<boolean>;
}

async function bind(store: Store, db: Client): Promise<void> {
  const bindPostgres = await importOrFail<
    (store: Store, client: Client, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, db, {
    tenant_id: "default",
    data_dir: tmp("r5-secret"),
    host_id: SECRET,
    known_secrets: [SECRET],
  });
}

function outputPayload(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    task_id: TASK,
    line_no: 1,
    stream: "stdout",
    text: "ok",
    truncated: false,
    tool_signature: null,
    ...extra,
  };
}

async function prepare(payload: Record<string, unknown>): Promise<unknown> {
  const { prepareEvent } = await importAllOrFail("src/infra/store/index.ts", ["prepareEvent"]);
  return prepareEvent({
    type: "worker.output",
    v: 1,
    actor: "worker:mock",
    task_id: TASK,
    causation_id: CAUSE,
    idem_key: "worker.output:1",
    payload,
  }, {
    entry: "appendCommandEvents",
    commandKind: "start_worker",
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 1,
    id: CAUSE,
    ts: TS,
    prev_hash: SHA,
    knownSecrets: [SECRET],
  });
}

function leaked(error: unknown): string {
  const body = typeof (error as { toJSON?: () => unknown }).toJSON === "function"
    ? (error as { toJSON: () => unknown }).toJSON()
    : error;
  return JSON.stringify(error) + JSON.stringify(body);
}

it("R5-04 a configured host id that is a known secret never reaches a heartbeat parameter", async () => {
  const db = new Client();
  const store = {} as Store;
  const outcome = await bind(store, db).then(
    () => store.renewLease(GOAL, "h1", 1, 60_000),
    (error: unknown) => error,
  ).then((value) => value, (error: unknown) => error);
  expect(outcome).toMatchObject({ name: "InvalidEvent", errors: [{ path: "/host_id" }] });
  expect(JSON.stringify(db.calls)).not.toContain(SECRET);
  expect(JSON.stringify(outcome)).not.toContain(SECRET);
});

it("R5-04 the fake store rejects a configured host id that is a known secret", async () => {
  const factory = await importOrFail<{
    create(kind: string, config: unknown): { start(): Promise<void>; dispose(): Promise<void> };
  }>("src/infra/store/index.ts", "EventStoreFactory");
  let caught: unknown = "accepted";
  try {
    const store = factory.create("fake", {
      host_id: SECRET,
      knownSecrets: [SECRET],
      clock: { now: () => Date.parse(TS) },
    });
    await store.start();
    await store.dispose();
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({ name: "InvalidEvent", errors: [{ path: "/host_id" }] });
  expect(JSON.stringify(caught)).not.toContain(SECRET);
});

it("R5-04 an extra payload key that is a known secret stays out of the error", async () => {
  const error = await prepare(outputPayload({ [SECRET]: 1n })).then(() => "accepted", (caught: unknown) => caught);
  expect(error).toMatchObject({ name: "InvalidEvent" });
  expect(leaked(error)).not.toContain(SECRET);
});

it("R5-04 a nested payload key that is a known secret stays out of the error", async () => {
  const error = await prepare(outputPayload({ detail: { [SECRET]: 1n } })).then(
    () => "accepted",
    (caught: unknown) => caught,
  );
  expect(error).toMatchObject({ name: "InvalidEvent" });
  expect(leaked(error)).not.toContain(SECRET);
});
