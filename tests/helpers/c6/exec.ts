// C6 executor harness. All filesystem fixtures live below os.tmpdir(); product modules are
// loaded only through the public context entries named by the frozen specifications.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import type { Disposable } from "../../../src/execution/ports/executor-context.js";
import { COMMAND_PAYLOAD, ID, aLimitsSnapshot, flagsSnapshot } from "../builders.js";
import { git } from "../proc.js";
import { execution, review } from "./sut.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Any = any;

const tmpDirs: string[] = [];
const fixtureDataDirs: string[] = [];
const tmp = (label: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `c6-${label}-`)));
  tmpDirs.push(dir);
  return dir;
};
const sentinels = new Set<ChildProcess>();
const executorResources = new Set<Disposable>();
const testTimers = new Set<ReturnType<typeof setTimeout>>();
function makeOwnedDirectoriesWritable(dir: string): void {
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("unsafe C6 fixture cleanup path");
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.isSymbolicLink()) makeOwnedDirectoriesWritable(join(dir, entry.name));
  }
  chmodSync(dir, st.mode | 0o700);
}
afterEach(async () => {
  const children = [...sentinels];
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    await new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
      child.kill("SIGKILL");
    });
  }
  sentinels.clear();
  for (const timer of testTimers) clearTimeout(timer);
  testTimers.clear();
  const resources = [...executorResources].reverse();
  executorResources.clear();
  for (const resource of resources) await resource.dispose();
  if (fixtureDataDirs.length > 0) {
    const checkClear = await execution("checkGoalHasNoActiveProcesses");
    for (const dataDir of fixtureDataDirs.splice(0)) {
      if (!(await checkClear({ dataDir, goalId: ID.goal }))) {
        throw new Error("C6 fixture cleanup blocked: executor process remains active");
      }
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    makeOwnedDirectoriesWritable(dir);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

export interface Captured {
  events: Any[];
  spawnIntents: Any[];
  completed: Any[];
  results: Any[];
  warnings: Any[];
}

export function fakeCtx(overrides: Any = {}): Any {
  const captured: Captured = { events: [], spawnIntents: [], completed: [], results: [], warnings: [] };
  const wakeListeners = new Set<() => void>();
  let killTimerScheduled = false;
  const artifactBytes = new Map<string, Uint8Array>();
  const state = {
    live: true,
    killRequested: false,
    terminal: false,
    stopRequested: false,
    workerRunsLeft: true,
    ...(overrides.state ?? {}),
  };
  const scheduleTestKill = (events: Any[]) => {
    if (killTimerScheduled || !events.some((event) => event?.type === "worker.started") || !Number.isFinite(overrides.killAfterMs) || overrides.killAfterMs <= 0) return;
    killTimerScheduled = true;
    const timer = setTimeout(() => {
      testTimers.delete(timer);
      state.killRequested = true;
      for (const wake of wakeListeners) wake();
    }, overrides.killAfterMs);
    testTimers.add(timer);
  };
  const ctx: Any = {
    captured,
    state,
    test: overrides,
    holder: "host-1",
    host_id: "host-1",
    signal: new AbortController().signal,
    pause: async () => undefined,
    scope: { register: (resource: Disposable) => executorResources.add(resource) },
    beginSpawn: async (intent: Any) => {
      captured.spawnIntents.push(intent);
      if (overrides.beginSpawn) return overrides.beginSpawn(intent, ctx);
      const reason = state.killRequested
        ? "kill_requested"
        : state.stopRequested
          ? "stop_requested"
          : state.terminal
            ? "goal_terminal"
            : !state.workerRunsLeft
              ? "worker_budget_exhausted"
              : null;
      if (reason) return { ok: false, reason };
      return { ok: true, spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-1" };
    },
    appendProgress: async (events: Any[]) => {
      if (overrides.appendProgress) return overrides.appendProgress(undefined, events, ctx);
      captured.events.push(...events);
      scheduleTestKill(events);
    },
    appendCommandEvents: async (events: Any[]) => {
      captured.events.push(...events);
      scheduleTestKill(events);
      return { ok: true, seq: captured.events.length };
    },
    assertLive: async () => ({
      live: state.live,
      kill_requested: state.killRequested,
      goal_terminal: state.terminal,
      stop_requested: state.stopRequested,
      worker_budget_exhausted: !state.workerRunsLeft,
    }),
    onWake: (cb: () => void) => {
      if (overrides.onWake) return overrides.onWake(cb, ctx);
      wakeListeners.add(cb);
      return () => wakeListeners.delete(cb);
    },
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: (detail: unknown, message?: string) => captured.warnings.push({ detail, message }),
      error: (detail: unknown, message?: string) => captured.warnings.push({ detail, message }),
    },
    completeCommand: async (eventsOrCompletion: Any) => {
      if (overrides.completeCommand) return overrides.completeCommand(eventsOrCompletion, ctx);
      const events = eventsFrom(eventsOrCompletion);
      captured.completed.push(...events);
      captured.events.push(...events);
      return { ok: true };
    },
    artifacts: overrides.artifacts ?? {
      putArtifact: async (goalId: string, _kind: string, bytes: Uint8Array) => {
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const key = `${goalId}:${sha256}`;
        const duplicate = artifactBytes.has(key);
        if (!duplicate) artifactBytes.set(key, new Uint8Array(bytes));
        return { sha256, bytes: bytes.byteLength, duplicate };
      },
      getArtifact: async (goalId: string, sha256: string) => {
        const bytes = artifactBytes.get(`${goalId}:${sha256}`);
        if (!bytes) throw new Error("artifact_not_found");
        return new Uint8Array(bytes);
      },
    },
    warn: (warning: Any) => captured.warnings.push(warning),
    getGoalSnapshot: async () => ({
      goal_id: ID.goal,
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: COMMAND_PAYLOAD.start_worker().base.commit,
        allowed_scope: ["src/**"],
        manifest_sha256: "a".repeat(64),
      },
      acceptance: { command_id: "test", argv_sha256: "b".repeat(64) },
      limits_snapshot: { ...aLimitsSnapshot(), guard_repeat_tool_n: 8, guard_output_bytes_max: 4194304 },
      flags_snapshot: flagsSnapshot(),
      sandbox_kind: "worktree",
      worker_kind: "mock",
      ...(overrides.goalSnapshot ?? {}),
    }),
    nowMs: async () => {
      const v = overrides.nowMs;
      if (typeof v === "function") return v();
      if (typeof v === "number") return v;
      return 1_000;
    },
    getTaskContext: async (taskId: string) => ({
      task_id: taskId,
      role: taskId === ID.reviewTask ? "reviewer" : "worker",
      scope_globs: ["src/**"],
      outbox_id: ID.outbox,
      spawn_intent_at: null,
      spawn_host: null,
      has_started: false,
      has_exited: false,
      ...(overrides.taskContext ?? {}),
    }),
    ...Object.fromEntries(Object.entries(overrides).filter(([key]) => !["state", "goalSnapshot", "taskContext", "beginSpawn", "appendProgress", "onWake", "completeCommand", "nowMs"].includes(key))),
  };
  return ctx;
}

function ctxForFixture(fixture: Any, overrides: Any = {}): Any {
  const goalOverride = overrides.goalSnapshot ?? {};
  const baseSnapshot = {
    goal_id: ID.goal,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: fixture.baseCommit,
      allowed_scope: ["src/**"],
      manifest_sha256: fixture.manifestSha256,
    },
    acceptance: { command_id: "test", argv_sha256: fixture.argvSha256 },
    limits_snapshot: { ...aLimitsSnapshot(), guard_repeat_tool_n: 8, guard_output_bytes_max: 4194304 },
    flags_snapshot: flagsSnapshot(),
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
  return fakeCtx({
    ...overrides,
    goalSnapshot: {
      ...baseSnapshot,
      ...goalOverride,
      target: { ...baseSnapshot.target, ...(goalOverride.target ?? {}) },
      acceptance: { ...baseSnapshot.acceptance, ...(goalOverride.acceptance ?? {}) },
      limits_snapshot: { ...baseSnapshot.limits_snapshot, ...(goalOverride.limits_snapshot ?? {}) },
      flags_snapshot: { ...baseSnapshot.flags_snapshot, ...(goalOverride.flags_snapshot ?? {}) },
    },
  });
}

export function claimedCommand(kind: string, payload: Any, overrides: Any = {}): Any {
  return {
    id: overrides.outbox_id ?? ID.outbox,
    outbox_id: overrides.outbox_id ?? ID.outbox,
    goal_id: ID.goal,
    task_id: payload.task_id,
    kind,
    payload,
    claim_token: "c".repeat(32),
    claimed_at: "2026-11-28T00:00:00.000Z",
    attempts: 1,
    goal_kill_requested: false,
    goal_terminal: false,
    enqueued_event_id: ID.eventGoalReceived,
    spawn_intent_at: null,
    spawn_host: null,
    hard_deadline_ms: 690000,
    ...overrides,
  };
}

export function eventsFrom(value: Any): Any[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.flatMap(eventsFrom);
  if (Array.isArray(value.events)) return value.events.flatMap(eventsFrom);
  if (Array.isArray(value.drafts)) return value.drafts.flatMap(eventsFrom);
  if (value.completion) return eventsFrom(value.completion);
  if (value.type) return [value];
  return [];
}

export function payloadOf(event: Any): Any {
  return event?.payload ?? event ?? {};
}

export function allEvents(ctx: Any): Any[] {
  const seen = new Set<string>();
  const out: Any[] = [];
  for (const event of [...ctx.captured.events, ...ctx.captured.results.flatMap(eventsFrom)]) {
    const key = JSON.stringify(event);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(event);
  }
  return out;
}

export function eventsOfType(ctx: Any, type: string): Any[] {
  return allEvents(ctx).filter((event) => event.type === type).map(payloadOf);
}

export function oneEvent(ctx: Any, type: string): Any {
  const events = eventsOfType(ctx, type);
  if (events.length !== 1) throw new Error(`assertion: expected exactly one ${type}, got ${events.length}`);
  return events[0];
}

export function check(result: Any, id: string): Any {
  const found = result?.checks?.find((candidate: Any) => candidate.id === id);
  if (!found) throw new Error(`assertion: missing check ${id}`);
  return found;
}

export function requirePostgres(): void {
  if (!process.env.CIMEDIC_TEST_DATABASE_URL) {
    throw new Error("not_implemented: CIMEDIC_TEST_DATABASE_URL is required for the C2/Postgres acceptance assembly");
  }
}

function write(root: string, rel: string, content: string): void {
  const path = join(root, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

export function aFixture(options: Any = {}): Any {
  const dir = realpathSync(tmp(`fixture-${options.label ?? "default"}`));
  const source = join(dir, "source");
  const dataDir = join(dir, "data");
  fixtureDataDirs.push(dataDir);
  const repoRoot = realpathSync(dir);
  const fixturesRoot = join(repoRoot, "fixtures");
  const fixtureDir = join(fixturesRoot, "shop");
  const trustedLockPath = join(fixturesRoot, "TRUSTED.lock");
  mkdirSync(source, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(fixtureDir, { recursive: true });
  process.env.CIMEDIC_DATA_DIR = dataDir;
  write(source, "src/cart.ts", "export const total = (n: number) => n + 1;\n");
  write(source, "src/util.ts", "export const util = true;\n");
  write(source, "tests/cart.test.ts", "import { test } from 'node:test';\n");
  write(source, "package.json", JSON.stringify({ name: "shop-fixture", private: true, scripts: { test: "node --test" } }, null, 2));
  write(source, ".gitignore", "*.log\n");
  git(source, "init", "-q");
  git(source, "add", "-A");
  git(source, "commit", "-qm", "base");
  const baseCommit = git(source, "rev-parse", "HEAD");
  const baseTree = git(source, "rev-parse", "HEAD^{tree}");
  const integrationRepo = join(dataDir, "integration", ID.goal);
  mkdirSync(integrationRepo, { recursive: true });
  git(integrationRepo, "init", "-q");
  git(integrationRepo, "fetch", "-q", source, baseCommit);
  git(integrationRepo, "reset", "--hard", baseCommit);
  const patch = "--- a/src/cart.ts\n+++ b/src/cart.ts\n@@ -1 +1 @@\n-export const total = (n: number) => n + 1;\n+export const total = (n: number) => n;\n";
  const argv = [process.execPath, "--test"];
  const manifest = {
    name: "shop",
    allowed_scope: ["src/**"],
    test_globs: ["tests/**", "**/*.test.*"],
    acceptance: { command_id: "test", argv, report: "tap" },
    scenarios: [{
      id: "off-by-one",
      prd_scenario: "PRD-S1",
      base_commit: baseCommit,
      description: "cart total is off by one",
      flags: flagsSnapshot(),
      script: "script.json",
      mock: "mock.json",
      expected: { state: "finished", outcome: "fixed", stop_reason: null },
    }],
  };
  const lockEntry = {
    name: "shop",
    manifest_sha256: "",
    scenarios: [{
      id: "off-by-one",
      base_commit: baseCommit,
      base_tree: baseTree,
      trusted_trees: options.trustedTrees ?? [baseTree],
      expected: options.expected ?? { [baseTree]: { ids_sha256: "d".repeat(64), all_ok: true } },
    }],
  };
  const reviewMode = options.reviewMode ?? options.mode;
  const isReviewMode = reviewMode === "step" || reviewMode === "final";
  const mockMode = options.mockMode ?? (isReviewMode ? "patch" : (options.mode ?? "patch"));
  const trustedMockMode = mockMode === "explode" ? "noop" : mockMode;
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  lockEntry.manifest_sha256 = manifestSha256;
  writeFileSync(join(fixtureDir, "cimedic.json"), manifestBytes);
  writeFileSync(join(fixtureDir, "script.json"), "{}\n");
  writeFileSync(join(fixtureDir, "mock.json"), JSON.stringify({
    mode: trustedMockMode,
    patch: options.patch ?? "step-1.diff",
  }, null, 2) + "\n");
  writeFileSync(join(fixtureDir, "step-1.diff"), patch);
  writeFileSync(trustedLockPath, JSON.stringify({ entries: [lockEntry] }, null, 2) + "\n");
  const materializeBase = async () => {
    // initIntegrationRepo imports objects with `git fetch`, so FixtureSource must expose a real
    // repository. A detached `--work-tree` checkout has no .git directory and fails before spawn.
    return { path: source, base_commit: baseCommit, base_tree: baseTree, dispose: async () => undefined };
  };
  return {
    dir, source, dataDir, integrationRepo, baseCommit, baseTree, patch,
    repoRoot, fixturesRoot, trustedLockPath, manifest, manifestBytes, manifestSha256,
    argvSha256: payloadSha256(argv), lockEntry, materializeBase,
  };
}

function depsFor(fixture: Any, options: Any): Any {
  return {
    dataDir: fixture.dataDir,
    repoRoot: fixture.repoRoot,
    fixturesRoot: fixture.fixturesRoot,
    trustedLockPath: fixture.trustedLockPath,
    config: {
      dataDir: fixture.dataDir,
      integrationRepo: fixture.integrationRepo,
      launcher: { cpu_seconds: 600, rss_mib: 1024, pids: 64, disk_mib: 50, output_lines: 2000, ...(options.launcherConfig ?? {}) },
      mock: { mode: options.mode ?? "patch", patch: options.patch ? [options.patch] : ["step-1.diff"] },
      ...(options.config ?? {}),
    },
    fixtureSource: { materializeBase: fixture.materializeBase },
    manifestBytes: fixture.manifestBytes,
    lockEntry: fixture.lockEntry,
    artifactStore: options.artifactStore ?? {
      get: async () => ({ bytes: Buffer.from(options.mockOutput ?? ""), sha256: "e".repeat(64) }),
    },
    ...(typeof options.resolveMockMode === "function" ? { resolveMockMode: options.resolveMockMode } : {}),
    processControl: options.processControl,
    vcs: options.vcs,
    workerRunner: options.workerRunner,
    sandbox: options.sandbox,
    hooks: options.hooks ?? {},
    test: options,
  };
}

export async function executionHarness(options: Any = {}): Promise<Any> {
  const make = await execution("createExecutionExecutors");
  const configureDataDir = await execution("configureExecutionDataDir");
  if (options.postgres) requirePostgres();
  const fixture = options.fixture ?? aFixture(options);
  configureDataDir(fixture.dataDir);
  const executors = make(depsFor(fixture, options));
  const ctxOptions = { ...(options.ctx ?? {}) };
  if (Number.isFinite(options.killAfterMs) && Number(options.killAfterMs) > 0) ctxOptions.killAfterMs = Number(options.killAfterMs);
  if (Number.isFinite(options.durationMs) && Number(options.durationMs) > 0) {
    const goalSnapshot = ctxOptions.goalSnapshot ?? {};
    const killAfterMs = Number.isFinite(options.killAfterMs) && Number(options.killAfterMs) > 0 ? Number(options.killAfterMs) : 0;
    ctxOptions.goalSnapshot = {
      ...goalSnapshot,
      limits_snapshot: {
        ...(goalSnapshot.limits_snapshot ?? {}),
        worker_timeout_ms: Math.max(Number(options.durationMs), killAfterMs + 10_000),
      },
    };
  }
  const ctx = ctxForFixture(fixture, ctxOptions);
  let sentinel: ChildProcess | undefined;
  if (options.sentinel) {
    sentinel = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    sentinels.add(sentinel);
  }
  return { executors, fixture, ctx, sentinel };
}

export async function runStart(options: Any = {}): Promise<Any> {
  const harness = await executionHarness(options);
  const payload = { ...COMMAND_PAYLOAD.start_worker(), base: { kind: "fixture", commit: harness.fixture.baseCommit }, ...(options.payload ?? {}) };
  const cmd = claimedCommand("start_worker", payload, options.command ?? {});
  const result = await harness.executors.startWorker.execute(cmd, harness.ctx);
  harness.ctx.captured.results.push(result);
  return { ...harness, cmd, result };
}

/** Starts the real C6 mock Worker on a supplied fixture and returns while its process is live. */
export async function startFixtureWorker(fixture: Any, options: Any = {}): Promise<Any> {
  const harness = await executionHarness({ ...options, fixture });
  const payload = { ...COMMAND_PAYLOAD.start_worker(), base: { kind: "fixture", commit: fixture.baseCommit } };
  const cmd = claimedCommand("start_worker", payload, options.command ?? {});
  let settled = false;
  let runError: unknown;
  const promise = harness.executors.startWorker.execute(cmd, harness.ctx).then((result: Any) => {
    harness.ctx.captured.results.push(result);
    settled = true;
    return result;
  }, (error: unknown) => {
    runError = error;
    settled = true;
    throw error;
  });
  const readLifecycle = await execution("readLifecycle");
  const deadline = Date.now() + (options.startTimeoutMs ?? 10_000);
  while (Date.now() < deadline) {
    const rows = readLifecycle(ID.goal, { dataDir: fixture.dataDir }) as Any[];
    if (rows.some((row) => row.kind === "start" && row.outbox_id === cmd.outbox_id)) {
      return { ...harness, cmd, promise };
    }
    if (settled) {
      await promise.catch(() => undefined);
      throw runError ?? new Error("C6 mock Worker exited before its start record");
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("C6 mock Worker start record was not observed before the fixture deadline");
}

/** Stops the exact C6 Worker handle returned by startFixtureWorker and awaits its completion. */
export async function stopFixtureWorker(worker: Any): Promise<Any> {
  worker.ctx.test.taskContext = {
    start_command: {
      outbox_id: worker.cmd.outbox_id,
      state: "running",
      error_code: null,
      spawn_intent_at: worker.cmd.claimed_at,
      spawn_host: "host-1",
    },
    has_worker_started: true,
    has_worker_exited: false,
  };
  const payload = { ...COMMAND_PAYLOAD.stop_worker(), task_id: worker.cmd.task_id, grace_ms: 5000 };
  const stopCmd = claimedCommand("stop_worker", payload, { outbox_id: `o_${"0".repeat(20)}X4` });
  const result = await worker.executors.stopWorker.execute(stopCmd, worker.ctx);
  if (result.kind === "dead") throw new Error(`C6 fixture Worker stop failed: ${result.error_code}`);
  await worker.promise;
  return result;
}

export async function recoverStart(options: Any = {}): Promise<Any> {
  const harness = await executionHarness(options);
  const payload = { ...COMMAND_PAYLOAD.start_worker(), base: { kind: "fixture", commit: harness.fixture.baseCommit }, ...(options.payload ?? {}) };
  const cmd = claimedCommand("start_worker", payload, { attempts: 2, spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-1", ...(options.command ?? {}) });
  const result = await harness.executors.startWorker.recover(cmd, harness.ctx);
  harness.ctx.captured.results.push(result);
  return { ...harness, cmd, result };
}

export async function runStop(options: Any = {}): Promise<Any> {
  const harness = await executionHarness(options);
  const cmd = claimedCommand("stop_worker", { ...COMMAND_PAYLOAD.stop_worker(), ...(options.payload ?? {}) }, options.command ?? {});
  const result = await harness.executors.stopWorker.execute(cmd, harness.ctx);
  harness.ctx.captured.results.push(result);
  return { ...harness, cmd, result };
}

export async function reviewHarness(options: Any = {}): Promise<Any> {
  const make = await review("createReviewExecutors");
  const configureDataDir = await execution("configureExecutionDataDir");
  const makeVcs = await execution("createGitVcs");
  const readLifecycle = await execution("readLifecycle");
  if (options.postgres) requirePostgres();
  const fixture = options.fixture ?? aFixture(options);
  configureDataDir(fixture.dataDir);
  await makeVcs({ dataDir: fixture.dataDir }).initIntegrationRepo(
    join(fixture.dataDir, "repos", `${ID.goal}.git`),
    fixture.source,
    fixture.baseCommit,
  );
  let headSnapshot: string | undefined;
  let headSourceMode: number | undefined;
  const onSnapshotReady = async (role: "base" | "head", snapshotDir: string) => {
    if (role === "head") headSnapshot = snapshotDir;
    if (typeof options.onSnapshotReady === "function") await options.onSnapshotReady(role, snapshotDir);
  };
  const bundle = make({
    dataDir: fixture.dataDir,
    repoRoot: fixture.repoRoot,
    fixturesRoot: fixture.fixturesRoot,
    trustedLockPath: fixture.trustedLockPath,
    ...(options.reviewDeps ?? {}),
    authoritativeTaskStarts: async (goalId: string) => {
      if (typeof options.authoritativeTaskStarts === "function") {
        return options.authoritativeTaskStarts(goalId);
      }
      const rows = readLifecycle(goalId) as Any[];
      const starts = new Map<string, Any>();
      const exited = new Set<string>();
      for (const row of rows) {
        if (typeof row.task_id !== "string" || typeof row.outbox_id !== "string") continue;
        if (row.kind === "start") starts.set(row.outbox_id, row);
        if (row.kind === "exit") exited.add(row.outbox_id);
      }
      return {
        status: "ok",
        starts: [...starts.values()].map((row) => ({
          taskId: row.task_id,
          outboxId: row.outbox_id,
          started: !exited.has(row.outbox_id),
        })),
      };
    },
    onSnapshotReady,
  });
  const executor = bundle.run_review;
  const ctx = ctxForFixture(fixture, {
    ...(options.ctx ?? {}),
    nowMs: options.ctx?.nowMs ?? (() => Date.now()),
    pause: async (point: string) => {
      if (point === options.pause && options.trustCase === "tamper-during-run" && headSnapshot) {
        const target = join(headSnapshot, "src/cart.ts");
        const original = readFileSync(target);
        headSourceMode = statSync(target).mode;
        chmodSync(target, headSourceMode | 0o200);
        writeFileSync(target, `${original.toString("utf8")}\n// snapshot tamper\n`);
        if (options.restoreSnapshot === true) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          writeFileSync(target, original);
          chmodSync(target, headSourceMode);
        }
      }
      if (typeof options.ctx?.pause === "function") await options.ctx.pause(point);
    },
  });
  return { executor, fixture, ctx };
}

export async function runReview(options: Any = {}): Promise<Any> {
  const harness = await reviewHarness(options);
  const payload = {
    ...COMMAND_PAYLOAD.run_review(),
    ...(options.reviewMode === "step" || options.reviewMode === "final"
      ? { mode: options.reviewMode }
      : options.mode === "step" || options.mode === "final"
        ? { mode: options.mode }
        : {}),
    base: { kind: "fixture", commit: harness.fixture.baseCommit },
    head: options.headCommit ?? harness.fixture.baseCommit,
    ...(options.payload ?? {}),
  };
  const cmd = claimedCommand("run_review", payload, {
    outbox_id: ID.reviewOutbox,
    claimed_at: new Date().toISOString(),
    hard_deadline_ms: 360000,
    ...(options.command ?? {}),
  });
  const result = await harness.executor.execute(cmd, harness.ctx);
  harness.ctx.captured.results.push(result);
  return { ...harness, cmd, result };
}

export async function recoverReview(options: Any = {}): Promise<Any> {
  const harness = await reviewHarness(options);
  const payload = {
    ...COMMAND_PAYLOAD.run_review(),
    base: { kind: "fixture", commit: harness.fixture.baseCommit },
    head: options.headCommit ?? harness.fixture.baseCommit,
    ...(options.payload ?? {}),
  };
  const cmd = claimedCommand("run_review", payload, { outbox_id: ID.reviewOutbox, attempts: 2, spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-1", hard_deadline_ms: 360000, ...(options.command ?? {}) });
  const result = await harness.executor.recover(cmd, harness.ctx);
  harness.ctx.captured.results.push(result);
  return { ...harness, cmd, result };
}

export async function lifecycle(goalId: string = ID.goal, taskId?: string): Promise<Any[]> {
  const read = await execution("readLifecycle");
  return read(goalId, taskId ? { task_id: taskId } : {});
}

export function lifecycleCount(rows: Any[], kind: string, outboxId?: string, role?: string): number {
  return rows.filter((row) => row.kind === kind && (!outboxId || row.outbox_id === outboxId) && (!role || row.role === role)).length;
}
