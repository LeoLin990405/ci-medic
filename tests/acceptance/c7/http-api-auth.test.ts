// C7-API-01..03, 10, 13 (specs/http-api.md): request ids, bearer authentication and the Host
// check, the role matrix, health and readiness, and contract conformance of every emitted
// response. The system is reached through the real HTTP control plane of the test assembly.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  HOOK,
  REQUEST_ID_RE,
  RECORDED,
  STORE_LIFECYCLE,
  aSubmitBody,
  containsFragment,
  declaredCodes,
  errorOf,
  flagsSnapshot,
  http,
  idemKey,
  operationRoles,
  scenarioTitle,
  submit,
  synth,
  throws,
  unknownGoalId,
  useTmpDirs,
  c7Tokens,
  startControlPlane,
  type ControlPlaneOptions,
  type HttpInit,
  type HttpResult,
} from "../../helpers/c7/index.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const tmp = useTmpDirs();
const t = c7Tokens();
const ROLE_ORDER = ["none", "viewer", "operator", "admin"] as const;
type Role = (typeof ROLE_ORDER)[number];
const TOKEN_OF: Record<Role, string | null> = { none: null, viewer: t.viewer, operator: t.operator, admin: t.admin };

/** A control plane over a counting store (the specs' 「计数存储」). */
async function plane(home: string, opts: Partial<ControlPlaneOptions> = {}) {
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const cp = await startControlPlane({ dataDir, tokens: t, ...opts });
  return { cp, db: cp.db, store: cp.counter };
}

const createGoal = async (cp: { baseUrl: string }, key = idemKey(Math.floor(Math.random() * 1e8))): Promise<string> => {
  const res = await submit(cp, t, aSubmitBody(), key);
  if (res.status !== 201) throw new Error(`goal creation answered ${res.status}: ${res.raw.slice(0, 200)}`);
  return String(res.body.id);
};

// ---------- C7-API-01a ----------
interface Snapshot {
  logs: number;
  spans: number;
}
const snapshot = async (cp: { logs(): Promise<Any[]>; spans(): Any[] }): Promise<Snapshot> => ({ logs: (await cp.logs()).length, spans: cp.spans().length });
const requestIdOf = (record: Any): unknown => record?.request_id ?? record?.attrs?.request_id ?? record?.attributes?.request_id ?? record?.fields?.request_id ?? null;

/** Every log line and span produced since `before` that carries a request id carries `requestId`, and at least one does. */
async function expectAttached(cp: { logs(): Promise<Any[]>; spans(): Any[] }, before: Snapshot, requestId: string): Promise<void> {
  const records = [...(await cp.logs()).slice(before.logs), ...cp.spans().slice(before.spans)];
  const withId = records.map(requestIdOf).filter((id) => id !== null && id !== undefined);
  for (const id of withId) expect(id, "log lines and spans of the request carry its request_id").toBe(requestId);
  expect(withId.length, "the request produced at least one log line or span").toBeGreaterThan(0);
}

it(scenarioTitle("C7-API-01a request id returned, logged and traced"), async () => {
  const home = tmp("api-01a");
  const { cp, store } = await plane(home);
  const results: HttpResult[] = [];
  for (const path of [`/v1/goals/${await createGoal(cp)}`, `/v1/goals/${unknownGoalId()}`]) {
    const before = await snapshot(cp);
    const res = await http(cp.baseUrl, { path, token: t.viewer, headers: { "x-request-id": "evil" } });
    results.push(res);
    await expectAttached(cp, before, res.headers["x-request-id"] as string);
  }
  store.setFault("*", throws("StoreUnavailable"));
  const before = await snapshot(cp);
  const ready = await http(cp.baseUrl, { path: "/readyz", headers: { "x-request-id": "evil" } });
  results.push(ready);
  await expectAttached(cp, before, ready.headers["x-request-id"] as string);

  const ids = results.map((r) => r.headers["x-request-id"]);
  for (const id of ids) expect(id).toMatch(REQUEST_ID_RE);
  expect(new Set(ids).size, "the three request ids are pairwise different").toBe(3);
  for (const id of ids) expect(id).not.toBe("evil");
  const notFound = results[1] as HttpResult;
  expect(notFound.status).toBe(404);
  expect(errorOf(notFound).request_id).toBe(notFound.headers["x-request-id"]);
  // The /readyz 503 body has its own schema (validated by the contract check in http()) and carries no request_id.
  expect(ready.status).toBe(503);
  expect(ready.body.ready).toBe(false);
  expect(Array.isArray(ready.body.failing)).toBe(true);
  expect(ready.body.error).toBeUndefined();
  expect(JSON.stringify(ready.body)).not.toContain("request_id");
}, 90_000);

