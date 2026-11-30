// C6-TR-09c, C6-TR-10 and C6-TR-12 — frozen launcher and lifecycle scenarios.
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ID } from "../../helpers/builders.js";
import { requireFile } from "../../helpers/repo.js";
import {
  aFixture,
  eventsOfType,
  lifecycle,
  lifecycleCount,
  oneEvent,
  runStart,
} from "../../helpers/c6/exec.js";

const TR09C = "C6-TR-09c writes outside the workspace are refused on macOS";
if (process.platform === "darwin") {
  it(`Scenario: ${TR09C}`, async () => {
    const homeFixture = aFixture({ label: "home" });
    const { ctx, fixture } = await runStart({ mode: "write-boundary", home: join(homeFixture.dir, "home"), postgres: true });
    const output = eventsOfType(ctx, "worker.output").map((event) => event.text).join("\n");
    expect(output).toMatch(/tree.*ok|workspace.*ok/i);
    expect(output.match(/EPERM/g)?.length).toBeGreaterThanOrEqual(2);
    expect(existsSync(join(homeFixture.dir, "home", ".cimedic-sentinel"))).toBe(false);
    expect(existsSync(join(fixture.dataDir, "integration", "sentinel"))).toBe(false);
  }, 60_000);
} else {
  it.todo(`Scenario: ${TR09C}`);
}

const TR10A = "C6-TR-10a every L0 limit and the lifecycle bound hold";
const TR10A_ROWS = [
  { row: "a", mode: "hang", detector: null, detail: null },
  { row: "b", mode: "busy-loop", detector: "resource_cpu", detail: "l0_cpu" },
  { row: "c", mode: "four-busy-children", detector: "resource_cpu", detail: "l0_cpu" },
  { row: "d", mode: "four-memory-children", detector: "resource_memory", detail: "l0_memory" },
  { row: "e", mode: "fork", detector: "resource_pids", detail: "l0_pids" },
  { row: "f", mode: "disk-flood", detector: "resource_disk", detail: "l0_disk" },
  { row: "g", mode: "hang", detector: null, detail: null, killHost: true },
];
for (const variant of TR10A_ROWS) {
  it(`Scenario: ${TR10A} [${variant.row}]`, async () => {
    const { ctx } = await runStart({ ...variant, launcherConfig: { cpu_seconds: 1, rss_mib: 32, pids: 4, disk_mib: 1, workerTimeoutMs: 1000 }, postgres: true });
    const rows = await lifecycle(ID.goal, ID.task);
    const firstExcess = rows.find((row) => row.kind === "resource_exceeded" || row.kind === "signal");
    const gone = rows.filter((row) => row.kind === "exit" && row.source === "supervisor").at(-1);
    if (firstExcess && gone) expect(gone.monotonic_ms - firstExcess.monotonic_ms).toBeLessThanOrEqual(1000);
    if (variant.row === "a") expect(oneEvent(ctx, "worker.exited").reason).toBe("timeout");
    if (variant.detector) {
      expect(oneEvent(ctx, "guard.escalated")).toMatchObject({ level: "terminate", detector: variant.detector, task_id: ID.task });
      expect(oneEvent(ctx, "worker.exited")).toMatchObject({ reason: "crashed", detail: variant.detail });
    }
    if (variant.row === "g") expect(gone).toBeDefined();
  }, 60_000);
}

