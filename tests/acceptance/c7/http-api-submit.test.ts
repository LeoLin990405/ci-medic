// C7-API-04..07, 12 (specs/http-api.md): goal submission, idempotent replay, backpressure,
// evidence visibility across hosts, and the sandbox decision at submission.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  COMMIT_A,
  FLAGS,
  HOOK,
  PAUSE,
  aSubmitBody,
  artifactCount,
  c7HostEnv,
  c7Tokens,
  createTestDatabase,
  descendantsOf,
  editManifest,
  errorOf,
  eventsOf,
  expectedTrusted,
  goalCount,
  http,
  idemKey,
  padLog,
  referencedBlobShas,
  requireAssembly,
  scratchRepo,
  scenarioTitle,
  sleep,
  startControlPlane,
  startHostProcess,
  synth,
  unreferencedBlobBytes,
  useTmpDirs,
  validateEvent,
  type ControlPlane,
  type ControlPlaneOptions,
  type HttpResult,
} from "../../helpers/c7/index.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const tmp = useTmpDirs();
const t = c7Tokens();
const MIB = 1024 * 1024;

async function plane(home: string, opts: Partial<ControlPlaneOptions> = {}): Promise<ControlPlane> {
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  return startControlPlane({ dataDir, tokens: t, ...opts });
}

/** Goal count, `artifacts` rows and unreferenced blob bytes: the three counters of C7-API-04b. */
async function residue(cp: ControlPlane): Promise<{ goals: number; artifacts: number; unreferenced: number }> {
  const admin = await cp.admin();
  try {
    return {
      goals: await goalCount(admin),
      artifacts: await artifactCount(admin),
      unreferenced: unreferencedBlobBytes(cp.dataDir, await referencedBlobShas(admin)).total,
    };
  } finally {
    await admin.close();
  }
}

async function unreferencedShas(cp: ControlPlane): Promise<string[]> {
  const admin = await cp.admin();
  try {
    return unreferencedBlobBytes(cp.dataDir, await referencedBlobShas(admin)).shas;
  } finally {
    await admin.close();
  }
}

const post = (cp: { baseUrl: string }, body: unknown, key: string | null, rawBody?: string): Promise<HttpResult> =>
  http(cp.baseUrl, { method: "POST", path: "/v1/goals", token: t.operator, idemKey: key, body, rawBody });

// ---------- C7-API-04a ----------
it(scenarioTitle("C7-API-04a trusted fixture goal created with redacted evidence"), async () => {
  const cp = await plane(tmp("api-04a"));
  const key = synth.anthropicKey("c7-04a");
  const body = aSubmitBody("shop", "off-by-one", {
    objective: `Fix the cart total for ${t.admin}`,
    evidence_inline: [{ kind: "ci_log", content: `TAP version 13\nnot ok 1 cart total is off by one\n# fail 1\nbuild token ${key}\n` }],
  });
  const res = await post(cp, body, "k-00000001");
  expect(res.status, res.raw).toBe(201);
  const id = String(res.body.id);
  expect(res.body.state).toBe("classify");

  const events = await eventsOf(cp, id);
  const received = events[0];
  expect(received?.type).toBe("goal.received");
  const p = received.payload;
  expect(p.source).toBe("api");
  expect(p.external_ref).toBe("k-00000001");
  expect(p.target.origin).toBe("fixture");
  const expected = await expectedTrusted("shop", "off-by-one");
  expect(p.target.manifest_sha256, "manifest_sha256 as computed from the manifest").toBe(expected.manifest_sha256);
  expect([].concat(expected.argv_sha256), "argv_sha256 as computed from the manifest").toContain(p.acceptance.argv_sha256);
  expect(p.sandbox_kind).toBe("worktree");
  expect(Object.keys(p.flags_snapshot).sort()).toEqual([...FLAGS].sort());
  for (const value of Object.values(p.flags_snapshot)) expect(value).toBe(false);
  expect(p.evidence).toHaveLength(1);
  expect(p.evidence[0]).toMatch(/^artifact:[0-9a-f]{64}$/);
  expect(p.objective).toContain("[REDACTED:known_secret]");
  expect(p.objective).not.toContain(t.admin);

  const sha = String(p.evidence[0]).slice("artifact:".length);
  const artifact = await cp.store.getArtifact(id, sha);
  const text = typeof artifact === "string" ? artifact : Buffer.from(artifact ?? []).toString("utf8");
  expect(text).toContain("[REDACTED:anthropic_key]");
  expect(text).not.toContain(key);
}, 90_000);

