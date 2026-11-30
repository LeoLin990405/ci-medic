// Observation helpers and storyline builders over the test assembly.
//
// A Goal is always created through the formal entry `POST /v1/goals`; its storyline is the
// shipped scenario's own script (scripted runtime) with C4's fake executors following the
// scenario's mock mode, or an explicit executor plan. The scheduler is kept stopped until the
// plan for the new Goal is registered, so no Worker can start before the case has set it up.
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { aSubmitBody, idemKey, manifestPath, manifestScenario, readShippedLock, sha256hex, until } from "./harness.js";
import { http, type HttpInit, type HttpResult } from "./http.js";
import { aTargetRequest } from "../builders.js";
import { jcs } from "../jcs.js";
import { REPO_ROOT, requireFile } from "../repo.js";
import { sk } from "../sut.js";
import type { ControlPlane, ReviewBehaviour, ReviewContext, StopBehaviour, StopContext, WorkerBehaviour, WorkerContext } from "./assembly.js";
import type { EnvTokens } from "../builders.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export const EVENT_TYPE = /^[a-z_]+\.[a-z_]+$/;

// ---------- reading ----------

/** Every event of a Goal, oldest first, through the store's `readEvents` (pages of 500). */
export async function eventsOf(cp: ControlPlane, goalId: string): Promise<Any[]> {
  const out: Any[] = [];
  let after = 0;
  for (let page = 0; page < 10_000; page++) {
    const result = await cp.store.readEvents(goalId, after, 500);
    const events: Any[] = Array.isArray(result) ? result : (result?.events ?? []);
    out.push(...events);
    if (events.length < 500) return out;
    after = Number(events[events.length - 1].goal_seq);
  }
  return out;
}

export const typesOf = async (cp: ControlPlane, goalId: string): Promise<string[]> => (await eventsOf(cp, goalId)).map((e) => String(e.type));
export const allOf = (events: Any[], type: string): Any[] => events.filter((e) => e.type === type);
export const lastOf = (events: Any[], type: string): Any | null => allOf(events, type).at(-1) ?? null;

/** Polls the event stream until `predicate` holds; resolves with the events. */
export const waitForEvents = (cp: ControlPlane, goalId: string, predicate: (events: Any[]) => boolean, what: string, timeoutMs: number): Promise<Any[]> =>
  until(
    async () => {
      const events = await eventsOf(cp, goalId);
      return predicate(events) ? events : null;
    },
    what,
    timeoutMs,
    100,
  );

export const goalView = async (cp: ControlPlane, tokens: EnvTokens, goalId: string): Promise<Any> =>
  (await http(cp.baseUrl, { path: `/v1/goals/${goalId}`, token: tokens.operator })).body;

export const waitState = (cp: ControlPlane, tokens: EnvTokens, goalId: string, states: readonly string[], timeoutMs: number): Promise<Any> =>
  until(async () => {
    const view = await goalView(cp, tokens, goalId);
    return states.includes(view?.state) ? view : null;
  }, `state ${states.join("|")}`, timeoutMs, 100);

export const submit = (cp: ControlPlane, tokens: EnvTokens, body: unknown, key: string | null, init: Partial<HttpInit> = {}): Promise<HttpResult> =>
  http(cp.baseUrl, { method: "POST", path: "/v1/goals", token: tokens.operator, idemKey: key, body, ...init });

// ---------- executor plans ----------

interface GoalPlan {
  worker?: WorkerBehaviour;
  review?: ReviewBehaviour;
  stop?: StopBehaviour;
}

export interface ExecutorPlans {
  workerPlan: (ctx: WorkerContext) => WorkerBehaviour | undefined;
  reviewPlan: (ctx: ReviewContext) => ReviewBehaviour | undefined;
  stopPlan: (ctx: StopContext) => StopBehaviour | undefined;
  /** Plan for one Goal, registered before its scheduler starts. */
  forGoal(goalId: string, plan: GoalPlan): void;
  /** Plan for every Goal without one. */
  setDefault(plan: GoalPlan): void;
}

export function executorPlans(): ExecutorPlans {
  const byGoal = new Map<string, GoalPlan>();
  let fallback: GoalPlan = {};
  return {
    workerPlan: (ctx) => byGoal.get(ctx.goalId)?.worker ?? fallback.worker,
    reviewPlan: (ctx) => byGoal.get(ctx.goalId)?.review ?? fallback.review,
    stopPlan: (ctx) => {
      for (const plan of byGoal.values()) if (plan.stop) return plan.stop;
      return fallback.stop;
    },
    forGoal: (goalId, plan) => {
      byGoal.set(goalId, { ...(byGoal.get(goalId) ?? {}), ...plan });
    },
    setDefault: (plan) => {
      fallback = { ...fallback, ...plan };
    },
  };
}

// ---------- storylines ----------

export interface StorylineOptions {
  fixture?: string;
  scenario?: string;
  key?: string;
  body?: Record<string, unknown>;
  worker?: WorkerBehaviour;
  review?: ReviewBehaviour;
  stop?: StopBehaviour;
  terminal?: string[];
  timeoutMs?: number;
}

export interface Storyline {
  id: string;
  view: Any;
  events: Any[];
}

/**
 * Submits a shipped scenario with the scheduler stopped, registers its executor plan, starts the
 * scheduler and waits for a terminal state (`finished` or `stopped`).
 */
