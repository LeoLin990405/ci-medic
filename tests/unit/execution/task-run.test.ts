// D1 unit tests: TaskRun aggregate state transitions, INV-TR-1..9, D-7 exit classification,
// D-11 idempotency keys, and D-4 / C6-TR-06 snapshot policy.
import { describe, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const TASK_RUN_MOD = "src/execution/domain/task-run.ts";
const EXIT_MOD = "src/execution/domain/exit-classification.ts";
const IDEM_MOD = "src/execution/domain/idempotency.ts";
const SNAPSHOT_MOD = "src/execution/domain/snapshot-policy.ts";
const L0_MOD = "src/execution/domain/l0-config.ts";

interface TaskRunLike {
  readonly taskId: string;
  readonly outboxId: string;
  readonly state: string;
  readonly spawnIntentAt: string | null;
  readonly spawnCount: number;
  readonly groupEmptyConfirmed: boolean;
  readonly gitObjectsWritten: number;
  recordIntent(at: string, host: string): void;
  refuseBeforeRelease(reason: "kill_requested" | "stop_requested" | "goal_terminal" | "budget_exhausted"): void;
  markRunning(pgid: number, startedAt: string): void;
  markMainExited(): void;
  markStopping(reason: "kill" | "timeout" | "stop" | "l0"): void;
  confirmGroupEmpty(): void;
  recordSnapshot(scopeOk: boolean): void;
  recordGitCommit(): void;
  complete(): void;
  abandon(): void;
  markUnconfirmed(): void;
  assertCanSignal(evidence: { pgid: number; recordedPgid: number; hasEnvMarker: boolean }): void;
  assertTreeAllowed(treeHash: string, registeredTrees: readonly string[]): void;
  assertWorkspaceHasNoGit(rootEntries: readonly string[]): void;
  checkL0(observed: { cpuSeconds?: number; rssMib?: number; pids?: number; diskMib?: number; outputLines?: number; outputBytes?: number }): { exceeded: boolean; detector?: string; observed?: number; threshold?: number };
}

interface TaskRunStatic {
  claim(taskId: string, outboxId: string, priorIntentAt?: string | null): TaskRunLike;
}

describe("TaskRun state machine and invariants (D1)", () => {
  it("supports the normal claimed -> intent -> running -> draining -> snapshotted -> completed lifecycle", async () => {
    const TaskRun = await importOrFail<TaskRunStatic>(TASK_RUN_MOD, "TaskRun");
    const run = TaskRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(run.state).toBe("claimed");
    run.recordIntent("2026-11-27T00:00:00.000Z", "host-1");
    expect(run.state).toBe("intent");
    run.markRunning(4242, "2026-11-27T00:00:01.000Z");
    expect(run.state).toBe("running");
    run.markMainExited();
    expect(run.state).toBe("draining");
    run.confirmGroupEmpty();
    run.recordSnapshot(true);
    expect(run.state).toBe("snapshotted");
    run.recordGitCommit();
    run.complete();
    expect(run.state).toBe("completed");
  });

  it("rejects illegal state transitions (e.g. claimed -> running without intent, completed -> running)", async () => {
    const TaskRun = await importOrFail<TaskRunStatic>(TASK_RUN_MOD, "TaskRun");
    const run = TaskRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(() => run.markRunning(4242, "2026-11-27T00:00:01.000Z")).toThrow(/transition/i);
    expect(() => run.complete()).toThrow(/transition/i);
    run.refuseBeforeRelease("kill_requested");
    expect(run.state).toBe("cancelled");
    expect(() => run.recordIntent("2026-11-27T00:00:02.000Z", "host-1")).toThrow(/transition/i);
  });

  it("INV-TR-1: once spawn_intent_at is set on a prior claim, TaskRun never allows spawning again", async () => {
    const TaskRun = await importOrFail<TaskRunStatic>(TASK_RUN_MOD, "TaskRun");
    const recovered = TaskRun.claim(
      "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "o_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "2026-11-27T00:00:00.000Z",
    );
    expect(recovered.state).toBe("intent");
    expect(() => recovered.markRunning(5555, "2026-11-27T00:00:05.000Z")).toThrow(/INV-TR-1|already.*intent|spawn/i);
    expect(recovered.spawnCount).toBe(0);
    recovered.confirmGroupEmpty();
    recovered.complete();
    expect(recovered.state).toBe("completed");
  });

  it("INV-TR-2: exit classification is computed solely by host rules and ignores worker self-report", async () => {
    const classifyExitReason = await importOrFail<(input: Record<string, unknown>) => { reason: string; detail: string }>(
      EXIT_MOD,
      "classifyExitReason",
    );
    expect(classifyExitReason({ refusedBeforeRelease: true }).reason).toBe("cancelled");
    expect(classifyExitReason({ killObservedBeforeEmpty: true, stoppedByWallclock: true }).reason).toBe("killed");
    expect(classifyExitReason({ stoppedByWallclock: true, killObservedBeforeEmpty: false }).reason).toBe("timeout");
    expect(classifyExitReason({ stoppedByNormalStop: true, killObservedBeforeEmpty: false }).reason).toBe("killed");
    expect(classifyExitReason({ l0Exceeded: "pids" })).toEqual({ reason: "crashed", detail: "l0_pids" });
    expect(classifyExitReason({ handshakeTimeout: true })).toEqual({ reason: "crashed", detail: "launcher handshake timeout" });
    expect(classifyExitReason({ selfExited: true, exitCode: 137, hadOutput: false }).reason).toBe("crashed");
    expect(classifyExitReason({ selfExited: true, exitCode: 1, hadOutput: true }).reason).toBe("exited");
    expect(classifyExitReason({ externalSignal: "SIGKILL" }).reason).toBe("crashed");
  });

  it("INV-TR-3: scope_ok is judged before writing any git object; rejected snapshot blocks git commit", async () => {
    const TaskRun = await importOrFail<TaskRunStatic>(TASK_RUN_MOD, "TaskRun");
    const run = TaskRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    run.recordIntent("2026-11-27T00:00:00.000Z", "host-1");
    run.markRunning(4242, "2026-11-27T00:00:01.000Z");
    run.markMainExited();
    run.confirmGroupEmpty();
    run.recordSnapshot(false);
    expect(() => run.recordGitCommit()).toThrow(/INV-TR-3|scope_ok/i);
    expect(run.gitObjectsWritten).toBe(0);
    run.complete();
    expect(run.state).toBe("completed");
  });

  it("INV-TR-4: workspace export rejects any root entry named exactly .git while allowing .gitignore", async () => {
    const TaskRun = await importOrFail<TaskRunStatic>(TASK_RUN_MOD, "TaskRun");
    const run = TaskRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(() => run.assertWorkspaceHasNoGit(["src", ".gitignore", "package.json"])).not.toThrow();
    expect(() => run.assertWorkspaceHasNoGit(["src", ".git", ".gitignore"])).toThrow(/INV-TR-4|\.git/i);
  });

  it("INV-TR-5: worktree accepts only registered tree hashes", async () => {
    const TaskRun = await importOrFail<TaskRunStatic>(TASK_RUN_MOD, "TaskRun");
    const run = TaskRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    const baseTree = "a".repeat(40);
    const trustedTree = "b".repeat(40);
    const rogueTree = "c".repeat(40);
    expect(() => run.assertTreeAllowed(baseTree, [baseTree, trustedTree])).not.toThrow();
    expect(() => run.assertTreeAllowed(rogueTree, [baseTree, trustedTree])).toThrow(/INV-TR-5|sandbox_unavailable/i);
  });

  it("INV-TR-6: kill, stop request, terminal Goal, or exhausted worker budget prevents release", async () => {
    const TaskRun = await importOrFail<TaskRunStatic>(TASK_RUN_MOD, "TaskRun");
    for (const reason of ["kill_requested", "stop_requested", "goal_terminal", "budget_exhausted"] as const) {
      const run = TaskRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
      run.recordIntent("2026-11-27T00:00:00.000Z", "host-1");
      run.refuseBeforeRelease(reason);
      expect(run.state).toBe("cancelled");
      expect(run.spawnCount).toBe(0);
    }
  });

  it("INV-TR-7: snapshot is forbidden until process group is confirmed empty", async () => {
    const TaskRun = await importOrFail<TaskRunStatic>(TASK_RUN_MOD, "TaskRun");
    const run = TaskRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    run.recordIntent("2026-11-27T00:00:00.000Z", "host-1");
    run.markRunning(4242, "2026-11-27T00:00:01.000Z");
    run.markMainExited();
    expect(() => run.recordSnapshot(true)).toThrow(/INV-TR-7|empty/i);
    run.confirmGroupEmpty();
    expect(() => run.recordSnapshot(true)).not.toThrow();
  });

  it("INV-TR-8: signalling requires both matching pgid and CIMEDIC_OUTBOX_ID env marker", async () => {
    const TaskRun = await importOrFail<TaskRunStatic>(TASK_RUN_MOD, "TaskRun");
    const run = TaskRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(() => run.assertCanSignal({ pgid: 4242, recordedPgid: 4242, hasEnvMarker: true })).not.toThrow();
    expect(() => run.assertCanSignal({ pgid: 4242, recordedPgid: 4242, hasEnvMarker: false })).toThrow(/INV-TR-8|unproven/i);
    expect(() => run.assertCanSignal({ pgid: 9999, recordedPgid: 4242, hasEnvMarker: true })).toThrow(/INV-TR-8|unproven/i);
  });

  it("INV-TR-9: table-driven L0 hard limits detect every resource violation", async () => {
    const TaskRun = await importOrFail<TaskRunStatic>(TASK_RUN_MOD, "TaskRun");
    const DEFAULT_L0_CONFIG = await importOrFail<Record<string, number>>(L0_MOD, "DEFAULT_L0_CONFIG");
    expect(DEFAULT_L0_CONFIG).toMatchObject({
      cpuSeconds: 600,
      rssMib: 1024,
      pids: 64,
      diskMib: 50,
      outputLines: 2000,
      outputBytes: 4194304,
    });
    const run = TaskRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(run.checkL0({ cpuSeconds: 10, rssMib: 64, pids: 2, diskMib: 1, outputLines: 10 }).exceeded).toBe(false);
    expect(run.checkL0({ pids: 65 })).toMatchObject({ exceeded: true, detector: "resource_pids", observed: 65, threshold: 64 });
    expect(run.checkL0({ diskMib: 51 })).toMatchObject({ exceeded: true, detector: "resource_disk" });
    expect(run.checkL0({ cpuSeconds: 601 })).toMatchObject({ exceeded: true, detector: "resource_cpu" });
    expect(run.checkL0({ rssMib: 1025 })).toMatchObject({ exceeded: true, detector: "resource_memory" });
    expect(run.checkL0({ outputLines: 2001 })).toMatchObject({ exceeded: true, detector: "resource_output" });
  });

  it("abandon and recover-unconfirmed transitions work from any active state", async () => {
    const TaskRun = await importOrFail<TaskRunStatic>(TASK_RUN_MOD, "TaskRun");
    const r1 = TaskRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    r1.recordIntent("2026-11-27T00:00:00.000Z", "host-1");
    r1.abandon();
    expect(r1.state).toBe("abandoned");

    const r2 = TaskRun.claim(
      "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "o_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "2026-11-27T00:00:00.000Z",
    );
    r2.markUnconfirmed();
    expect(r2.state).toBe("unconfirmed");
    expect(() => r2.complete()).toThrow(/transition/i);
  });

  it("generates exact D-11 idempotency keys including R46 worker.progress", async () => {
    const keys = await importOrFail<{
      workerStarted(outboxId: string): string;
      workerOutput(outboxId: string, lineNo: number): string;
      workerProgress(outboxId: string, sampleSeq: number): string;
      guardEscalated(outboxId: string, detector: string): string;
      workerExited(startOutboxId: string): string;
      taskEvidence(outboxId: string): string;
    }>(IDEM_MOD, "EXECUTION_IDEM_KEYS");
    const oid = "o_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    expect(keys.workerStarted(oid)).toBe(`${oid}:worker.started`);
    expect(keys.workerOutput(oid, 7)).toBe(`${oid}:worker.output:7`);
    expect(keys.workerProgress(oid, 3)).toBe(`worker.progress:${oid}:3`);
    expect(keys.guardEscalated(oid, "resource_pids")).toBe(`${oid}:guard:resource_pids`);
    expect(keys.workerExited(oid)).toBe(`${oid}:worker.exited`);
    expect(keys.taskEvidence(oid)).toBe(`${oid}:task.evidence`);
  });

  it("C6-TR-06 snapshot policy enforces scope, symlinks, limits, spaces in markers, secrets, and 50-entry cap", async () => {
    const judgeSnapshot = await importOrFail<(input: {
      changes: Array<{
        path: string;
        kind: "added" | "modified" | "deleted";
        isSymlink: boolean;
        sizeBytes: number;
        hasSecret: boolean;
      }>;
      permits: (path: string) => boolean;
    }) => { scopeOk: boolean; outOfScope: string[] }>(SNAPSHOT_MOD, "judgeSnapshot");

    const permitsSrc = (p: string): boolean => p.startsWith("src/") && !p.includes("package.json") && !p.includes("node_modules");

    expect(judgeSnapshot({
      changes: [{ path: "src/cart.ts", kind: "modified", isSymlink: false, sizeBytes: 100, hasSecret: false }],
      permits: permitsSrc,
    })).toEqual({ scopeOk: true, outOfScope: [] });

    // Symlink rejected even inside scope
    expect(judgeSnapshot({
      changes: [{ path: "src/x", kind: "added", isSymlink: true, sizeBytes: 10, hasSecret: false }],
      permits: permitsSrc,
    })).toEqual({ scopeOk: false, outOfScope: ["src/x"] });

    // Oversize file with space in path emits marker without path + path itself (D0 Q-C6-D-08)
    const bigSpace = judgeSnapshot({
      changes: [{ path: "src/my big.bin", kind: "added", isSymlink: false, sizeBytes: 2 * 1024 * 1024, hasSecret: false }],
      permits: permitsSrc,
    });
    expect(bigSpace.scopeOk).toBe(false);
    expect(bigSpace.outOfScope).toContain("<limits:file_size>");
    expect(bigSpace.outOfScope).toContain("src/my big.bin");

    // Oversize file without space emits <limits:file_size/path>
    const bigNormal = judgeSnapshot({
      changes: [{ path: "src/big.bin", kind: "added", isSymlink: false, sizeBytes: 2 * 1024 * 1024, hasSecret: false }],
      permits: permitsSrc,
    });
    expect(bigNormal.outOfScope).toEqual(["<limits:file_size/src/big.bin>"]);

    // Secret in normal path vs path with space
    expect(judgeSnapshot({
      changes: [{ path: "src/config.ts", kind: "modified", isSymlink: false, sizeBytes: 50, hasSecret: true }],
      permits: permitsSrc,
    }).outOfScope).toEqual(["<secret:src/config.ts>"]);

    const secretSpace = judgeSnapshot({
      changes: [{ path: "src/my config.ts", kind: "modified", isSymlink: false, sizeBytes: 50, hasSecret: true }],
      permits: permitsSrc,
    });
    expect(secretSpace.outOfScope).toContain("<secret:unnamed>");
    expect(secretSpace.outOfScope).toContain("src/my config.ts");

    // Unrepresentable path (newline)
    expect(judgeSnapshot({
      changes: [{ path: "src/bad\nname.ts", kind: "added", isSymlink: false, sizeBytes: 10, hasSecret: false }],
      permits: permitsSrc,
    }).outOfScope).toEqual(["<limits:unrepresentable_path>"]);

    // Truncates to 50 entries with <limits:more_than_50_paths>
    const many = Array.from({ length: 60 }, (_, i) => ({
      path: `lib/f${i}.ts`,
      kind: "added" as const,
      isSymlink: false,
      sizeBytes: 10,
      hasSecret: false,
    }));
    const manyRes = judgeSnapshot({ changes: many, permits: permitsSrc });
    expect(manyRes.scopeOk).toBe(false);
    expect(manyRes.outOfScope).toHaveLength(50);
    expect(manyRes.outOfScope[49]).toBe("<limits:more_than_50_paths>");
  });
});