// ---------- C7-API-04b ----------
const API04B = "C7-API-04b invalid submissions rejected without residue";

interface Attempt {
  key: string | null;
  body?: unknown;
  rawBody?: string;
  legal?: boolean;
}

const legal = (marker: string): Record<string, unknown> => aSubmitBody("shop", "off-by-one", { objective: `Fix the cart total ${marker}` });

const ATTEMPTS: Record<string, (marker: string) => Attempt[]> = {
  "no-key": (m) => [{ key: null, body: legal(m) }],
  "short-key": (m) => [{ key: "abcdefg", body: legal(m) }, { key: "abcd efg", body: legal(m) }],
  "min-key": (m) => [{ key: "abcdefgh", body: legal(m), legal: true }],
  scope: (m) => [{ key: idemKey(41), body: { ...legal(m), target: { ...legal(m).target, allowed_scope: [] } } }],
  budget: (m) => [{ key: idemKey(42), body: { ...legal(m), budget: { max_worker_runs: 100 } } }],
  commit: (m) => [{ key: idemKey(43), body: { ...legal(m), target: { ...legal(m).target, base_commit: "a".repeat(39) } } }],
  oversize: (m) => [{ key: idemKey(44), body: legal(m), rawBody: JSON.stringify({ ...legal(m), padding: "x".repeat(6 * MIB + 512 * 1024) }) }],
  "client-origin": (m) => [{ key: idemKey(45), body: { ...legal(m), target: { ...legal(m).target, origin: "fixture" } } }],
  limits: (m) => [{ key: idemKey(46), body: { ...legal(m), limits_override: { guard_silent_s: 60 } } }],
  "worker-output": (m) => [
    {
      key: idemKey(47),
      body: { ...legal(m), evidence_inline: [{ kind: "ci_log", content: "TAP version 13\n# fail 1\n" }, { kind: "worker_output", content: "worker said hello\n" }] },
    },
  ],
};

for (const row of Object.keys(ATTEMPTS)) {
  it(scenarioTitle(API04B, row), async () => {
    const flagged = row === "worker-output" ? { env: { CIMEDIC_FLAG_WORKER_REAL: "true", CIMEDIC_FLAG_SANDBOX_CONTAINER: "true" }, startupChecks: "skip" as const } : {};
    const cp = await plane(tmp(`api-04b-${row}`), flagged);
    const before = await residue(cp);
    const marker = `c7-4b ${row} ${Date.now().toString(36)}`;
    for (const attempt of ATTEMPTS[row]?.(marker) ?? []) {
      const res = await post(cp, attempt.body, attempt.key, attempt.rawBody);
      const after = await residue(cp);
      if (attempt.legal) {
        expect(res.status, res.raw).toBe(201);
        expect(after.goals, "control row: one more goal").toBe(before.goals + 1);
        expect(after.artifacts, "control row: one more artifact row").toBe(before.artifacts + 1);
        continue;
      }
      expect(res.status, res.raw).toBe(400);
      expect(errorOf(res).code).toBe("bad_input");
      expect(res.raw, "the message echoes no submitted value").not.toContain(marker);
      expect(after, "rejected rows leave no residue").toEqual(before);
    }
  }, 120_000);
}

