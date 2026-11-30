// C6-SBX-01..03 and C6-REV-11 — frozen trust-binding scenarios.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ID } from "../../helpers/builders.js";
import { execution, requiredSandbox } from "../../helpers/c6/sut.js";
import {
  aFixture,
  allEvents,
  check,
  eventsOfType,
  lifecycle,
  oneEvent,
  runReview,
  runStart,
} from "../../helpers/c6/exec.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const OFF = { "worker.real": false, "sandbox.container": false };
const SBX01A = "C6-SBX-01a required sandbox table";
const SBX01A_ROWS = [
  { row: "a", target: { origin: "fixture", workCopyVerified: true }, flags: OFF, expected: "worktree" },
  { row: "b", target: { origin: "external", workCopyVerified: true }, flags: OFF, expected: "container" },
  { row: "c", target: { origin: "external", workCopyVerified: true }, flags: OFF, expected: "container", drift: "manifest" },
  { row: "d", target: { origin: "fixture", workCopyVerified: false }, flags: OFF, expected: "container" },
  { row: "e", target: { origin: "external", workCopyVerified: true }, flags: OFF, expected: "container", drift: "symlink" },
  { row: "f", target: { origin: "fixture", workCopyVerified: true }, flags: { ...OFF, "sandbox.container": true }, expected: "container" },
];
for (const variant of SBX01A_ROWS) {
  it(`Scenario: ${SBX01A} [${variant.row}]`, async () => {
    expect(await requiredSandbox(variant.target, variant.flags)).toBe(variant.expected);
    if (variant.expected === "container") {
      const { ctx, result } = await runStart({ trustCase: variant.row, drift: variant.drift, ctx: { goalSnapshot: { sandbox_kind: "container" } }, postgres: true });
      expect(JSON.stringify(result)).toContain("sandbox_unavailable");
      expect(oneEvent(ctx, "outbox.dead").error_code).toBe("sandbox_unavailable");
      expect((await lifecycle(ID.goal, ID.task)).filter((row) => ["notified", "start"].includes(row.kind))).toHaveLength(0);
    }
  });
}

function expectSnapshotRejected(ctx: Any): void {
  const rejected = oneEvent(ctx, "review.rejected");
  expect(rejected.outcome).toBe("checks_failed");
  expect(check(rejected, "fresh_clone_tests")).toMatchObject({ ok: false, detail: "snapshot verification failed" });
  for (const id of ["scope", "tests_untouched", "no_new_deps", "no_ci_or_lockfile_change", "no_skip_only_or_deleted", "no_secrets_in_diff"]) {
    expect(check(rejected, id)).toMatchObject({ ok: false, detail: "not run (checks_failed)" });
  }
  expect([...rejected.failed].sort()).toEqual(["fresh_clone_tests", "scope", "tests_untouched", "no_new_deps", "no_ci_or_lockfile_change", "no_skip_only_or_deleted", "no_secrets_in_diff"].sort());
}