export async function runStoryline(cp: ControlPlane, tokens: EnvTokens, plans: ExecutorPlans, opts: StorylineOptions = {}): Promise<Storyline> {
  const fixture = opts.fixture ?? "shop";
  const scenario = opts.scenario ?? "off-by-one";
  const key = opts.key ?? idemKey(1 + Math.floor(Math.random() * 1e8), "story");
  const res = await submit(cp, tokens, opts.body ?? aSubmitBody(fixture, scenario), key);
  if (res.status !== 201) throw new Error(`submission answered ${res.status}: ${res.raw.slice(0, 300)}`);
  const id = String(res.body?.id);
  plans.forGoal(id, { worker: opts.worker, review: opts.review, stop: opts.stop });
  await cp.startScheduler();
  const view = await waitState(cp, tokens, id, opts.terminal ?? ["finished", "stopped"], opts.timeoutMs ?? 180_000);
  return { id, view, events: await eventsOf(cp, id) };
}

/**
 * A `finished(fixed)` Goal with exactly `target` events: a pilot run measures the storyline's
 * event count, a second run pads it with `worker.output` lines (audit-class events, one per line).
 */
export async function goalWithEventCount(cp: ControlPlane, tokens: EnvTokens, plans: ExecutorPlans, target: number, opts: StorylineOptions = {}): Promise<Storyline> {
  const pilot = await runStoryline(cp, tokens, plans, opts);
  await cp.stopScheduler();
  const pad = target - pilot.events.length;
  if (pad < 0) throw new Error(`the storyline has ${pilot.events.length} events, more than the ${target} requested`);
  const second = await runStoryline(cp, tokens, plans, {
    ...opts,
    worker: { mode: "cooperative", output: Array.from({ length: pad }, (_, i) => `pad line ${i + 1}`) },
  });
  if (second.events.length !== target) throw new Error(`expected ${target} events, got ${second.events.length}`);
  return second;
}

// ---------- trusted values the server resolves (C7-API-04a) ----------
export interface ExpectedTrusted {
  manifest_sha256: string;
  /** One value, or the candidate encodings when C1's resolver could not be called with the assumed shape. */
  argv_sha256: string | string[];
}

/**
 * The `manifest_sha256` and `argv_sha256` the server computes from the trusted manifest, through
 * C1's pure `resolveTrustedTarget` (C1-CON-15). Independent fallback: the manifest hash is the
 * sha256 of the manifest bytes, and the argv hash is one of the canonical encodings of the argv.
 */
export async function expectedTrusted(fixture = "shop", scenario = "off-by-one"): Promise<ExpectedTrusted> {
  const manifestAbs = requireFile(manifestPath(fixture));
  const manifestBytes = readFileSync(manifestAbs);
  const manifest = JSON.parse(manifestBytes.toString("utf8")) as Any;
  const lock = await readShippedLock();
  const entry = (Array.isArray(lock) ? lock : (lock.fixtures ?? lock.entries)).find((e: Any) => e.name === fixture);
  const sc = manifestScenario(fixture, scenario);
  const request = aTargetRequest({ target: { fixture, scenario, base_commit: sc.base_commit, allowed_scope: manifest.allowed_scope }, acceptance: { command_id: manifest.acceptance.command_id } });
  const realRoot = realpathSync(join(REPO_ROOT, "fixtures"));
  const fsFacts = { repoRoot: REPO_ROOT, fixturesRoot: realRoot, manifestPath: manifestAbs, manifestRealpath: realpathSync(manifestAbs), manifestIsSymlink: false };
  try {
    const resolved: Any = await sk("resolveTrustedTarget")(request, manifestBytes, entry, fsFacts);
    if (resolved?.origin === "fixture" && typeof resolved.manifest_sha256 === "string" && typeof resolved.argv_sha256 === "string") {
      return { manifest_sha256: resolved.manifest_sha256, argv_sha256: resolved.argv_sha256 };
    }
  } catch {
    // the resolver's shape differs from the one C1's tester assumed: fall back to independent values
  }
  const argv: string[] = manifest.acceptance.argv;
  return {
    manifest_sha256: sha256hex(manifestBytes),
    argv_sha256: [sha256hex(jcs(argv)), sha256hex(JSON.stringify(argv)), sha256hex(argv.join("\n")), sha256hex(argv.join(" "))],
  };
}

// ---------- monitor output ----------

export interface MonitorLine {
  seq: number | null;
  type: string;
  text: string;
}

/**
 * Event lines of `monitor` output. Assumed line shape (QUESTION Q-A5):
 * `[monitor] <short goal id> <seq> <type> <summary>` (or `<short goal id>#<seq>`).
 */
export function monitorLines(stdout: string): MonitorLine[] {
  return stdout
    .split("\n")
    .filter((line) => line.includes("[monitor]"))
    .map((line) => {
      const text = line.replace(/\x1b\[[0-9;]*m/g, "");
      const tokens = text.trim().split(/\s+/);
      const rest = tokens.slice(tokens.indexOf("[monitor]") + 1);
      const typeIndex = rest.findIndex((t) => EVENT_TYPE.test(t));
      const head = typeIndex >= 1 ? rest.slice(0, typeIndex) : [];
      let seq: number | null = null;
      for (const token of head.slice(1)) {
        const m = /^#?(\d{1,7})$/.exec(token);
        if (m) seq = Number(m[1]);
      }
      if (seq === null) {
        const m = /#(\d{1,7})$/.exec(head[0] ?? "");
        if (m) seq = Number(m[1]);
      }
      return { seq, type: typeIndex >= 0 ? (rest[typeIndex] as string) : "", text };
    });
}
