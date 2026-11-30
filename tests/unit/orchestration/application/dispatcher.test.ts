// D5 unit tests for the dispatcher decisions. Process signals stay outside.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../../helpers/importOrFail.js";

it("sizes the two lanes and sets each command lease from its hard deadline", async () => {
  const dispatcher = await importAllOrFail("src/orchestration/application/dispatcher.ts", [
    "laneLimits",
    "leaseTtlMs",
    "LANE_POLL_MS",
  ]);
  expect(dispatcher.laneLimits(1)).toEqual({ normal: 3, stop: 4 });
  expect(dispatcher.laneLimits(2)).toEqual({ normal: 4, stop: 4 });
  expect(dispatcher.laneLimits(3)).toEqual({ normal: 5, stop: 6 });
  expect(dispatcher.leaseTtlMs("start_worker")).toBe(720_000);
  expect(dispatcher.leaseTtlMs("run_review")).toBe(390_000);
  expect(dispatcher.leaseTtlMs("stop_worker")).toBe(45_000);
  expect(dispatcher.LANE_POLL_MS).toEqual({ normal: 1_000, stop: 100 });
});

it("keeps stop commands off the normal lane", async () => {
  const admitCommand = await importOrFail("src/orchestration/application/dispatcher.ts", "admitCommand");
  expect(admitCommand({ kind: "start_worker", runningNormal: 3, runningStop: 0, maxWorkers: 1 })).toEqual({
    admitted: false,
    lane: "normal",
  });
  expect(admitCommand({ kind: "run_review", runningNormal: 2, runningStop: 4, maxWorkers: 1 })).toEqual({
    admitted: true,
    lane: "normal",
  });
  expect(admitCommand({ kind: "stop_worker", runningNormal: 3, runningStop: 3, maxWorkers: 1 })).toEqual({
    admitted: true,
    lane: "stop",
  });
  expect(admitCommand({ kind: "stop_worker", runningNormal: 0, runningStop: 4, maxWorkers: 1 })).toEqual({
    admitted: false,
    lane: "stop",
  });
});

it("calls execute on the first claim and backs off later claims", async () => {
  const dispatcher = await importAllOrFail("src/orchestration/application/dispatcher.ts", ["claimEntry", "retryDelayMs"]);
  expect(dispatcher.claimEntry(1)).toBe("execute");
  expect(dispatcher.claimEntry(2)).toBe("recover");
  expect(dispatcher.retryDelayMs("stop_worker", 3, 0)).toBe(200);
  expect(dispatcher.retryDelayMs("start_worker", 1, 0)).toBe(500);
  expect(dispatcher.retryDelayMs("start_worker", 1, 1)).toBe(1_500);
  expect(dispatcher.retryDelayMs("run_review", 2, 0.5)).toBe(2_000);
  expect(dispatcher.retryDelayMs("start_worker", 3, 0.5)).toBe(4_000);
  expect(dispatcher.retryDelayMs("start_worker", 4, 0)).toBe(4_000);
});

it("wakes the stop lane every 100 ms, the normal lane every 1 s, and both on the doorbell", async () => {
  const dispatcher = await importAllOrFail("src/orchestration/application/dispatcher.ts", [
    "createDispatcherLoops",
    "EXECUTOR_WAKE_MS",
  ]);
  expect(dispatcher.EXECUTOR_WAKE_MS).toBe(250);
  const calls: string[] = [];
  const loops = dispatcher.createDispatcherLoops({
    pollNormal() {
      calls.push("normal");
    },
    pollStop() {
      calls.push("stop");
    },
  });
  loops.tick(0);
  loops.tick(99);
  loops.tick(100);
  loops.tick(999);
  loops.tick(1000);
  loops.doorbell();
  expect(calls).toEqual(["stop", "normal", "stop", "stop", "normal", "stop", "normal"]);
});

const OPEN_RELEASE = {
  kind: "start_worker" as const,
  alreadyReleased: false,
  killRequested: false,
  terminal: false,
  stopRequested: false,
  budgetExhausted: false,
  live: true,
};