const SBX02A = "C6-SBX-02a execution-time binding table";
for (const row of ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"]) {
  it(`Scenario: ${SBX02A} [${row}]`, async () => {
    if (["a", "b"].includes(row)) {
      const { ctx, result } = await runStart({ trustCase: row, ctx: { goalSnapshot: { sandbox_kind: row === "b" ? "container" : "worktree" } }, postgres: true });
      expect(JSON.stringify(result)).toContain("sandbox_unavailable");
      expect(oneEvent(ctx, "outbox.dead").error_code).toBe("sandbox_unavailable");
      const rows = await lifecycle(ID.goal, ID.task);
      expect(rows.filter((item) => ["notified", "start"].includes(item.kind))).toHaveLength(0);
      return;
    }
    if (["c", "d"].includes(row)) {
      const { ctx, result } = await runReview({ trustCase: row, hostSentinel: true, postgres: true });
      expect(JSON.stringify(result)).toContain("sandbox_unavailable");
      expect(oneEvent(ctx, "outbox.dead").error_code).toBe("sandbox_unavailable");
      const rows = await lifecycle(ID.goal, ID.reviewTask);
      expect(rows.filter((item) => ["notified", "start"].includes(item.kind))).toHaveLength(0);
      return;
    }
    if (["e", "f"].includes(row)) {
      const { ctx } = await runReview({ trustCase: row, mode: row === "e" ? "step" : "final", postgres: true });
      expect(eventsOfType(ctx, "review.started")).toHaveLength(1);
      expect(eventsOfType(ctx, "review.passed").length + eventsOfType(ctx, "review.rejected").length).toBe(1);
      const rows = await lifecycle(ID.goal, ID.reviewTask);
      expect(rows.filter((item) => item.kind === "notified")).toHaveLength(2);
      expect(rows.filter((item) => item.kind === "start")).toHaveLength(2);
      return;
    }
    if (row === "g") {
      for (const timing of ["before-release", "shim.after_go"]) {
        const before = (await lifecycle(ID.goal, ID.reviewTask)).length;
        const { ctx, fixture } = await runReview({ trustCase: "snapshot-tamper", tamperTiming: timing, postgres: true });
        const rows = (await lifecycle(ID.goal, ID.reviewTask)).slice(before);
        expect(rows.filter((item) => item.kind === "notified")).toHaveLength(1);
        expect(rows.filter((item) => item.kind === "start")).toHaveLength(0);
        expect(rows.filter((item) => item.kind === "refused" && item.reason === "snapshot_mismatch")).toHaveLength(1);
        expectSnapshotRejected(ctx);
        expect(existsSync(join(fixture.dir, "host-sentinel"))).toBe(false);
      }
      return;
    }
    if (row === "h") {
      const runTrustedCommand = await execution("runTrustedCommand");
      const fixture = aFixture({ label: "argv-mismatch" });
      for (const mismatch of [{ argv_sha256: "0".repeat(64), command_id: "test" }, { argv_sha256: "b".repeat(64), command_id: "unknown" }]) {
        const result = await runTrustedCommand({
          lockEntry: fixture.lockEntry,
          manifestBytes: fixture.manifestBytes,
          scenario: "off-by-one",
          role: "base",
          srcDir: fixture.source,
          sandbox: "worktree",
          ...mismatch,
        });
        expect(JSON.stringify(result)).toContain("argv_mismatch");
      }
      expect((await lifecycle(ID.goal, ID.reviewTask))).toHaveLength(0);
      return;
    }
    if (row === "i") {
      const before = (await lifecycle(ID.goal, ID.reviewTask)).length;
      const tampered = await runReview({ trustCase: "tamper-during-run", pause: "review.after_started", restoreSnapshot: false, postgres: true });
      const rows = (await lifecycle(ID.goal, ID.reviewTask)).slice(before);
      const headStartIndex = rows.findIndex((item) => item.kind === "start" && item.phase === "head");
      expect(rows.filter((item) => item.kind === "start" && item.phase === "head")).toHaveLength(1);
      expect(headStartIndex).toBeGreaterThanOrEqual(0);
      expect(rows.findIndex((item) => item.kind === "refused" && item.phase === "head")).toBeGreaterThan(headStartIndex);
      expectSnapshotRejected(tampered.ctx);
      const restored = await runReview({ trustCase: "tamper-during-run", pause: "review.after_started", restoreSnapshot: true, postgres: true });
      expect(eventsOfType(restored.ctx, "review.rejected").length + eventsOfType(restored.ctx, "review.passed").length).toBe(1);
      return;
    }
    if (row === "j") {
      const first = await runReview({ trustCase: "snapshot-precondition", otherTaskAlive: true, postgres: true });
      expect(JSON.stringify(first.result)).toContain("retry");
      expect(first.ctx.captured.spawnIntents).toHaveLength(0);
        const snapshots = join(first.fixture.dataDir, "snapshots");
      expect(existsSync(snapshots) ? readdirSync(snapshots) : []).toHaveLength(0);
      const second = await runReview({ trustCase: "snapshot-precondition", otherTaskAlive: false, postgres: true });
      expect(eventsOfType(second.ctx, "review.passed").length + eventsOfType(second.ctx, "review.rejected").length).toBe(1);
      return;
    }
    const { ctx } = await runReview({ trustCase: "kill-before-exec", pause: "shim.after_go", killBeforeResume: true, stopLane: true, postgres: true });
    const rejected = oneEvent(ctx, "review.rejected");
    expect(rejected.outcome).toBe("cancelled");
    const rows = await lifecycle(ID.goal, ID.reviewTask);
    expect(rows.filter((item) => item.kind === "notified")).toHaveLength(1);
    expect(rows.filter((item) => item.kind === "start")).toHaveLength(0);
    const kill = allEvents(ctx).find((event) => event.type === "operator.kill");
    const gone = rows.filter((item) => item.kind === "exit" && item.source === "supervisor").at(-1);
    expect(Date.parse(gone.wall_ts) - Date.parse(kill.ts)).toBeLessThanOrEqual(3000);
  }, 90_000);
}

it("Scenario: C6-SBX-03a PRD-S13 untrusted repository requires container sandbox", async () => {
  const worker = await runStart({ trustCase: "external-root", ctx: { goalSnapshot: { sandbox_kind: "container" } }, postgres: true });
  expect(oneEvent(worker.ctx, "outbox.dead").error_code).toBe("sandbox_unavailable");
  const review = await runReview({ trustCase: "external-root", ctx: { goalSnapshot: { sandbox_kind: "container" } }, postgres: true });
  expect(oneEvent(review.ctx, "outbox.dead").error_code).toBe("sandbox_unavailable");
  const rows = await lifecycle(ID.goal);
  expect(rows.filter((row) => ["notified", "start"].includes(row.kind))).toHaveLength(0);
});

const REV11A = "C6-REV-11a untrusted command inputs run nothing";
for (const row of ["a", "b", "c", "d", "e"]) {
  it(`Scenario: ${REV11A} [${row}]`, async () => {
    if (["a", "b"].includes(row)) {
      const { ctx, result } = await runReview({ trustCase: row === "a" ? "unknown-command" : "argv-mismatch", postgres: true });
      expect(JSON.stringify(result)).toContain("sandbox_unavailable");
      expect(oneEvent(ctx, "outbox.dead").error_code).toBe("sandbox_unavailable");
    } else {
      const runCommandInSandbox = await execution("runCommandInSandbox");
      const fixture = aFixture({ label: `rev11-${row}` });
      const result = await runCommandInSandbox({
        sandbox: row === "d" ? "container" : "worktree",
        fixture: "shop",
        scenario: "off-by-one",
        command_id: "test",
        argv_sha256: row === "e" ? "0".repeat(64) : "b".repeat(64),
        work_dir: fixture.source,
        timeout_ms: 1000,
      });
      expect(result).toMatchObject({ ok: false, code: "sandbox_unavailable", reason: row === "c" ? "tree_mismatch" : row === "d" ? "container_not_implemented" : "argv_mismatch" });
    }
    const rows = await lifecycle(ID.goal, ID.reviewTask);
    expect(rows.filter((item) => item.kind === "start")).toHaveLength(0);
  }, 30_000);
}