// ---------- C7-API-05a ----------
const API05A = "C7-API-05a replay, conflict and concurrency";
const bodyB = (): Record<string, unknown> => aSubmitBody("shop", "off-by-one", { objective: "Fix B: the cart total" });
const bodyC = (): Record<string, unknown> => aSubmitBody("shop", "off-by-one", { objective: "Fix C: something else" });

it(scenarioTitle(API05A, "replay"), async () => {
  const cp = await plane(tmp("api-05a-replay"));
  const created = await post(cp, bodyB(), "k-00000002");
  expect(created.status).toBe(201);
  const before = await residue(cp);
  const replay = await post(cp, bodyB(), "k-00000002");
  expect(replay.status, replay.raw).toBe(200);
  expect(replay.body.id).toBe(created.body.id);
  expect(await residue(cp)).toEqual(before);
}, 90_000);

it(scenarioTitle(API05A, "conflict"), async () => {
  const cp = await plane(tmp("api-05a-conflict"));
  expect((await post(cp, bodyB(), "k-00000002")).status).toBe(201);
  const conflict = await post(cp, aSubmitBody("shop", "off-by-one", { objective: "Fix B: a different objective" }), "k-00000002");
  expect(conflict.status, conflict.raw).toBe(409);
  expect(errorOf(conflict).code).toBe("idempotency_conflict");
}, 90_000);

it(scenarioTitle(API05A, "at-capacity"), async () => {
  const cp = await plane(tmp("api-05a-at-capacity"), { env: { CIMEDIC_MAX_ACTIVE_GOALS: "1" } });
  const created = await post(cp, bodyB(), "k-00000002");
  expect(created.status).toBe(201);
  const other = await post(cp, bodyC(), idemKey(52));
  expect(other.status, "capacity is full for a new key").toBe(429);
  const replay = await post(cp, bodyB(), "k-00000002");
  expect(replay.status, "a replay is answered before the capacity check").toBe(200);
  expect(replay.body.id).toBe(created.body.id);
}, 90_000);

it(scenarioTitle(API05A, "concurrent"), async () => {
  const cp = await plane(tmp("api-05a-concurrent"), { blob: { leaseMs: 2_000, unreferencedMaxBytes: 64 * MIB } });
  const big = (): Record<string, unknown> => aSubmitBody("shop", "off-by-one", {
    objective: "Fix B: the cart total",
    evidence_inline: [{ kind: "ci_log", content: padLog("TAP version 13\nnot ok 1 cart total is off by one\n# fail 1\n", MIB) }],
  });
  const results = await Promise.all([
    ...Array.from({ length: 10 }, () => post(cp, big(), "k-00000003")),
    post(cp, bodyC(), "k-00000003"),
  ]);
  const statuses = results.map((r) => r.status).sort();
  const sorted = (list: number[]) => [...list].sort((a, b) => a - b);
  const bFirst = [201, ...Array<number>(9).fill(200), 409];
  const cFirst = [201, ...Array<number>(10).fill(409)];
  expect([sorted(bFirst), sorted(cFirst)], `statuses ${statuses.join(",")}`).toContainEqual(sorted(statuses));
  const admin = await cp.admin();
  expect(await goalCount(admin), "exactly one goal").toBe(1);
  expect(await artifactCount(admin), "exactly one artifact row").toBe(1);
  await admin.close();
  const loose = await residue(cp);
  expect(loose.unreferenced).toBeLessThanOrEqual(MIB);
  await sleep(3_000);
  await cp.reclaim();
  expect((await residue(cp)).unreferenced, "reclaimed after the lease expired").toBe(0);
}, 120_000);

// ---------- C7-API-06a ----------
const API06A = "C7-API-06a repeated rejected submissions do not grow storage";
const CAP = 8_000_000;

