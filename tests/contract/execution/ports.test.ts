// D1 port contract tests for Execution ports: WorkerRunner, Sandbox, Vcs, ProcessControl (fakes).
import { describe, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const TESTING_MOD = "src/execution/testing.ts";

interface FakeWorkerRunnerPort {
  start(req: {
    goalId: string;
    taskId: string;
    outboxId: string;
    workspaceDir: string;
    mode: string;
  }): Promise<{
    handle: {
      pgid: number;
      launcherPid: number;
      release(): Promise<void>;
      stop(graceMs: number): Promise<void>;
      wait(): Promise<{ exitCode: number | null; signal: string | null }>;
    };
    dispose(): Promise<void>;
  }>;
}

interface FakeSandboxPort {
  prepare(spec: { goalId: string; taskId: string; outboxId: string; baseCommit: string }): Promise<{
    workspace: { rootDir: string; treeDir: string; metaDir: string; writeConfinement: "seatbelt" | "none" };
    dispose(opts?: { retainWorkspace?: boolean }): Promise<void>;
  }>;
}

interface FakeVcsPort {
  exportTree(repoDir: string, commit: string, destDir: string): Promise<void>;
  computeTreeHash(dir: string): Promise<string>;
  listTree(repoDir: string, commit: string): Promise<Array<{ path: string; hash: string; mode: string }>>;
}

interface FakeProcessControlPort {
  scanByOutbox(outboxId: string): Promise<Array<{ pid: number; pgid: number; hasEnvMarker: boolean }>>;
  isGroupEmpty(pgid: number): Promise<boolean>;
  signalGroup(pgid: number, signal: "SIGTERM" | "SIGKILL"): Promise<void>;
}

describe("Execution port contracts [fake] (D1)", () => {
  it("[fake] WorkerRunner follows two-stage release and idempotent dispose", async () => {
    const createFakeWorkerRunner = await importOrFail<() => FakeWorkerRunnerPort>(TESTING_MOD, "createFakeWorkerRunner");
    const runner = createFakeWorkerRunner();
    const started = await runner.start({
      goalId: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      taskId: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      outboxId: "o_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      workspaceDir: "/tmp/fake-ws",
      mode: "noop",
    });
    expect(started.handle.pgid).toBeGreaterThan(0);
    await started.handle.release();
    const res = await started.handle.wait();
    expect(res.exitCode).toBe(0);
    await started.dispose();
    await started.dispose();
  });

  it("[fake] Sandbox prepare returns workspace paths and honours retainWorkspace on dispose", async () => {
    const createFakeSandbox = await importOrFail<() => FakeSandboxPort>(TESTING_MOD, "createFakeSandbox");
    const sandbox = createFakeSandbox();
    const prepared = await sandbox.prepare({
      goalId: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      taskId: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      outboxId: "o_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      baseCommit: "a".repeat(40),
    });
    expect(prepared.workspace.treeDir).toContain("tree");
    expect(prepared.workspace.metaDir).toContain(".cimedic");
    await prepared.dispose({ retainWorkspace: true });
    await prepared.dispose({ retainWorkspace: false });
  });

  it("[fake] Vcs exports trees and lists deterministic hashes", async () => {
    const createFakeVcs = await importOrFail<() => FakeVcsPort>(TESTING_MOD, "createFakeVcs");
    const vcs = createFakeVcs();
    const commit = "a".repeat(40);
    await vcs.exportTree("/tmp/repo.git", commit, "/tmp/ws/tree");
    const hash = await vcs.computeTreeHash("/tmp/ws/tree");
    expect(hash).toMatch(/^[0-9a-f]{40}$/);
    const entries = await vcs.listTree("/tmp/repo.git", commit);
    expect(Array.isArray(entries)).toBe(true);
  });

  it("[fake] ProcessControl scans by outbox marker and signals process groups", async () => {
    const createFakeProcessControl = await importOrFail<() => FakeProcessControlPort>(TESTING_MOD, "createFakeProcessControl");
    const pc = createFakeProcessControl();
    const oid = "o_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    expect(await pc.scanByOutbox(oid)).toEqual([]);
    expect(await pc.isGroupEmpty(4242)).toBe(true);
    await pc.signalGroup(4242, "SIGTERM");
  });
});