it("refuses a release that kill, stop, terminal, budget, or a lost claim has already closed", async () => {
  const planRelease = await importOrFail("src/orchestration/application/dispatcher.ts", "planRelease");
  expect(planRelease(OPEN_RELEASE)).toEqual({ release: true });
  for (const flag of ["killRequested", "terminal", "stopRequested", "budgetExhausted"] as const) {
    expect(planRelease({ ...OPEN_RELEASE, [flag]: true })).toEqual({
      release: false,
      event: { type: "worker.exited", reason: "cancelled" },
    });
  }
  expect(planRelease({ ...OPEN_RELEASE, live: false })).toEqual({ release: false, write: false });
  expect(planRelease({ ...OPEN_RELEASE, alreadyReleased: true, killRequested: true })).toEqual({
    release: false,
    event: { type: "worker.exited", reason: "killed" },
    graceMs: 2_000,
  });
  expect(planRelease({ ...OPEN_RELEASE, alreadyReleased: true, stopRequested: true })).toEqual({
    release: false,
    event: { type: "worker.exited", reason: "killed" },
    graceMs: 5_000,
  });
  const review = planRelease({ ...OPEN_RELEASE, kind: "run_review", killRequested: true });
  expect(review).toEqual({
    release: false,
    event: {
      type: "review.rejected",
      outcome: "cancelled",
      failed: [
        "fresh_clone_tests",
        "scope",
        "tests_untouched",
        "no_new_deps",
        "no_ci_or_lockfile_change",
        "no_skip_only_or_deleted",
        "no_secrets_in_diff",
      ],
      checks: [
        { id: "fresh_clone_tests", ok: false, detail: "cancelled by kill" },
        { id: "scope", ok: false, detail: "not run (cancelled)" },
        { id: "tests_untouched", ok: false, detail: "not run (cancelled)" },
        { id: "no_new_deps", ok: false, detail: "not run (cancelled)" },
        { id: "no_ci_or_lockfile_change", ok: false, detail: "not run (cancelled)" },
        { id: "no_skip_only_or_deleted", ok: false, detail: "not run (cancelled)" },
        { id: "no_secrets_in_diff", ok: false, detail: "not run (cancelled)" },
      ],
    },
  });
  expect(planRelease({ ...OPEN_RELEASE, kind: "run_review", alreadyReleased: true, killRequested: true }).event.outcome).toBe(
    "cancelled",
  );
});

it("recovers without a second spawn and completes a launcher only after it is confirmed gone", async () => {
  const planRecover = await importOrFail("src/orchestration/application/dispatcher.ts", "planRecover");
  const base = {
    kind: "start_worker" as const,
    hostId: "h1",
    spawnHost: "h1",
    spawnIntentAt: null as string | null,
    confirmedGone: true,
    launcherOnly: false,
    parentPipeHeld: false,
    releaseAuthorized: false,
    reviewStarted: false,
    lifecycleStarted: false,
    workerExited: false,
    killRequested: false,
  };
  expect(planRecover(base)).toEqual({ action: "execute" });
  expect(planRecover({ ...base, spawnHost: "h2", spawnIntentAt: "t" })).toEqual({
    action: "retry",
    log: "recover.foreign_host",
    spawn: false,
  });
  expect(planRecover({ ...base, spawnIntentAt: "t", confirmedGone: false })).toEqual({
    action: "unconfirmed",
    spawn: false,
  });
  expect(
    planRecover({ ...base, spawnIntentAt: "t", launcherOnly: true, parentPipeHeld: true, confirmedGone: false }),
  ).toEqual({ action: "unconfirmed", spawn: false });
  expect(
    planRecover({ ...base, spawnIntentAt: "t", launcherOnly: true, parentPipeHeld: true, confirmedGone: true }),
  ).toEqual({
    action: "complete",
    spawn: false,
    event: { type: "worker.exited", reason: "crashed", detail: "dispatcher lost before completion" },
  });
  expect(planRecover({ ...base, spawnIntentAt: "t", confirmedGone: true })).toEqual({
    action: "complete",
    spawn: false,
    event: { type: "worker.exited", reason: "crashed", detail: "dispatcher lost before completion" },
  });
  expect(planRecover({ ...base, spawnIntentAt: "t", workerExited: true, confirmedGone: true })).toEqual({
    action: "complete",
    spawn: false,
  });
  const review = {
    ...base,
    kind: "run_review" as const,
    spawnIntentAt: "t",
    releaseAuthorized: true,
    confirmedGone: true,
  };
  const interrupted = planRecover(review);
  expect(interrupted).toMatchObject({ action: "complete", spawn: false });
  expect(interrupted.event.outcome).toBe("checks_failed");
  expect(interrupted.event.checks[0]).toEqual({ id: "fresh_clone_tests", ok: false, detail: "interrupted; not rerun" });
  expect(interrupted.event.failed).toHaveLength(7);
  expect(planRecover({ ...review, releaseAuthorized: false }).action).toBe("execute");
  expect(planRecover({ ...review, releaseAuthorized: false, confirmedGone: false, parentPipeHeld: false, launcherOnly: true })).toEqual({
    action: "unconfirmed",
    spawn: false,
  });
  expect(planRecover({ ...review, killRequested: true }).event.outcome).toBe("cancelled");
  expect(planRecover({ ...review, releaseAuthorized: false, lifecycleStarted: true }).event.checks[0].detail).toBe(
    "interrupted; not rerun",
  );
});