for (const row of ["fast-path", "race"] as const) {
  it(scenarioTitle(API06A, row), async () => {
    const hooks: Record<string, Any> = {};
    let fastCapacityBypasses = 0;
    if (row === "race") hooks[HOOK.submitFastCapacity] = () => { fastCapacityBypasses += 1; return "pass"; };
    const cp = await plane(tmp(`api-06a-${row}`), {
      env: { CIMEDIC_MAX_ACTIVE_GOALS: "1" },
      blob: { leaseMs: 2_000, unreferencedMaxBytes: CAP },
      hooks,
    });
    expect((await post(cp, bodyB(), idemKey(61))).status, "one in-progress goal").toBe(201);
    const before = await residue(cp);
    const admin = await cp.admin();
    const referencedBefore = await referencedBlobShas(admin).finally(() => admin.close());
    const requests = Array.from({ length: 20 }, (_, i) => {
      const header = `TAP version 13\n# log ${i}\n# fail 1\n# `;
      const log = `${header.padEnd(999_999, ".")}\n`;
      return { body: aSubmitBody("shop", "off-by-one", { evidence_inline: [{ kind: "ci_log", content: log }] }), key: idemKey(100 + i) };
    });
    const results = await Promise.all(requests.map(async ({ body, key }) => {
      const res = await post(cp, body, key);
      if (res.status === 429) expect(res.headers["retry-after"]).toBe("10");
      // Rejected submissions cannot add references; compare files against the stable baseline.
      const unreferenced = unreferencedBlobBytes(cp.dataDir, referencedBefore).total;
      expect(unreferenced, "unreferenced bytes stay within the cap").toBeLessThanOrEqual(row === "fast-path" ? 0 : CAP);
      return { status: res.status, unreferenced };
    }));
    const statuses = results.map((result) => result.status);
    const unreferencedBytes = results.map((result) => result.unreferenced);
    expect(fastCapacityBypasses, `fast capacity hook calls for ${row}`).toBe(row === "race" ? 21 : 0);
    if (row === "fast-path") {
      expect(statuses).toEqual(Array<number>(20).fill(429));
    } else {
      expect(statuses, `status sequence ${statuses.join(",")}; unreferenced bytes ${unreferencedBytes.join(",")}`).toEqual([...Array<number>(8).fill(429), ...Array<number>(12).fill(503)]);
    }
    const after = await residue(cp);
    expect(after.artifacts, "no artifact row is left").toBe(before.artifacts);
    await sleep(3_000);
    await cp.reclaim();
    expect((await residue(cp)).unreferenced, "reclaimed after the lease expired").toBe(0);
  }, 180_000);
}

// ---------- C7-API-07a ----------
const API07A = "C7-API-07a second host reads the evidence immediately, even when reclamation races";
const LEASE = { leaseMs: 2_000, unreferencedMaxBytes: 64 * MIB };

interface HostOptions {
  blob: { leaseMs: number; unreferencedMaxBytes: number };
  hooks?: Record<string, Any>;
}

/** Two control planes (hosts A and B) on one database and one data directory. */
async function twoHosts(home: string, opts: HostOptions) {
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const a = await startControlPlane({ dataDir, tokens: t, blob: opts.blob, hooks: opts.hooks });
  const b = await startControlPlane({ dataDir, tokens: t, db: a.db, blob: opts.blob });
  return { a, b, dataDir };
}

/** Resolves with the goal id once host B hears the `goal_events` doorbell. */
function doorbell(b: ControlPlane): Promise<string> {
  return new Promise((resolve) => {
    b.store.subscribe("goal_events", (signal: unknown) => {
      const id = typeof signal === "string" ? signal : (signal as { goal_id?: string })?.goal_id;
      resolve(String(id));
    });
  });
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}
const deferred = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const evidenceOf = async (cp: ControlPlane, id: string): Promise<{ sha: string; text: string }> => {
  const received = (await eventsOf(cp, id))[0];
  const pointer = String(received.payload.evidence[0]);
  const sha = pointer.slice("artifact:".length);
  const bytes = await cp.store.getArtifact(id, sha);
  return { sha, text: typeof bytes === "string" ? bytes : Buffer.from(bytes ?? []).toString("utf8") };
};

