// R12-05: outbox.last_params_sha256 must never be an unkeyed SHA-256 of raw
// unredacted secrets (offline brute-force oracle). Default: digest over C1
// redacted params plus redaction metadata, so a real secret never collides
// with a literal "[REDACTED]". Optional replayHmacKey (>= 32 bytes): keyed
// HMAC-SHA256 over the canonical raw params, identical across hosts; an
// invalid short key fails closed at startup.
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { exitedDraft } from "../../helpers/c2/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { jcs, sha256hex } from "../../helpers/jcs.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const SECRET = "s3cret-r12-params";
const OTHER_SECRET = "another-s3cret-r12";
const REDACTED = "[REDACTED:known_secret]";
const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const CAUSE = "e_01JD00000000000000000000E1";
const TOKEN = "tok";
const NOW = "2026-11-28T00:00:00.000Z";
const HASH = "ab".repeat(32);
const KEY = "r12-replay-hmac-key-0123456789abcdef";

type Rows = Record<string, unknown>[];
type Failure = { retry_in_ms: number; error: string } | { dead: { error_code: string; error: string } };

interface Result {
  ok: boolean;
  state?: string;
  replayed?: boolean;
  reason?: string;
}

interface Store {
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<Result>;
  failCommand(outboxId: string, token: string, failure: Failure): Promise<Result>;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

const sha = (value: string): string => createHash("sha256").update(value).digest("hex");

class CommandDb {
  readonly calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  state: "running" | "pending" | "done" = "running";
  last_outcome: string | null = null;
  last_params_sha256: string | null = null;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql.includes("SELECT goal_id FROM outbox")) return { rows: [{ goal_id: GOAL }] };
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) return { rows: [goalRow()] };
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) return { rows: [this.commandRow()] };
    if (sql.includes("last_outcome = 'fail'") && sql.includes("claim_token = NULL")) {
      this.state = "pending";
      this.last_outcome = "fail";
      this.last_params_sha256 = text(params[3]);
      return { rows: [{ id: OUTBOX }] };
    }
    if (sql.includes("SET state = 'done'")) {
      this.state = "done";
      this.last_outcome = "complete";
      this.last_params_sha256 = text(params[1]);
      return { rows: [{ id: OUTBOX }] };
    }
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: NOW }] };
    if (sql.includes("RETURNING")) return { rows: [{ id: OUTBOX }] };
    return { rows: [] };
  }

  private commandRow(): Record<string, unknown> {
    const running = this.state === "running";
    return {
      id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: this.state,
      claim_token: this.state === "pending" ? null : TOKEN, attempts: 1, slot_held: true,
      spawn_intent_at: null, spawn_host: null, last_error: null, error_code: null,
      last_outcome: this.last_outcome, last_params_sha256: this.last_params_sha256,
      last_claim_token: this.state === "pending" ? TOKEN : null,
      idem_key: `start_worker:${TASK}`, payload: { task_id: TASK }, fingerprint: "fp", rearm_count: 0, fresh: running,
    };
  }
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: HASH, kill_requested: false,
    needs_turn: false, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
  };
}

function exitDraft(detail: string): Record<string, unknown> {
  return exitedDraft({ task: TASK, outbox: OUTBOX, cause: CAUSE }, "exited", { detail });
}

async function openPg(db: CommandDb, extra?: Record<string, unknown>): Promise<Store> {
  const bindPostgres = await importOrFail<(store: Store, client: CommandDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts", "bindPostgres",
  );
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r12-05"), host_id: "host-a", known_secrets: [SECRET, OTHER_SECRET], ...extra });
  return store;
}

it("R12-05 postgres default: the persisted digest is redacted-metadata, never an unkeyed raw-secret hash", async () => {
  const db = new CommandDb();
  const store = await openPg(db);
  const failure: Failure = { retry_in_ms: 5000, error: `retry with ${SECRET}` };
  expect(await store.failCommand(OUTBOX, TOKEN, failure)).toEqual({ ok: true, state: "pending" });
  const digest = db.last_params_sha256 ?? "";
  // No unkeyed oracle: neither the old raw domain digest nor a bare hash of
  // the secret (or of the whole raw failure) may appear.
  expect(digest).not.toBe(sha256hex(jcs({ domain: "c2:last_params_sha256:v2", params: failure })));
  expect(digest).not.toBe(sha(SECRET));
  expect(digest).not.toBe(sha(failure.error));
  expect(digest).not.toBe(sha(JSON.stringify(failure)));
  // It is the v3 redacted-metadata digest, tagged so it cannot be replayed (R13-06).
  expect(digest).toBe(`unkeyed-redacted-unverifiable:${sha256hex(jcs({
    domain: "c2:last_params_sha256:redacted:v3",
    params: { retry_in_ms: 5000, error: `retry with ${REDACTED}` },
    was_redacted: true,
    redaction_count: 1,
  }))}`);
  expect(JSON.stringify(db.calls)).not.toContain(SECRET);
  // A real secret never collides with the literal placeholder input.
  expect(await store.failCommand(OUTBOX, TOKEN, { retry_in_ms: 5000, error: `retry with ${REDACTED}` }))
    .toEqual({ ok: false, reason: "stale_claim" });
});