it("aborts at the hard deadline and completes per command kind", async () => {
  const deadlineCompletion = await importOrFail("src/orchestration/application/dispatcher.ts", "deadlineCompletion");
  expect(deadlineCompletion("start_worker")).toEqual({
    signal: "aborted",
    event: { type: "worker.exited", reason: "timeout", detail: "executor hard deadline" },
  });
  const review = deadlineCompletion("run_review");
  expect(review.signal).toBe("aborted");
  expect(review.event.outcome).toBe("timeout");
  expect(review.event.checks[0]).toEqual({ id: "fresh_clone_tests", ok: false, detail: "executor hard deadline" });
  expect(review.event.checks[1].detail).toBe("not run (timeout)");
  expect(review.event.failed).toEqual(review.event.checks.filter((check: { ok: boolean }) => !check.ok).map((check: { id: string }) => check.id));
  expect(deadlineCompletion("stop_worker")).toEqual({ signal: "aborted", event: null, retry_in_ms: 200 });
  const armDeadline = await importOrFail("src/orchestration/application/dispatcher.ts", "armDeadline");
  let gone = false;
  let fire: (() => void) | undefined;
  const armed = armDeadline("start_worker", {
    schedule(delayMs: number, callback: () => void) {
      expect(delayMs).toBe(690_000);
      fire = callback;
      return () => {
        fire = undefined;
      };
    },
    confirmGone() {
      return gone;
    },
  });
  expect(armed.signal.aborted).toBe(false);
  expect(armed.completion()).toEqual({ pending: true });
  fire?.();
  expect(armed.signal.aborted).toBe(true);
  expect(armed.completion()).toEqual({ pending: true });
  gone = true;
  expect(armed.completion()).toMatchObject({
    signal: "aborted",
    event: { type: "worker.exited", reason: "timeout" },
  });
});

it("does not free a slot when cleanup after beginSpawn is unconfirmed", async () => {
  const planFailure = await importOrFail("src/orchestration/application/dispatcher.ts", "planFailure");
  const base = { kind: "start_worker" as const, begunSpawn: false, confirmedGone: false, workerStarted: false };
  const traceless = { type: "worker.exited", reason: "crashed", exit_code: null };
  expect(planFailure({ ...base, errorCode: "sandbox_unavailable" })).toEqual({
    action: "dead",
    error_code: "sandbox_unavailable",
    storeWritesExit: true,
    event: traceless,
  });
  expect(planFailure({ ...base, errorCode: "executor_failed", confirmedGone: true })).toEqual({
    action: "dead",
    error_code: "executor_failed",
    storeWritesExit: true,
    event: traceless,
  });
  expect(planFailure({ ...base, errorCode: "claims_exhausted" })).toEqual({
    action: "dead",
    error_code: "claims_exhausted",
    storeWritesExit: true,
    event: traceless,
  });
  expect(planFailure({ ...base, errorCode: "sandbox_unavailable", spawnIntentAt: "t" })).toEqual({
    action: "dead",
    error_code: "sandbox_unavailable",
    storeWritesExit: false,
  });
  expect(planFailure({ ...base, kind: "run_review", errorCode: "executor_failed" })).toEqual({
    action: "dead",
    error_code: "executor_failed",
    storeWritesExit: false,
  });
  expect(planFailure({ ...base, begunSpawn: true, workerStarted: true, confirmedGone: true })).toEqual({
    action: "complete",
    event: { type: "worker.exited", reason: "crashed", detail: "executor failed" },
  });
  expect(planFailure({ ...base, begunSpawn: true, workerStarted: true })).toEqual({
    action: "retry",
    retry_in_ms: 5_000,
    log: "command.cleanup_unconfirmed",
  });
  const review = planFailure({ ...base, kind: "run_review", begunSpawn: true, confirmedGone: true });
  expect(review.action).toBe("complete");
  expect(review.event.outcome).toBe("checks_failed");
  expect(review.event.checks[0].detail).toBe("executor failed");
});