it(scenarioTitle(API07A, "normal"), async () => {
  const key = synth.anthropicKey("c7-07a-normal");
  const { a, b } = await twoHosts(tmp("api-07a-normal"), { blob: LEASE });
  const heard = doorbell(b);
  const content = `TAP version 13\nnot ok 1 cart total is off by one\n# fail 1\ntoken ${key}\n`;
  const res = await post(a, aSubmitBody("shop", "off-by-one", { evidence_inline: [{ kind: "ci_log", content }] }), idemKey(71));
  expect(res.status, res.raw).toBe(201);
  const id = String(res.body.id);
  expect(await heard, "host B heard the doorbell").toBe(id);
  const evidence = await evidenceOf(b, id);
  expect(evidence.text, "the submitted, redacted log").toBe(content.replace(key, "[REDACTED:anthropic_key]"));
  const admin = await b.admin();
  expect(await goalCount(admin), "only one goal").toBe(1);
  await admin.close();
}, 120_000);

it(scenarioTitle(API07A, "crash-before-commit"), async () => {
  const home = tmp("api-07a-crash");
  const b = await plane(home, { blob: LEASE });
  const dataDir = b.dataDir;
  // Host A is a real process: the fault point SIGKILLs it after `put`, before the goal commits.
  const npmHome = join(home, "npm-home");
  mkdirSync(npmHome, { recursive: true });
  const a = await startHostProcess({ ...c7HostEnv(t, b.db.appUrl, { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TEST_FAULT: PAUSE.submitAfterPut, HOME: npmHome }) });
  const content = `TAP version 13\nnot ok 1 cart total is off by one\n# fail 1\ncrash ${Date.now().toString(36)}\n`;
  const body = aSubmitBody("shop", "off-by-one", { evidence_inline: [{ kind: "ci_log", content }] });
  await expect(http(a.baseUrl, { method: "POST", path: "/v1/goals", token: t.operator, idemKey: "k-00000004", body, noContractCheck: true })).rejects.toThrow();
  const exit = await a.exited;
  expect(exit.signal, "host A was SIGKILLed at the fault point").toBe("SIGKILL");
  const admin = await b.admin();
  expect(await goalCount(admin), "no goal before the replay").toBe(0);
  await admin.close();
  const replay = await post(b, body, "k-00000004");
  expect(replay.status, replay.raw).toBe(201);
  expect((await evidenceOf(b, String(replay.body.id))).text).toBe(content);
  const adminAfter = await b.admin();
  expect(await goalCount(adminAfter), "one goal after the replay").toBe(1);
  await adminAfter.close();
}, 180_000);

it(scenarioTitle(API07A, "reuse-orphan"), async () => {
  const key = synth.anthropicKey("c7-07a-reuse");
  const redacted = "TAP version 13\nnot ok 1 cart total is off by one\n# fail 1\ntoken [REDACTED:anthropic_key]\nreuse-orphan\n";
  // The hook pauses host A after its (reusing) put, before the goal commits.
  const entered = deferred();
  const gate = deferred();
  const { a, b } = await twoHosts(tmp("api-07a-reuse"), { blob: LEASE, hooks: { [HOOK.submitAfterPut]: async () => { entered.resolve(); await gate.promise; } } });
  // A same-content orphan blob whose lease has expired.
  const orphan = await b.store.putBlob(Buffer.from(redacted, "utf8"));
  const sha = String(orphan?.sha256 ?? "");
  expect(sha).toMatch(/^[0-9a-f]{64}$/);
  await sleep(2_500);
  const content = redacted.replace("[REDACTED:anthropic_key]", key);
  const pending = post(a, aSubmitBody("shop", "off-by-one", { evidence_inline: [{ kind: "ci_log", content }] }), idemKey(72));
  await entered.promise;
  await b.reclaim();
  expect(await unreferencedShas(b), "reclamation did not delete the blob host A just leased").toContain(sha);
  gate.resolve();
  const res = await pending;
  expect(res.status, res.raw).toBe(201);
  const id = String(res.body.id);
  expect((await evidenceOf(b, id)).sha).toBe(sha);
  const admin = await b.admin();
  expect(await goalCount(admin)).toBe(1);
  await admin.close();
}, 120_000);

