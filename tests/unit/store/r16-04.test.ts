// R16-04: after K1 commits, a K2 StoreUnavailable must keep partial and kill_id.
// A failure during COMMIT must also keep commit_unknown. The same key then
// finishes K2 once.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const KILL = `kill-${"a".repeat(32)}`;
const REQUEST = "r_01JD00000000000000000000R1";
const ACTOR = "operator:operator";
const CAUSE = "e_01JD00000000000000000000E1";
const tmp = useTmpDirs();

type Rows = Record<string, unknown>[];
type FailMode = "before" | "commit";

interface PgStore {
  requestKill(
    target: string,
    actor: string,
    killId: string,
    meta: { request_id: string; audit: Record<string, unknown> },
  ): Promise<{ goal_ids: string[] }>;
}

class Session {
  readonly calls: string[] = [];
  readonly connection = {
    stream: { destroy: (): void => undefined },
    socket: { destroy: (): void => undefined },
  };
  killState: "absent" | "registered" | "completed" = "absent";
  durableCompletes = 0;
  private commits = 0;
  private txComplete = false;
  private failedBefore = false;

  constructor(readonly mode: FailMode, private readonly boom: new () => Error) {}

  on(): void { return undefined; }
  end(): Promise<void> { return Promise.resolve(); }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push(sql);
    if (sql === "BEGIN") {
      this.txComplete = false;
      return { rows: [] };
    }
    if (sql === "ROLLBACK") return { rows: [] };
    if (sql === "COMMIT") {
      this.commits += 1;
      if (this.mode === "commit" && this.commits === 2) {
        throw Object.assign(new Error("commit timed out"), { code: "ECONNRESET" });
      }
      if (this.txComplete) {
        this.killState = "completed";
        this.durableCompletes += 1;
      }
      return { rows: [] };
    }
    if (sql.includes("lock_timeout") && this.mode === "before" && !this.failedBefore) {
      this.failedBefore = true;
      throw new this.boom();
    }
    if (sql.includes("INSERT INTO kill_requests")) {
      if (this.killState === "absent") this.killState = "registered";
      return { rows: [] };
    }
    if (sql.includes("FROM kill_requests")) {
      if (this.killState === "absent") return { rows: [] };
      return { rows: [{ kill_id: KILL, scope: "goal", target: GOAL, actor: ACTOR, state: this.killState, request_id: REQUEST, request_role: "operator", request_action: "goal_kill" }] };
    }
    if (sql.includes("UPDATE kill_requests") && sql.includes("completed")) {
      this.txComplete = true;
      return { rows: [] };
    }
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 42 }] };
    if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) {
      return { rows: [{
        id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
        objective: "fix", last_seq: 1, last_hash: "ab".repeat(32), kill_requested: false,
        needs_turn: false, projection_source: "normal",
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
        budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
      }] };
    }
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-29T00:00:00.000Z" }] };
    if (sql.includes("type = 'goal.received'")) return { rows: [{ id: CAUSE }] };
    if (sql.includes("DISTINCT task_id")) return { rows: [] };
    void params;
    return { rows: [] };
  }
}

function meta(): { request_id: string; audit: Record<string, unknown> } {
  return {
    request_id: REQUEST,
    audit: { role: "operator", action: "goal_kill", target: GOAL, request_id: REQUEST, kill_id: KILL },
  };
}

async function open(mode: FailMode): Promise<{ store: PgStore; session: Session }> {
  const StoreUnavailable = await importOrFail<new () => Error>("src/infra/store/errors.ts", "StoreUnavailable");
  const bindPostgres = await importOrFail<
    (store: PgStore, client: Session, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const session = new Session(mode, StoreUnavailable);
  const store = {} as PgStore;
  bindPostgres(store, session, { tenant_id: "default", data_dir: tmp(`r16-04-${mode}`), host_id: "host-a" });
  return { store, session };
}

async function settle(pending: Promise<unknown>): Promise<unknown> {
  return pending.then((value) => value, (error: unknown) => error);
}

it("R16-04 a StoreUnavailable inside K2 after K1 keeps partial and kill_id, and the retry commits K2 once", async () => {
  const { store, session } = await open("before");
  const first = await settle(store.requestKill(GOAL, ACTOR, KILL, meta()));
  expect(first).toMatchObject({ name: "StoreUnavailable", partial: true, kill_id: KILL });
  await expect(store.requestKill(GOAL, ACTOR, KILL, meta())).resolves.toEqual({ goal_ids: [GOAL] });
  await expect(store.requestKill(GOAL, ACTOR, KILL, meta())).resolves.toEqual({ goal_ids: [GOAL] });
  expect(session.durableCompletes).toBe(1);
});

it("R16-04 a lost K2 COMMIT keeps partial, kill_id, and commit_unknown, and the retry commits K2 once", async () => {
  const { store, session } = await open("commit");
  const first = await settle(store.requestKill(GOAL, ACTOR, KILL, meta()));
  expect(first).toMatchObject({ name: "StoreUnavailable", partial: true, kill_id: KILL, commit_unknown: true });
  await expect(store.requestKill(GOAL, ACTOR, KILL, meta())).resolves.toEqual({ goal_ids: [GOAL] });
  await expect(store.requestKill(GOAL, ACTOR, KILL, meta())).resolves.toEqual({ goal_ids: [GOAL] });
  expect(session.durableCompletes).toBe(1);
});