it("persists the spawn intent before the launcher and rechecks before release", async () => {
  const runLaunch = await importOrFail("src/orchestration/application/dispatcher.ts", "runLaunch");
  const calls: string[] = [];
  const released = await runLaunch({
    view: OPEN_RELEASE,
    async pause(point: string) {
      calls.push(`pause:${point}`);
    },
    hit(point: string) {
      calls.push(`hit:${point}`);
    },
    async assertLive(opts?: { lock?: boolean }) {
      calls.push(opts?.lock ? "assertLive:lock" : "assertLive");
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      calls.push("beginSpawn");
      return { ok: true as const };
    },
    async spawnLauncher() {
      calls.push("spawnLauncher");
    },
    async writeReleaseAuthorized() {
      calls.push("writeReleaseAuthorized");
    },
    async sendRelease() {
      calls.push("sendRelease");
    },
    async appendStarted() {
      calls.push("appendStarted");
    },
  });
  expect(released).toEqual({ released: true });
  expect(calls).toEqual([
    "pause:disp.after_claim",
    "hit:disp.after_claim",
    "assertLive",
    "pause:disp.before_begin_spawn",
    "beginSpawn",
    "hit:disp.after_begin_spawn",
    "pause:disp.after_begin_spawn",
    "spawnLauncher",
    "hit:disp.after_os_spawn",
    "pause:disp.after_os_spawn",
    "assertLive:lock",
    "pause:disp.between_recheck_and_release",
    "writeReleaseAuthorized",
    "sendRelease",
    "hit:disp.after_spawn",
    "pause:disp.after_spawn",
    "appendStarted",
    "assertLive",
  ]);

  const cleaned: string[] = [];
  let reads = 0;
  const refused = await runLaunch({
    view: OPEN_RELEASE,
    async pause() {},
    hit() {},
    async assertLive(opts?: { lock?: boolean }) {
      if (opts?.lock) return { live: false, kill_requested: true, goal_terminal: false, stop_requested: false };
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      return { ok: true as const };
    },
    async spawnLauncher() {
      cleaned.push("spawn");
    },
    async writeReleaseAuthorized() {
      cleaned.push("release");
    },
    async sendRelease() {},
    async appendStarted() {},
    readGroupA() {
      reads += 1;
      return { record: null, process: null };
    },
    signalGroup() {
      cleaned.push("signal");
    },
    async cleanupLauncher() {
      cleaned.push("cleanup");
    },
  });
  expect(refused.released).toBe(false);
  expect(reads).toBe(1);
  expect(cleaned).toEqual(["spawn"]);

  const afterKill = await runLaunch({
    view: OPEN_RELEASE,
    async pause() {},
    hit() {},
    async assertLive(opts?: { lock?: boolean }) {
      if (opts?.lock) return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      if (cleaned.includes("started")) return { live: true, kill_requested: true, goal_terminal: false, stop_requested: false };
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      return { ok: true as const };
    },
    async spawnLauncher() {},
    async writeReleaseAuthorized() {},
    async sendRelease() {},
    async appendStarted() {
      cleaned.push("started");
    },
    async cleanupLauncher() {
      cleaned.push("cleanup-after");
    },
    confirmGone() {
      return true;
    },
  });
  expect(afterKill).toMatchObject({
    released: false,
    cleanup: "confirmed_gone",
    event: { type: "worker.exited", reason: "killed" },
  });
  expect(cleaned).toContain("cleanup-after");
});

it("does not spawn when the claim or beginSpawn already refuses", async () => {
  const runLaunch = await importOrFail("src/orchestration/application/dispatcher.ts", "runLaunch");
  const spawned: string[] = [];
  const quiet = {
    async pause() {},
    hit() {},
    async writeReleaseAuthorized() {
      spawned.push("release");
    },
    async sendRelease() {
      spawned.push("release");
    },
    async appendStarted() {},
    async spawnLauncher() {
      spawned.push("launcher");
    },
  };
  const killed = await runLaunch({
    ...quiet,
    view: { ...OPEN_RELEASE, killRequested: true },
    async assertLive() {
      return { live: true, kill_requested: true, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      spawned.push("begin");
      return { ok: true as const };
    },
  });
  expect(spawned).toEqual([]);
  expect(killed).toEqual({ released: false, event: { type: "worker.exited", reason: "cancelled" } });
  const budget = await runLaunch({
    ...quiet,
    view: OPEN_RELEASE,
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      spawned.push("begin");
      return { ok: false as const, reason: "budget_exhausted" };
    },
  });
  expect(spawned).toEqual(["begin"]);
  expect(budget).toEqual({ released: false, event: { type: "worker.exited", reason: "cancelled" } });
  const review = await runLaunch({
    ...quiet,
    view: { ...OPEN_RELEASE, kind: "run_review" },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      return { ok: false as const, reason: "kill_requested" };
    },
  });
  expect(review.event.type).toBe("review.rejected");
  expect(review.event.outcome).toBe("cancelled");
  expect(review.event.type).not.toBe("worker.exited");
});