for (const row of ["lease-expiry", "lease-expiry-twice"] as const) {
  it(scenarioTitle(API07A, row), async () => {
    const key = synth.anthropicKey(`c7-07a-${row}`);
    const content = `TAP version 13\nnot ok 1 cart total is off by one\n# fail 1\ntoken ${key}\n${row}\n`;
    const first = deferred();
    const retry = deferred();
    // Host A pauses for 3 s after its put (across the 1 s lease); in the "twice" row also after the retry's put.
    const hooks: Record<string, Any> = {
      [HOOK.submitAfterPut]: async () => {
        first.resolve();
        await sleep(3_000);
      },
    };
    if (row === "lease-expiry-twice") {
      hooks[HOOK.submitAfterRetryPut] = async () => {
        retry.resolve();
        await sleep(3_000);
      };
    }
    const { a, b } = await twoHosts(tmp(`api-07a-${row}`), { blob: { leaseMs: 1_000, unreferencedMaxBytes: 64 * MIB }, hooks });
    const before = await residue(b);
    const pending = post(a, aSubmitBody("shop", "off-by-one", { evidence_inline: [{ kind: "ci_log", content }] }), idemKey(73));
    await first.promise;
    await sleep(1_500);
    await b.reclaim();
    expect(await unreferencedShas(b), "host B's reclamation deleted the blob whose lease expired").toEqual([]);
    const res = await pending;
    const admin = await b.admin();
    const goals = await goalCount(admin);
    const artifacts = await artifactCount(admin);
    await admin.close();
    expect(goals, "only one goal").toBeLessThanOrEqual(1);
    if (row === "lease-expiry") {
      expect(res.status, res.raw).toBe(201);
      expect(goals).toBe(1);
      const puts = Object.entries(a.counter.counts()).filter(([method]) => /^put(Blob)?$/.test(method)).reduce((sum, [, n]) => sum + n, 0);
      expect(puts, "the blob was put again once").toBe(2);
      expect((await evidenceOf(b, String(res.body.id))).text).toBe(content.replace(key, "[REDACTED:anthropic_key]"));
      return;
    }
    expect(res.status, res.raw).toBe(503);
    expect(errorOf(res).code).toBe("not_ready");
    expect(goals).toBe(0);
    expect(artifacts).toBe(before.artifacts);
  }, 180_000);
}

// ---------- C7-API-12a ----------
const API12A = "C7-API-12a PRD-S13 external target is stopped when no container sandbox is available";

/** Checks the two-event stream of a goal stopped for a missing container sandbox, then replays. */
async function expectStoppedForSandbox(
  postOnce: (body: Record<string, unknown>, key: string) => Promise<HttpResult>,
  events: (id: string) => Promise<Any[]>,
  body: Record<string, unknown>,
  key: string,
): Promise<void> {
  const res = await postOnce(body, key);
  expect(res.status, res.raw).toBe(201);
  const id = String(res.body.id);
  expect(res.body.state).toBe("stopped");
  expect(res.body.stop_reason).toBe("sandbox_unavailable");
  const stream = await events(id);
  expect(stream.map((e) => e.type)).toEqual(["goal.received", "goal.stopped"]);
  const [received, stopped] = stream as [Any, Any];
  for (const envelope of stream) {
    const verdict = await validateEvent(envelope);
    expect(verdict.ok, JSON.stringify(verdict.errors)).toBe(true);
  }
  expect(received.payload.target.origin).toBe("external");
  expect(received.payload.acceptance.argv_sha256).toBeNull();
  expect(stopped.payload.reason).toBe("sandbox_unavailable");
  expect(stopped.actor).toBe("host");
  expect(stopped.causation_id).toBe(received.id);
  expect(stopped.payload.side_effects).toEqual([]);
  const replay = await postOnce(body, key);
  expect(replay.status, replay.raw).toBe(200);
  expect(replay.body.id).toBe(id);
  expect((await events(id)).length, "the replay appended nothing").toBe(2);
}

