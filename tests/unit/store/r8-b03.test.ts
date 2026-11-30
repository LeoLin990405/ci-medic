// A listen candidate that connects and then fails must be closed before the next try.
// Eight refused subscriptions and one superseded epoch must not leave nine sockets open.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

class Probe {
  readonly sql: string[] = [];
  readonly handlers = new Map<string, () => unknown>();
  connects = 0;
  ended = 0;
  mode: "fail" | "epoch" | "ok" = "ok";

  on(event: string, listener: () => unknown): void {
    this.handlers.set(event, listener);
  }

  removeAllListeners(event?: string): void {
    if (event === undefined) this.handlers.clear();
    else this.handlers.delete(event);
  }

  async connect(): Promise<void> {
    if (this.connects > 0) throw new Error("Client has already been connected. You cannot reuse a client.");
    this.connects += 1;
  }

  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    this.sql.push(sql);
    if (sql.startsWith("LISTEN") && this.mode === "fail") throw new Error("listen refused");
    if (sql.startsWith("LISTEN") && this.mode === "epoch" && sql.includes("goal_events")) {
      this.handlers.get("error")?.();
    }
    return { rows: [] };
  }

  async end(): Promise<void> {
    this.ended += 1;
    this.handlers.get("end")?.();
  }
}

interface Bound {
  subscribe(channel: "goal_events" | "commands_ready", onSignal: () => void): Promise<() => void>;
}

function live(initial: Probe, created: readonly Probe[]): number {
  const born = created.filter((item) => item.connects > 0 && item.ended === 0).length;
  return born + (initial.ended === 0 ? 1 : 0);
}

it("R8-03 a failed or superseded listen client is closed before the next candidate", async () => {
  const initial = new Probe();
  const created: Probe[] = [];
  const released: Probe[] = [];
  const samples: number[] = [];
  let peak = 1;
  const note = (): void => {
    peak = Math.max(peak, live(initial, created));
  };
  const factory = (): Probe => {
    samples.push(live(initial, created));
    const probe = new Probe();
    const attempt = created.length + 1;
    if (attempt <= 8) probe.mode = "fail";
    else if (attempt === 9) probe.mode = "epoch";
    created.push(probe);
    const connect = probe.connect.bind(probe);
    probe.connect = async () => {
      await connect();
      note();
    };
    return probe;
  };
  const bindPostgres = await importOrFail<
    (
      store: Bound,
      client: { query(sql: string): Promise<{ rows: Record<string, unknown>[] }> },
      config: unknown,
      hooks: undefined,
      listen: Probe,
      lane: undefined,
      host: { factory: () => Probe; release: (client: Probe) => void },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const shutdown = await importOrFail<(store: object) => Promise<void>>(
    "src/infra/store/postgres/engine.ts",
    "shutdownPostgresEngine",
  );
  const store = {} as Bound;
  bindPostgres(store, { async query() { return { rows: [] }; } }, {
    tenant_id: "default", data_dir: tmp("r8-listen"), host_id: "host-a",
  }, undefined, initial, undefined, {
    factory,
    release(client) {
      released.push(client);
    },
  });
  await store.subscribe("goal_events", () => undefined);
  const onEnd = initial.handlers.get("end");
  if (onEnd === undefined) throw new Error("listen end handler missing");
  await onEnd();
  const winner = created[9];
  if (winner === undefined) throw new Error("listen recovery did not reach a successful candidate");
  expect(created).toHaveLength(10);
  expect(samples).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
  expect(peak).toBeLessThan(9);
  expect(live(initial, created)).toBe(1);
  expect(initial.ended).toBe(1);
  expect(created.slice(0, 9).every((item) => item.ended === 1)).toBe(true);
  expect(winner.ended).toBe(0);
  expect(winner.sql).toEqual(["LISTEN goal_events", "LISTEN commands_ready"]);
  expect(released).toHaveLength(10);
  expect(released).toContain(initial);
  expect(released.includes(winner)).toBe(false);
  await expect(shutdown(store)).resolves.toBeUndefined();
});