it("drops secrets, absolute paths, and stacks from an executor failure", async () => {
  const publicExecutorFailure = await importOrFail("src/orchestration/application/dispatcher.ts", "publicExecutorFailure");
  const secret = "sk-synthetic-key-0123456789abcdef";
  const record = publicExecutorFailure(
    {
      message: `boom ${secret} at /tmp/cimedic/workspace/goal\n    at run (/tmp/cimedic/workspace/goal/index.js:1:1)`,
      stack: `Error\n    at ${secret}`,
    },
    [secret],
  );
  const text = JSON.stringify(record);
  expect(record.error_code).toBe("executor_failed");
  expect(text).not.toContain(secret);
  expect(text).not.toContain("/tmp/cimedic");
  expect(text).not.toContain("at run");
  expect(record.log.startsWith("command.dead ")).toBe(true);

  const spanning = "sk-span-\n0123456789abcdef";
  const crossed = publicExecutorFailure({ message: `boom ${spanning} tail`, stack: "Error\n    at hidden" }, [spanning]);
  expect(JSON.stringify(crossed)).not.toContain("sk-span-");
  expect(JSON.stringify(crossed)).not.toContain("0123456789abcdef");
  expect(crossed.last_error).not.toContain("\n");

  const spaced = publicExecutorFailure(
    { message: 'failed at "/tmp/my work/密钥.txt" and /tmp/工作区/goal' },
    [],
  );
  expect(spaced.last_error).not.toContain("/tmp/my work");
  expect(spaced.last_error).not.toContain("/tmp/工作区");
  expect(spaced.last_error).not.toContain("密钥");
  expect(spaced.last_error).toContain("[path]");

  const unquoted = publicExecutorFailure({ message: `failed at /tmp/my work/goal ${"x".repeat(240)}` }, []);
  expect(unquoted.last_error).not.toContain("/tmp/my");
  expect(unquoted.last_error).not.toContain("work/goal");
  expect(unquoted.last_error.length).toBeLessThanOrEqual(200);
});

it("writes a stop command event only after a confirmed reap", async () => {
  const planStop = await importOrFail("src/orchestration/application/dispatcher.ts", "planStop");
  expect(planStop({ exception: "none", confirmedGone: true })).toEqual({ action: "complete", events: [] });
  expect(planStop({ exception: "none", confirmedGone: false })).toEqual({
    action: "retry",
    delay_ms: 200,
  });
  expect(planStop({ exception: "r22", confirmedGone: true })).toEqual({
    action: "dead",
    error_code: "orig_outbox_required",
    events: [],
  });
  expect(planStop({ exception: "r22", confirmedGone: true, origOutboxId: "ob-start" })).toEqual({
    action: "dead",
    error_code: "stop_claim_required",
    events: [],
  });
  expect(planStop({ exception: "r22", confirmedGone: false })).toEqual({
    action: "dead",
    error_code: "worker_unconfirmed",
    events: [],
  });
  expect(planStop({ exception: "r40", confirmedGone: true })).toEqual({
    action: "dead",
    error_code: "orig_outbox_required",
    events: [],
  });
  const review = planStop({
    exception: "r40",
    confirmedGone: true,
    origOutboxId: "ob-review",
    outboxId: "ob-stop",
    claimToken: "tok-review",
  });
  expect(review.action).toBe("complete");
  expect(review.events[0].outcome).toBe("checks_failed");
  expect(review.events[0].checks[0].detail).toBe("interrupted; not rerun");
  expect(review.events[0].outbox_id).toBe("ob-review");
  expect(review.events[0].idem_key).toBe("ob-review:review.result");
  expect(planStop({ exception: "r40", confirmedGone: false })).toEqual({
    action: "dead",
    error_code: "worker_unconfirmed",
    events: [],
  });
  const linked = planStop({
    exception: "r22",
    confirmedGone: true,
    commandId: "cmd-1",
    outboxId: "ob-stop",
    claimToken: "tok-1",
    origOutboxId: "ob-start",
  });
  expect(linked.events[0]).toMatchObject({
    type: "worker.exited",
    command_id: "cmd-1",
    outbox_id: "ob-start",
    idem_key: "ob-start:worker.exited",
  });
  expect(linked.authorization).toEqual({ outbox_id: "ob-stop", claim_token: "tok-1" });
  const linkedReview = planStop({
    exception: "r40",
    confirmedGone: true,
    commandId: "cmd-2",
    outboxId: "ob-stop-2",
    claimToken: "tok-2",
    origOutboxId: "ob-review",
  });
  expect(linkedReview.events[0]).toMatchObject({
    command_id: "cmd-2",
    outbox_id: "ob-review",
    idem_key: "ob-review:review.result",
  });
  expect(linkedReview.authorization).toEqual({ outbox_id: "ob-stop-2", claim_token: "tok-2" });
});