/** The subtree of this test process, for 「没有任何子进程被启动（测试进程采样）」. */
const subtree = (): number[] => descendantsOf(process.pid).sort((x, y) => x - y);

it(scenarioTitle(API12A, "external"), async () => {
  const cp = await plane(tmp("api-12a-external"));
  const baseline = subtree();
  const body = aSubmitBody("shop", "off-by-one", {
    target: { kind: "local-fixture", fixture: "not-a-shipped-fixture", scenario: "off-by-one", base_commit: COMMIT_A, allowed_scope: ["src/**"] },
  });
  await expectStoppedForSandbox((b, k) => post(cp, b, k), (id) => eventsOf(cp, id), body, idemKey(81));
  expect(subtree(), "no subprocess was started").toEqual(baseline);
}, 120_000);

it(scenarioTitle(API12A, "drifted"), async () => {
  // A trusted fixture whose manifest bytes no longer match TRUSTED.lock: the host runs from a scratch copy with a drifted manifest.
  await requireAssembly();
  const home = tmp("api-12a-drifted");
  const repo = scratchRepo(home);
  editManifest(repo, "shop", (manifest) => {
    manifest.description_drift = "one byte more";
  });
  const npmHome = join(home, "npm-home");
  mkdirSync(npmHome, { recursive: true });
  const db = await createTestDatabase("host");
  try {
    const host = await startHostProcess({ ...c7HostEnv(t, db.appUrl, { CIMEDIC_DATA_DIR: join(home, "data"), HOME: npmHome }) }, { cwd: repo });
    const baseline = host.child.descendants().sort((x, y) => x - y);
    const events = async (id: string): Promise<Any[]> => (await http(host.baseUrl, { path: `/v1/goals/${id}/events?limit=500`, token: t.viewer })).body.events;
    await expectStoppedForSandbox((b, k) => post(host, b, k), events, aSubmitBody("shop", "off-by-one"), idemKey(82));
    expect(host.child.descendants().sort((x, y) => x - y), "no subprocess was started").toEqual(baseline);
  } finally {
    await db.drop();
  }
}, 180_000);

it(scenarioTitle(API12A, "container-flag"), async () => {
  const cp = await plane(tmp("api-12a-container-flag"), { env: { CIMEDIC_FLAG_SANDBOX_CONTAINER: "true" }, startupChecks: "skip" });
  const baseline = subtree();
  await expectStoppedForSandbox((b, k) => post(cp, b, k), (id) => eventsOf(cp, id), aSubmitBody("shop", "off-by-one"), idemKey(83));
  expect(subtree(), "no subprocess was started").toEqual(baseline);
}, 120_000);

it(scenarioTitle(API12A, "no-preflight"), async () => {
  // The assembly records every call of the Execution preflight.
  const calls: string[] = [];
  const preflight = new Proxy({}, { get: (_target, prop) => (typeof prop === "string" && prop !== "then" ? (..._args: unknown[]) => { calls.push(prop); return { ok: false }; } : undefined) });
  const cp = await plane(tmp("api-12a-no-preflight"), { ports: { preflight } });
  const baseline = subtree();
  const body = aSubmitBody("shop", "off-by-one", {
    target: { kind: "local-fixture", fixture: "not-a-shipped-fixture", scenario: "off-by-one", base_commit: COMMIT_A, allowed_scope: ["src/**"] },
  });
  await expectStoppedForSandbox((b, k) => post(cp, b, k), (id) => eventsOf(cp, id), body, idemKey(84));
  expect(calls, "no container preflight was called").toEqual([]);
  expect(subtree(), "no subprocess was started").toEqual(baseline);
}, 120_000);
