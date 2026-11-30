// D3 unit tests: process lifecycle recorder (C6-TR-12, design D-8, C8 U4-23, R-C7r4b2-03).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const LIFECYCLE_MOD = "src/execution/adapters/lifecycle/recorder.ts";

interface LifecycleRow {
  kind: "start" | "signal" | "exit" | "refused";
  role: "worker" | "review" | "precheck";
  goal_id: string | null;
  task_id: string | null;
  outbox_id: string | null;
  pgid: number | null;
  argv?: string[];
  signal?: string | null;
  source: "supervisor" | "process";
  exit_code?: number | null;
  reason?: string;
  monotonic_ms: number;
  wall_ts: string;
}

type AppendFn = (
  dataDir: string,
  row: LifecycleRow,
  options?: { precheckKey?: string; knownSecrets?: readonly string[] },
) => void;

type ReadFn = (
  dataDir: string,
  goalId: string,
  opts?: { task_id?: string },
) => LifecycleRow[];

type ReadPrecheckFn = (dataDir: string, precheckKey: string) => LifecycleRow[];

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cimedic-d3-life-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Process lifecycle recorder (D3)", () => {
  it("appends and reads goal lifecycle events in order with task_id filtering", async () => {
    const appendLifecycleEvent = await importOrFail<AppendFn>(LIFECYCLE_MOD, "appendLifecycleEvent");
    const readLifecycleFromDir = await importOrFail<ReadFn>(LIFECYCLE_MOD, "readLifecycleFromDir");
    const dataDir = makeTmpDir();
    const goalId = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

    appendLifecycleEvent(dataDir, {
      kind: "start",
      role: "worker",
      goal_id: goalId,
      task_id: "t_1",
      outbox_id: "cmd_1",
      pgid: 1001,
      argv: ["node", "mock-worker.js"],
      source: "supervisor",
      monotonic_ms: 100,
      wall_ts: "2026-11-27T00:00:00.100Z",
    });
    appendLifecycleEvent(dataDir, {
      kind: "signal",
      role: "worker",
      goal_id: goalId,
      task_id: "t_1",
      outbox_id: "cmd_1",
      pgid: 1001,
      signal: "SIGTERM",
      source: "supervisor",
      monotonic_ms: 200,
      wall_ts: "2026-11-27T00:00:00.200Z",
    });
    appendLifecycleEvent(dataDir, {
      kind: "start",
      role: "review",
      goal_id: goalId,
      task_id: "t_2",
      outbox_id: "cmd_2",
      pgid: 2002,
      argv: ["node", "--test"],
      source: "supervisor",
      monotonic_ms: 300,
      wall_ts: "2026-11-27T00:00:00.300Z",
    });

    const all = readLifecycleFromDir(dataDir, goalId);
    expect(all).toHaveLength(3);
    expect(all.map((r) => r.kind)).toEqual(["start", "signal", "start"]);

    const onlyT1 = readLifecycleFromDir(dataDir, goalId, { task_id: "t_1" });
    expect(onlyT1).toHaveLength(2);
    expect(onlyT1.every((r) => r.task_id === "t_1")).toBe(true);
  });

  it("redacts known secrets and pattern secrets in start argv before writing jsonl", async () => {
    const appendLifecycleEvent = await importOrFail<AppendFn>(LIFECYCLE_MOD, "appendLifecycleEvent");
    const readLifecycleFromDir = await importOrFail<ReadFn>(LIFECYCLE_MOD, "readLifecycleFromDir");
    const dataDir = makeTmpDir();
    const goalId = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const fakeKey = "sk-ant-api03-" + "A".repeat(40);
    const knownVal = "super-secret-token-value-9999";

    appendLifecycleEvent(
      dataDir,
      {
        kind: "start",
        role: "worker",
        goal_id: goalId,
        task_id: "t_1",
        outbox_id: "cmd_1",
        pgid: 1001,
        argv: ["node", "--token", fakeKey, "--other", knownVal],
        source: "supervisor",
        monotonic_ms: 10,
        wall_ts: "2026-11-27T00:00:00.010Z",
      },
      { knownSecrets: [knownVal] },
    );

    const raw = fs.readFileSync(path.join(dataDir, "lifecycle", `${goalId}.jsonl`), "utf8");
    expect(raw).not.toContain(fakeKey);
    expect(raw).not.toContain(knownVal);
    expect(raw).toContain("[REDACTED:");

    const rows = readLifecycleFromDir(dataDir, goalId);
    expect(rows[0]?.argv?.[2]).toContain("[REDACTED:");
  });

  it("supports role: precheck with null goal_id, task_id, outbox_id in precheck-<key>.jsonl", async () => {
    const appendLifecycleEvent = await importOrFail<AppendFn>(LIFECYCLE_MOD, "appendLifecycleEvent");
    const readPrecheckLifecycle = await importOrFail<ReadPrecheckFn>(LIFECYCLE_MOD, "readPrecheckLifecycle");
    const dataDir = makeTmpDir();

    appendLifecycleEvent(
      dataDir,
      {
        kind: "start",
        role: "precheck",
        goal_id: null,
        task_id: null,
        outbox_id: null,
        pgid: 4444,
        argv: ["node", "--test"],
        source: "supervisor",
        monotonic_ms: 50,
        wall_ts: "2026-11-27T00:00:00.050Z",
      },
      { precheckKey: "run-42" },
    );

    const filePath = path.join(dataDir, "lifecycle", "precheck-run-42.jsonl");
    expect(fs.existsSync(filePath)).toBe(true);
    const rows = readPrecheckLifecycle(dataDir, "run-42");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.role).toBe("precheck");
    expect(rows[0]?.goal_id).toBeNull();
    expect(rows[0]?.task_id).toBeNull();
    expect(rows[0]?.outbox_id).toBeNull();
  });

  it("returns empty array when lifecycle file does not exist", async () => {
    const readLifecycleFromDir = await importOrFail<ReadFn>(LIFECYCLE_MOD, "readLifecycleFromDir");
    const dataDir = makeTmpDir();
    expect(readLifecycleFromDir(dataDir, "g_nonexistent")).toEqual([]);
  });
});