it("shortens a running stop to at most 2 s when kill is observed", async () => {
  const stopGraceMs = await importOrFail("src/orchestration/application/dispatcher.ts", "stopGraceMs");
  expect(stopGraceMs({ killRequested: true, payloadGraceMs: 5_000 })).toBe(2_000);
  expect(stopGraceMs({ killRequested: true, payloadGraceMs: 5_000, remainingMs: 4_000 })).toBe(2_000);
  expect(stopGraceMs({ killRequested: true, payloadGraceMs: 5_000, remainingMs: 800 })).toBe(800);
  expect(stopGraceMs({ killRequested: false, payloadGraceMs: 5_000, remainingMs: 4_000 })).toBe(5_000);
});

it("discards a stale completion and hits the point before a live one commits", async () => {
  const settleCommandResult = await importOrFail("src/orchestration/application/dispatcher.ts", "settleCommandResult");
  const log: string[] = [];
  const hits: string[] = [];
  const written: unknown[] = [];
  const deps = {
    log(line: string) {
      log.push(line);
    },
    hit(point: string) {
      hits.push(point);
    },
    complete(drafts: unknown[]) {
      written.push(drafts);
    },
  };
  expect(settleCommandResult({ stale: true, drafts: [{ type: "worker.output" }] }, deps)).toEqual({ written: false });
  expect(log).toEqual(["command.stale_completion"]);
  expect(hits).toEqual([]);
  expect(written).toEqual([]);
  expect(settleCommandResult({ stale: false, drafts: [{ type: "worker.exited" }] }, deps)).toEqual({ written: true });
  expect(hits).toEqual(["disp.before_complete"]);
  expect(written).toEqual([[{ type: "worker.exited" }]]);
  const discovered = {
    ...deps,
    complete() {
      return { stale: true };
    },
  };
  expect(settleCommandResult({ stale: false, drafts: [{ type: "worker.exited" }] }, discovered)).toEqual({ written: false });
  const c2 = {
    ...deps,
    complete() {
      return { ok: false, reason: "stale_claim" };
    },
  };
  expect(settleCommandResult({ stale: false, drafts: [{ type: "worker.exited" }] }, c2)).toEqual({ written: false });
  expect(log).toEqual(["command.stale_completion", "command.stale_completion", "command.stale_completion"]);
});