// ---------- C7-API-02a ----------
const API02A = "C7-API-02a tokens map to roles with three comparisons";

for (const [row, token, role, status] of [
  ["viewer", t.viewer, "viewer", 200],
  ["operator", t.operator, "operator", 200],
  ["admin", t.admin, "admin", 200],
  ["unknown", synth.token("c7-unknown", 32), null, 401],
] as const) {
  it(scenarioTitle(API02A, row), async () => {
    const home = tmp(`api-02a-${row}`);
    let compares = 0;
    const { cp } = await plane(home, {
      compare: (a, b) => {
        compares += 1;
        return Buffer.from(a).equals(Buffer.from(b));
      },
    });
    const goalId = await createGoal(cp);
    const before = compares;
    const res = await http(cp.baseUrl, { path: `/v1/goals/${goalId}`, token });
    expect(res.status, res.raw).toBe(status);
    expect(compares - before, "exactly three comparisons for every request").toBe(3);
    if (role) {
      const line = (await cp.logs()).find((l) => l.request_id === res.headers["x-request-id"] && l.detail?.role !== undefined);
      expect(line?.detail?.role, `a log line of the request names the role ${role}`).toBe(role);
    }
  }, 90_000);
}

// ---------- C7-API-02b ----------
const API02B = "C7-API-02b bad credentials and foreign hosts rejected";
const basicCredential = `Basic ${Buffer.from(`user:${t.admin}`).toString("base64")}`;

for (const [row, requests] of [
  ["missing", (port: string) => [{ path: "/v1/goals/x", headers: {} }]],
  ["basic", (port: string) => [{ path: "/v1/goals/x", headers: { authorization: basicCredential } }]],
  ["empty", (port: string) => [{ path: "/v1/goals/x", headers: { authorization: "Bearer " } }, { path: "/v1/goals/x", headers: { authorization: "Bearer   " } }]],
  ["query", (port: string) => [{ path: `/v1/goals/x?token=${t.admin}`, headers: {} }]],
  ["cookie", (port: string) => [{ path: "/v1/goals/x", headers: { cookie: `token=${t.admin}` } }]],
  ["host", (port: string) => [{ path: "/v1/goals/x", token: t.admin, headers: { host: `evil.example:${port}` } }]],
  ["host-health", (port: string) => [{ path: "/healthz", headers: { host: `evil.example:${port}` } }, { path: "/readyz", headers: { host: `evil.example:${port}` } }]],
] as const) {
  it(scenarioTitle(API02B, row), async () => {
    const home = tmp(`api-02b-${row}`);
    const { cp, store } = await plane(home);
    const port = new URL(cp.baseUrl).port;
    const expected = row === "host" || row === "host-health" ? 403 : 401;
    for (const init of requests(port)) {
      store.resetCounts();
      const before = (await cp.logs()).length;
      const res = await http(cp.baseUrl, init);
      expect(res.status, res.raw).toBe(expected);
      // No store call at all: the counting store stayed untouched.
      const counts = store.counts();
      for (const [method, n] of Object.entries(counts)) {
        if (!STORE_LIFECYCLE.has(method)) expect(n, `store call ${method} before the request was allowed`).toBe(0);
      }
      // Neither the error body nor the logs contain the submitted credential.
      const secrets = [t.admin, t.operator, t.viewer, basicCredential].filter((s) => init.headers && Object.values(init.headers).some((v) => v.includes(s)));
      for (const secret of secrets) {
        expect(containsFragment(res.raw, secret)).toBe(false);
        for (const line of (await cp.logs()).slice(before)) expect(containsFragment(JSON.stringify(line), secret)).toBe(false);
      }
    }
  }, 90_000);
}