it("Scenario: C6-TR-10b L0 resource stop carries the guard evidence (PRD-S15e executor part)", async () => {
  const { ctx } = await runStart({ mode: "fork", launcherConfig: { pids: 8 }, completeCommandFailures: 1, postgres: true });
  const completed = ctx.captured.completed;
  const guardIndex = completed.findIndex((event: { type?: string }) => event.type === "guard.escalated");
  const exitIndex = completed.findIndex((event: { type?: string }) => event.type === "worker.exited");
  expect(guardIndex).toBeGreaterThanOrEqual(0);
  expect(exitIndex).toBe(guardIndex + 1);
  expect(eventsOfType(ctx, "guard.escalated")).toHaveLength(1);
  expect(eventsOfType(ctx, "guard.escalated")[0]).toMatchObject({ level: "terminate", detector: "resource_pids", task_id: ID.task, threshold: 8 });
  expect(eventsOfType(ctx, "guard.escalated")[0].observed).toBeGreaterThanOrEqual(9);
  expect(oneEvent(ctx, "worker.exited")).toMatchObject({ reason: "crashed", detail: "l0_pids" });
  expect(ctx.captured.failedCompletions?.every((batch: unknown[]) => batch.length === 0)).toBe(true);
}, 60_000);

it("Scenario: C6-TR-12a overlap probe detects a forced second worker", async () => {
  const launcher = requireFile("src/execution/launcher.js");
  const fixture = aFixture({ label: "overlap" });
  const env = {
    ...process.env,
    NODE_ENV: "test",
    CIMEDIC_DATA_DIR: fixture.dataDir,
    CIMEDIC_TEST_CHAOS: "1",
  };
  const args = [launcher, "--outbox", ID.outbox, "--marker", `cimedic-run-${ID.outbox}`];
  const first = spawn(process.execPath, args, { env, stdio: "ignore" });
  const second = spawn(process.execPath, args, { env, stdio: "ignore" });
  try {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const probe = join(fixture.dataDir, "probe");
    const overlaps = existsSync(probe) ? readdirSync(probe).filter((name) => name.startsWith(`OVERLAP-${ID.task}-`)) : [];
    expect(overlaps.length).toBeGreaterThanOrEqual(1);
    const rows = await lifecycle(ID.goal, ID.task);
    const starts = rows.filter((row) => row.kind === "start");
    const exits = rows.filter((row) => row.kind === "exit");
    expect(starts.length + exits.length).toBeGreaterThanOrEqual(2);
  } finally {
    first.kill("SIGKILL");
    second.kill("SIGKILL");
  }
}, 30_000);

it("Scenario: C6-TR-12b every signal is recorded and readable", async () => {
  const { ctx } = await runStart({ mode: "hang_ignore_term", killAfterStartedMs: 0, postgres: true });
  expect(oneEvent(ctx, "worker.exited").reason).toBe("killed");
  const rows = await lifecycle(ID.goal, ID.task);
  expect(rows.map((row) => `${row.kind}:${row.signal ?? row.source ?? ""}`)).toEqual([
    "notified:", "start:", "signal:SIGTERM", "signal:SIGKILL", "exit:process", "exit:supervisor",
  ]);
  const monotonic = rows.map((row) => row.monotonic_ms);
  expect(monotonic).toEqual([...monotonic].sort((a, b) => a - b));
  const term = rows.find((row) => row.signal === "SIGTERM");
  const kill = rows.find((row) => row.signal === "SIGKILL");
  expect(Math.abs((kill.monotonic_ms - term.monotonic_ms) - 2000)).toBeLessThanOrEqual(500);
  expect(JSON.stringify(rows.find((row) => row.kind === "start").argv)).not.toContain("ANTHROPIC_API_KEY");
  expect(lifecycleCount(rows, "start", ID.outbox, "worker")).toBeLessThanOrEqual(lifecycleCount(rows, "notified", ID.outbox, "worker"));

  const beforeFailedRun = (await lifecycle(ID.goal, ID.task)).length;
  const failed = await runStart({ kind: "fake", executable: join(aFixture({ label: "missing-exe" }).dir, "does-not-exist"), postgres: true });
  const failedRows = (await lifecycle(ID.goal, ID.task)).slice(beforeFailedRun);
  expect(lifecycleCount(failedRows, "notified")).toBe(1);
  expect(lifecycleCount(failedRows, "exec_failed")).toBe(1);
  expect(lifecycleCount(failedRows, "start")).toBe(0);
  expect(oneEvent(failed.ctx, "worker.exited").reason).toBe("crashed");
}, 60_000);