it("signals group A only when pid, sub-second start, pgid, and --outbox all match", async () => {
  const authorizeGroupASignal = await importOrFail("src/orchestration/application/dispatcher.ts", "authorizeGroupASignal");
  const record = {
    launcher_pid: 4100,
    launcher_start: "2026-11-28T03:20:50.125Z",
    pgid_A: 4100,
    outbox_id: "ob_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  };
  const process = {
    pid: 4100,
    start: "2026-11-28T03:20:50.125400Z",
    pgid: 4100,
    argv: ["node", "src/execution/launcher.js", "--outbox", record.outbox_id, "--marker", "cimedic-run"],
  };
  expect(authorizeGroupASignal({ record, process })).toEqual({ signal: false, conclusion: "unconfirmed" });
  expect(
    authorizeGroupASignal({
      record,
      process: { ...process, start: record.launcher_start },
      currentOutboxId: "o_01ARZ3NDEKTSV4RRFFQ69G5FBV",
    }),
  ).toEqual({ signal: false, conclusion: "unconfirmed" });
  expect(authorizeGroupASignal({ record: null, process })).toEqual({ signal: false, conclusion: "unconfirmed" });
  expect(authorizeGroupASignal({ record, process: null })).toEqual({ signal: false, conclusion: "unconfirmed" });
  expect(authorizeGroupASignal({ record, process: { ...process, start: "2026-11-28T03:20:50.200Z" } })).toEqual({
    signal: false,
    conclusion: "unconfirmed",
  });
  expect(authorizeGroupASignal({ record, process: { ...process, start: "2026-11-28T03:20:50Z" } })).toEqual({
    signal: false,
    conclusion: "unconfirmed",
  });
  expect(
    authorizeGroupASignal({
      record: { ...record, launcher_start: "2026-11-28T03:20:50Z" },
      process: { ...process, start: "2026-11-28T03:20:50Z" },
    }),
  ).toEqual({ signal: false, conclusion: "unconfirmed" });
  expect(authorizeGroupASignal({ record, process: { ...process, pgid: 4101 } })).toEqual({
    signal: false,
    conclusion: "unconfirmed",
  });
  expect(authorizeGroupASignal({ record, process: { ...process, pid: 4101 } })).toEqual({
    signal: false,
    conclusion: "unconfirmed",
  });
  expect(
    authorizeGroupASignal({
      record,
      process: { ...process, argv: ["node", "launcher.js", "--outbox", "ob_other"] },
    }),
  ).toEqual({ signal: false, conclusion: "unconfirmed" });
  expect(
    authorizeGroupASignal({
      record,
      process: {
        ...process,
        start: record.launcher_start,
        argv: ["node", "launcher.js", `--outbox=${record.outbox_id}`],
      },
      currentOutboxId: record.outbox_id,
    }),
  ).toEqual({ signal: true, pid: 4100, pgid: 4100 });
});

it("delivers a group A signal only through cleanupSpawnedLauncher when the outbox id matches", async () => {
  const cleanupSpawnedLauncher = await importOrFail(
    "src/orchestration/application/dispatcher.ts",
    "cleanupSpawnedLauncher",
  );
  const record = {
    launcher_pid: 4100,
    launcher_start: "2026-11-28T03:20:50.125Z",
    pgid_A: 4100,
    outbox_id: "ob_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  };
  const live = {
    pid: 4100,
    start: record.launcher_start,
    pgid: 4100,
    argv: ["node", "launcher.js", `--outbox=${record.outbox_id}`],
  };
  const signals: string[] = [];
  const matched = await cleanupSpawnedLauncher({
    currentOutboxId: record.outbox_id,
    readGroupA() {
      return { record, process: live };
    },
    signalGroup(pid: number, pgid: number) {
      signals.push(`${pid}:${pgid}`);
    },
  });
  expect(signals).toEqual(["4100:4100"]);
  expect(matched).toEqual({ kind: "confirmed" });
  const mismatched = await cleanupSpawnedLauncher({
    currentOutboxId: "o_01ARZ3NDEKTSV4RRFFQ69G5FBV",
    readGroupA() {
      return { record, process: live };
    },
    signalGroup() {
      signals.push("mismatch");
    },
  });
  expect(mismatched).toEqual({ kind: "unconfirmed" });
  const rawStart = await cleanupSpawnedLauncher({
    currentOutboxId: record.outbox_id,
    readGroupA() {
      return { record, process: { ...live, start: "2026-11-28T03:20:50.125400Z" } };
    },
    signalGroup() {
      signals.push("raw");
    },
  });
  expect(rawStart).toEqual({ kind: "unconfirmed" });
  expect(signals).toEqual(["4100:4100"]);
  expect(matched.kind).not.toBe("confirmed_gone");
});

const TASK_A = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OUTBOX_START = "o_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OUTBOX_STOP = "o_01ARZ3NDEKTSV4RRFFQ69G5FBV";
const OUTBOX_REVIEW = "o_01ARZ3NDEKTSV4RRFFQ69G5FCV";
const HEAD_40 = "0123456789abcdef0123456789abcdef01234567";

it("retries an ordinary unconfirmed stop until the hard deadline", async () => {
  const planStop = await importOrFail("src/orchestration/application/dispatcher.ts", "planStop");
  expect(planStop({ exception: "none", confirmedGone: false, hardDeadlineReached: false })).toEqual({
    action: "retry",
    delay_ms: 200,
  });
  expect(planStop({ exception: "none", confirmedGone: false, hardDeadlineReached: true })).toEqual({
    action: "dead",
    error_code: "worker_unconfirmed",
    events: [],
  });
  expect(planStop({ exception: "r22", confirmedGone: false, origOutboxId: OUTBOX_START, hardDeadlineReached: false })).toEqual({
    action: "dead",
    error_code: "worker_unconfirmed",
    events: [],
  });
});

it("binds the current stop claim and validates the rewritten terminal event", async () => {
  const planStop = await importOrFail("src/orchestration/application/dispatcher.ts", "planStop");
  const validator = await importOrFail("src/shared-kernel/index.ts", "validator");
  const missingClaim = planStop({
    exception: "r22",
    confirmedGone: true,
    origOutboxId: OUTBOX_START,
    taskId: TASK_A,
  });
  expect(missingClaim).toEqual({ action: "dead", error_code: "stop_claim_required", events: [] });
  const exited = planStop({
    exception: "r22",
    confirmedGone: true,
    outboxId: OUTBOX_STOP,
    claimToken: "tok-stop",
    origOutboxId: OUTBOX_START,
    taskId: TASK_A,
    detail: "dispatcher lost before completion",
  });
  expect(exited.action).toBe("complete");
  expect(exited.authorization).toEqual({ outbox_id: OUTBOX_STOP, claim_token: "tok-stop" });
  const exitedEvent = exited.events[0];
  expect(exitedEvent).toMatchObject({
    type: "worker.exited",
    task_id: TASK_A,
    outbox_id: OUTBOX_START,
    exit_code: null,
    signal: null,
    reason: "crashed",
    duration_ms: 0,
    detail: "dispatcher lost before completion",
    idem_key: `${OUTBOX_START}:worker.exited`,
  });
  expect(
    validator("events/worker.exited.v1.schema.json")({
      task_id: exitedEvent.task_id,
      outbox_id: exitedEvent.outbox_id,
      exit_code: exitedEvent.exit_code,
      signal: exitedEvent.signal,
      reason: exitedEvent.reason,
      duration_ms: exitedEvent.duration_ms,
      detail: exitedEvent.detail,
    }).ok,
  ).toBe(true);
  const rejected = planStop({
    exception: "r40",
    confirmedGone: true,
    outboxId: OUTBOX_STOP,
    claimToken: "tok-review",
    origOutboxId: OUTBOX_REVIEW,
    taskId: TASK_A,
    targetTaskIds: [TASK_A],
    mode: "final",
    planVersion: 1,
    head: HEAD_40,
  });
  expect(rejected.authorization).toEqual({ outbox_id: OUTBOX_STOP, claim_token: "tok-review" });
  const reviewEvent = rejected.events[0];
  expect(reviewEvent.idem_key).toBe(`${OUTBOX_REVIEW}:review.result`);
  expect(reviewEvent.outbox_id).toBe(OUTBOX_REVIEW);
  expect(
    validator("events/review.rejected.v1.schema.json")({
      task_id: reviewEvent.task_id,
      outbox_id: reviewEvent.outbox_id,
      target_task_ids: reviewEvent.target_task_ids,
      mode: reviewEvent.mode,
      plan_version: reviewEvent.plan_version,
      head: reviewEvent.head,
      checks: reviewEvent.checks,
      failed: reviewEvent.failed,
      outcome: reviewEvent.outcome,
    }).ok,
  ).toBe(true);
});

it("does not spawn again when beginSpawn reports the intent is already registered", async () => {
  const runLaunch = await importOrFail("src/orchestration/application/dispatcher.ts", "runLaunch");
  const spawned: string[] = [];
  const result = await runLaunch({
    view: OPEN_RELEASE,
    async pause() {},
    hit() {},
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      return { ok: true as const, already: true };
    },
    async spawnLauncher() {
      spawned.push("spawn");
    },
    async writeReleaseAuthorized() {
      spawned.push("write");
    },
    async sendRelease() {
      spawned.push("send");
    },
    async appendStarted() {},
  });
  expect(spawned).toEqual([]);
  expect(result.released).toBe(false);
  expect(result.event).toBeUndefined();
});

it("does not write a cancelled exit when cleanup after spawn is unconfirmed", async () => {
  const runLaunch = await importOrFail("src/orchestration/application/dispatcher.ts", "runLaunch");
  const spawned: string[] = [];
  const killed = await runLaunch({
    view: OPEN_RELEASE,
    async pause() {},
    hit() {},
    async assertLive(opts?: { lock?: boolean }) {
      if (opts?.lock) return { live: true, kill_requested: true, goal_terminal: false, stop_requested: false };
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      return { ok: true as const };
    },
    async spawnLauncher() {
      spawned.push("spawn");
    },
    async writeReleaseAuthorized() {
      spawned.push("write");
    },
    async sendRelease() {
      spawned.push("send");
    },
    async appendStarted() {},
    async cleanupLauncher() {
      spawned.push("cleanup");
    },
    confirmGone() {
      return false;
    },
  });
  expect(spawned).toEqual(["spawn", "cleanup"]);
  expect(killed).toEqual({ released: false, cleanup: "unconfirmed", write: false });

  const thrown: string[] = [];
  let released: unknown;
  try {
    released = await runLaunch({
      view: OPEN_RELEASE,
      async pause() {},
      hit() {},
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() {
        return { ok: true as const };
      },
      async spawnLauncher() {
        thrown.push("spawn");
      },
      async writeReleaseAuthorized() {
        thrown.push("write");
      },
      async sendRelease() {
        thrown.push("send");
        throw new Error("release failed");
      },
      async appendStarted() {},
      async cleanupLauncher() {
        thrown.push("cleanup");
      },
      confirmGone() {
        return false;
      },
    });
  } catch {
    released = { threw: true };
  }
  expect(thrown).toEqual(["spawn", "write", "send", "cleanup"]);
  expect(released).toEqual({ released: false, cleanup: "unconfirmed", write: false });
});