// ---------- C7-API-03a ----------
const API03A = "C7-API-03a role matrix matches the contract for every operation";

/** One request of `op` (a contract operation) with the goal id substituted and a fresh idempotency key. */
function requestOf(op: { method: string; path: string }, goalId: string, role: Role, key: string): HttpInit {
  const path = op.path.replace("{id}", goalId);
  const write = op.method === "POST";
  return {
    method: op.method,
    path,
    token: TOKEN_OF[role],
    idemKey: write ? key : null,
    body: op.method === "POST" && op.path === "/v1/goals" ? aSubmitBody() : undefined,
  };
}

/** Whether the contract's `x-min-role` denies `role` on `op`: `"none"`, `"401"` or `"403"`. */
function denialOf(minRole: string, role: Role): "none" | "401" | "403" {
  if (minRole === "none") return "none";
  if (role === "none") return "401";
  return ROLE_ORDER.indexOf(role) < ROLE_ORDER.indexOf(minRole as Role) ? "403" : "none";
}

it(scenarioTitle(API03A), async () => {
  const home = tmp("api-03a");
  const { cp } = await plane(home);
  const goalId = await createGoal(cp);
  const ops = await operationRoles();
  expect(ops.length).toBeGreaterThanOrEqual(9);
  let n = 0;
  for (const op of ops) {
    for (const role of ROLE_ORDER) {
      const res = await http(cp.baseUrl, requestOf(op, goalId, role, idemKey(++n)));
      const denied = res.status === 401 || res.status === 403;
      const expected = denialOf(op.role, role);
      if (expected === "none") expect(denied, `${op.method} ${op.path} as ${role}: status ${res.status}`).toBe(false);
      else expect(res.status, `${op.method} ${op.path} as ${role}`).toBe(Number(expected));
      // The specifics the scenario names.
      if (role === "viewer" && ["POST /v1/goals", "POST /v1/goals/{id}/kill", "POST /v1/kill"].includes(`${op.method} ${op.path}`)) expect(res.status).toBe(403);
      if (op.method === "POST" && op.path === "/v1/kill") {
        if (role === "operator") expect(res.status).toBe(403);
        if (role === "admin") expect(res.status).toBe(202);
      }
    }
  }
}, 120_000);

// ---------- C7-API-03b ----------
it(scenarioTitle("C7-API-03b denied requests touch no business data"), async () => {
  const home = tmp("api-03b");
  const { cp, store } = await plane(home);
  const goalId = await createGoal(cp);
  const ops = await operationRoles();
  let n = 0;
  let denied403 = 0;
  let denied401 = 0;
  for (const op of ops) {
    for (const role of ROLE_ORDER) {
      const expected = denialOf(op.role, role);
      if (expected === "none") continue;
      store.resetCounts();
      const res = await http(cp.baseUrl, requestOf(op, goalId, role, idemKey(++n)));
      expect(res.status).toBe(Number(expected));
      if (expected === "403") denied403 += 1;
      else denied401 += 1;
      const counts = store.counts();
      const business = Object.entries(counts).filter(([method]) => !STORE_LIFECYCLE.has(method) && method !== "recordOperatorAction");
      for (const [method, calls] of business) expect(calls, `${op.method} ${op.path} as ${role}: business-data call ${method}`).toBe(0);
      expect(counts.recordOperatorAction ?? 0, `${op.method} ${op.path} as ${role}: audit inserts`).toBe(expected === "403" ? 1 : 0);
    }
  }
  expect(denied403).toBeGreaterThan(0);
  expect(denied401).toBeGreaterThan(0);
}, 120_000);