it("R12-05 postgres default: completeCommand persists the redacted-metadata digest", async () => {
  const db = new CommandDb();
  const store = await openPg(db);
  const draft = exitDraft(`failed with ${SECRET}`);
  expect(await store.completeCommand(OUTBOX, TOKEN, [draft])).toEqual({ ok: true });
  const redactedPayload = { ...(draft["payload"] as Record<string, unknown>), detail: `failed with ${REDACTED}` };
  const canonical = [{
    type: draft["type"], v: draft["v"], actor: draft["actor"], task_id: draft["task_id"],
    causation_id: draft["causation_id"], idem_key: draft["idem_key"], payload: redactedPayload,
  }];
  expect(db.last_params_sha256).toBe(`unkeyed-redacted-unverifiable:${sha256hex(jcs({
    domain: "c2:last_params_sha256:redacted:v3", params: canonical, was_redacted: true, redaction_count: 1,
  }))}`);
  expect(db.last_params_sha256).not.toBe(sha256hex(jcs({ domain: "c2:last_params_sha256:v2", params: canonical })));
  expect(JSON.stringify(db.calls)).not.toContain(SECRET);
});

it("R12-05 replayHmacKey: identical raw params match across hosts, distinct secrets never collide", async () => {
  const dbA = new CommandDb();
  const dbB = new CommandDb();
  const storeA = await openPg(dbA, { replayHmacKey: KEY, host_id: "host-a" });
  const storeB = await openPg(dbB, { replayHmacKey: KEY, host_id: "host-b" });
  const failure: Failure = { retry_in_ms: 5000, error: `retry with ${SECRET}` };
  expect(await storeA.failCommand(OUTBOX, TOKEN, failure)).toEqual({ ok: true, state: "pending" });
  expect(await storeB.failCommand(OUTBOX, TOKEN, failure)).toEqual({ ok: true, state: "pending" });
  expect(dbA.last_params_sha256).toBe(dbB.last_params_sha256);
  expect(dbA.last_params_sha256).not.toBe(sha(SECRET));
  // The key must actually be used: not the unkeyed raw domain digest.
  expect(dbA.last_params_sha256).not.toBe(sha256hex(jcs({ domain: "c2:last_params_sha256:v2", params: failure })));

  const dbC = new CommandDb();
  const storeC = await openPg(dbC, { replayHmacKey: KEY, host_id: "host-c" });
  expect(await storeC.failCommand(OUTBOX, TOKEN, { retry_in_ms: 5000, error: `retry with ${OTHER_SECRET}` }))
    .toEqual({ ok: true, state: "pending" });
  expect(dbC.last_params_sha256).not.toBe(dbA.last_params_sha256);

  const dbD = new CommandDb();
  const dbE = new CommandDb();
  const storeD = await openPg(dbD, { replayHmacKey: KEY, host_id: "host-d" });
  const storeE = await openPg(dbE, { replayHmacKey: KEY, host_id: "host-e" });
  const draft = exitDraft(`failed with ${SECRET}`);
  expect(await storeD.completeCommand(OUTBOX, TOKEN, [draft])).toEqual({ ok: true });
  expect(await storeE.completeCommand(OUTBOX, TOKEN, [draft])).toEqual({ ok: true });
  expect(dbD.last_params_sha256).toBe(dbE.last_params_sha256);
});

it("R12-05 an invalid short replayHmacKey fails closed at startup on both engines", async () => {
  const bindPostgres = await importOrFail<(store: Store, client: CommandDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts", "bindPostgres",
  );
  expect(() => bindPostgres({} as Store, new CommandDb(), {
    tenant_id: "default", data_dir: tmp("r12-05-short"), host_id: "host-a", replayHmacKey: "too-short",
  })).toThrow(expect.objectContaining({ name: "InvalidEvent" }));
  expect(() => bindPostgres({} as Store, new CommandDb(), {
    tenant_id: "default", data_dir: tmp("r12-05-short"), host_id: "host-a", replayHmacKey: new Uint8Array(31),
  })).toThrow(expect.objectContaining({ name: "InvalidEvent" }));

  const factory = await importOrFail<{ create(kind: string, config: unknown): { start(): Promise<void> } }>(
    "src/infra/store/index.ts", "EventStoreFactory",
  );
  const fake = factory.create("fake", { clock: { now: () => Date.parse(NOW) }, replayHmacKey: "too-short" });
  await expect(fake.start()).rejects.toMatchObject({ name: "InvalidEvent" });
  const ok = factory.create("fake", { clock: { now: () => Date.parse(NOW) }, replayHmacKey: new Uint8Array(32) });
  await expect(ok.start()).resolves.toBeUndefined();
});