// ---------- C7-API-10a ----------
const API10A = "C7-API-10a each failing check is reported alone";
const READY_CHECKS = ["db", "migrations", "events_append_only", "agent_runtime", "flags_preconditions", "sandbox", "sandbox_topology", "scheduler"];

/** A port whose every method fails with `message`. */
function failingPort(message: string): Any {
  return new Proxy(
    {},
    {
      get: (_target, prop) =>
        typeof prop === "string" && prop !== "then" && prop !== "toJSON"
          ? () => {
              throw new Error(message);
            }
          : undefined,
    },
  );
}

/** A Flags port that reports `worker.real` on while `sandbox.container` stays off. */
function realWorkerFlag(): Any {
  return {
    isEnabled: (name: string) => name === "worker.real",
    flagsSnapshot: () => flagsSnapshot({ "worker.real": true }),
  };
}

const LEAKY = /postgres|:\/\/|\/Users\/|\/private\/|\/home\/|[A-Za-z0-9_]+\.ts\b|password/i;

async function expectReadiness(cp: { baseUrl: string; db: { adminUrl: string } }, failing: string[] | null): Promise<void> {
  const health = await http(cp.baseUrl, { path: "/healthz" });
  expect(health.status, "GET /healthz is 200 whenever the process is serving").toBe(200);
  const ready = await http(cp.baseUrl, { path: "/readyz" });
  expect(ready.durationMs, "readyz answers within 5 s").toBeLessThan(5_000);
  expect(ready.raw).not.toMatch(LEAKY);
  expect(ready.raw).not.toContain(new URL(cp.db.adminUrl).password);
  if (failing === null) {
    expect(ready.status, ready.raw).toBe(200);
    expect(ready.body.ready).toBe(true);
    return;
  }
  expect(ready.status, ready.raw).toBe(503);
  expect(ready.body.ready).toBe(false);
  expect(ready.body.failing, "only check names are listed").toEqual(failing);
}

it(scenarioTitle(API10A, "all-ok"), async () => {
  const { cp } = await plane(tmp("api-10a-all-ok"), { loops: { scheduler: true } });
  await expectReadiness(cp, null);
}, 90_000);

it(scenarioTitle(API10A, "migrations"), async () => {
  const { cp } = await plane(tmp("api-10a-migrations"), { loops: { scheduler: true } });
  await expectReadiness(cp, null);
  const admin = await cp.admin();
  await admin.query("DELETE FROM schema_migrations WHERE version = (SELECT max(version) FROM schema_migrations)");
  await admin.close();
  await expectReadiness(cp, ["migrations"]);
}, 90_000);

it(scenarioTitle(API10A, "append-only"), async () => {
  // The process runs with a role that can UPDATE events (an owner role): start-up refuses this, the test assembly skips that refusal.
  const dataDir = join(tmp("api-10a-append-only"), "data");
  mkdirSync(dataDir, { recursive: true });
  const cp = await startControlPlane({ dataDir, tokens: t, runAsOwner: true, startupChecks: "skip", loops: { scheduler: true } });
  await expectReadiness(cp, ["events_append_only"]);
}, 90_000);

it(scenarioTitle(API10A, "db"), async () => {
  // The database connection hangs for 5 s: only the `db` check is wrapped, every other check still passes.
  const { cp } = await plane(tmp("api-10a-db"), {
    loops: { scheduler: true },
    hooks: {
      [HOOK.readyzCheck("db")]: (check: () => Promise<unknown>) => async () => {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        return check();
      },
    },
  });
  await expectReadiness(cp, ["db"]);
}, 90_000);

it(scenarioTitle(API10A, "agent"), async () => {
  // The provider's API key is missing at run time: the agent runtime port fails its health probe (start-up validation is bypassed by the assembly).
  const { cp } = await plane(tmp("api-10a-agent"), {
    loops: { scheduler: true },
    ports: { agentRuntime: failingPort("provider api key missing") },
  });
  await expectReadiness(cp, ["agent_runtime"]);
}, 90_000);

it(scenarioTitle(API10A, "flags"), async () => {
  // `worker.real` is on while `sandbox.container` is off: the flag's precondition does not hold.
  const { cp } = await plane(tmp("api-10a-flags"), { loops: { scheduler: true }, ports: { flags: realWorkerFlag() } });
  await expectReadiness(cp, ["flags_preconditions"]);
}, 90_000);

it(scenarioTitle(API10A, "sandbox"), async () => {
  // The worktree sandbox's isolation check fails.
  const { cp } = await plane(tmp("api-10a-sandbox"), { loops: { scheduler: true }, ports: { sandbox: failingPort("worktree isolation unavailable") } });
  await expectReadiness(cp, ["sandbox"]);
}, 90_000);

it(scenarioTitle(API10A, "topology"), async () => {
  const { cp } = await plane(tmp("api-10a-topology"), { loops: { scheduler: true } });
  await expectReadiness(cp, null);
  // Another holder held a lease within the last 60 s under the worktree sandbox.
  const goalId = await createGoal(cp);
  const lease = await cp.store.acquireLease(goalId, "another-host", 60_000);
  expect(lease, "the other holder got the lease").toBeTruthy();
  await expectReadiness(cp, ["sandbox_topology"]);
}, 90_000);

it(scenarioTitle(API10A, "scheduler"), async () => {
  // No host renewed a lease or wrote a heartbeat within 30 s: the scheduler loop is not running.
  const { cp } = await plane(tmp("api-10a-scheduler"), { loops: { scheduler: false } });
  await expectReadiness(cp, ["scheduler"]);
}, 90_000);

// ---------- C7-API-13a ----------
it(scenarioTitle("C7-API-13a every emitted response validates"), async () => {
  const home = tmp("api-13a");
  const { cp } = await plane(home, { loops: { scheduler: true } });
  const recordedBefore = RECORDED.length;
  const goalId = await createGoal(cp);
  // Every operation with every role, plus the error and special statuses the C7a scenarios emit.
  let n = 0;
  for (const op of await operationRoles()) {
    for (const role of ROLE_ORDER) await http(cp.baseUrl, requestOf(op, goalId, role, idemKey(++n)));
  }
  await http(cp.baseUrl, { path: `/v1/goals/${goalId}/events?limit=0`, token: t.viewer });
  await http(cp.baseUrl, { path: `/v1/goals/${goalId}/events?after=abc`, token: t.viewer });
  await http(cp.baseUrl, { path: "/v1/goals/g_x", token: t.viewer });
  await http(cp.baseUrl, { path: `/v1/goals/${unknownGoalId()}`, token: t.viewer });
  await http(cp.baseUrl, { method: "POST", path: "/v1/goals", token: t.operator, body: aSubmitBody() });
  await http(cp.baseUrl, { path: `/v1/goals/${goalId}/trace?expect_head=${"0".repeat(64)}`, token: t.viewer });
  await http(cp.baseUrl, { path: `/v1/goals/${goalId}/trace?expect_seq=1`, token: t.viewer });

  // Every response of this file (all scenarios above included) was validated when it was received;
  // here the recorded set is checked against the contract once more as a whole.
  const recorded = RECORDED.slice(recordedBefore);
  expect(recorded.length, "responses were recorded").toBeGreaterThan(40);
  const ops = await operationRoles();
  for (const op of ops) {
    expect(recorded.some((r) => r.method === op.method && r.template === op.path), `${op.method} ${op.path} was exercised`).toBe(true);
    const declared = await declaredCodes(op.method, op.path);
    for (const r of recorded.filter((x) => x.method === op.method && x.template === op.path)) {
      expect(declared, `${op.method} ${op.path} emitted ${r.status}`).toContain(String(r.status));
    }
  }
}, 180_000);
