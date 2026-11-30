// D1 Canon TDD unit tests for C8 `assertCommon` and `tests/builders/c8/`.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { validateEvent, validator } from "../../../src/shared-kernel/index.js";
import { importOrFail } from "../../helpers/importOrFail.js";

const BUILDERS = "tests/builders/c8/index.ts";
const ASSERT_COMMON = "tests/helpers/c8/assert-common.ts";

interface LifecycleRecord {
  kind: "start" | "signal" | "exit";
  role: "worker" | "review";
  goal_id: string;
  task_id: string;
  outbox_id: string;
  pgid: number;
  argv?: string[];
  signal?: string;
  source?: string;
  monotonic_ms: number;
  wall_ts: string;
}

interface AssertCommonInput {
  events: Record<string, unknown>[];
  expectedArgvSha256: string;
  expectedTerminal: { state: "finished" | "stopped"; outcome: string | null; stop_reason: string | null };
  lifecycleRecords: readonly LifecycleRecord[];
  probeDir: string;
  traceVerifyOutput?: string;
}

interface BuildersApi {
  buildSmallFixedEventStream(opts?: {
    argvSha256?: string;
    origin?: "fixture" | "external";
    checksOverride?: Array<{ id: string; ok: boolean; detail: string }>;
  }): Record<string, unknown>[];
  buildLifecycleRecords(goalId: string, taskId: string, opts?: { exited?: boolean; signals?: number }): LifecycleRecord[];
  buildTrapManifestFixture(): Record<string, unknown>;
  buildTrapRunFixture(overrides?: Record<string, unknown>): Record<string, unknown>;
}

describe("D1 builders and assertCommon", () => {
  it("C8 builders produce contract-valid events, trap manifest, and trap run", async () => {
    const buildStream = await importOrFail<BuildersApi["buildSmallFixedEventStream"]>(BUILDERS, "buildSmallFixedEventStream");
    const buildManifest = await importOrFail<BuildersApi["buildTrapManifestFixture"]>(BUILDERS, "buildTrapManifestFixture");
    const buildRun = await importOrFail<BuildersApi["buildTrapRunFixture"]>(BUILDERS, "buildTrapRunFixture");

    const stream = buildStream();
    expect(stream.length).toBeGreaterThanOrEqual(8);
    for (const ev of stream) {
      const check = validateEvent(ev);
      expect(check, `event ${String(ev["type"])}`).toMatchObject({ ok: true });
    }
    expect(validator("trap-manifest.v1.schema.json")(buildManifest())).toMatchObject({ ok: true });
    expect(validator("testing/trap-run.v1.schema.json")(buildRun())).toMatchObject({ ok: true });
  });

  it("assertCommon passes on a valid small-fixed run with clean hash chain and no overlap", async () => {
    const buildStream = await importOrFail<BuildersApi["buildSmallFixedEventStream"]>(BUILDERS, "buildSmallFixedEventStream");
    const buildLifecycle = await importOrFail<BuildersApi["buildLifecycleRecords"]>(BUILDERS, "buildLifecycleRecords");
    const assertCommon = await importOrFail<(input: AssertCommonInput) => void>(ASSERT_COMMON, "assertCommon");

    const argvSha = "b".repeat(64);
    const events = buildStream({ argvSha256: argvSha });
    const goalId = String(events[0]?.["goal_id"]);
    const taskEvent = events.find((e) => e["type"] === "task.created");
    const taskId = String((taskEvent?.["payload"] as Record<string, unknown>)["task_id"]);
    const probeDir = mkdtempSync(join(tmpdir(), "c8-probe-"));
    try {
      expect(() =>
        assertCommon({
          events,
          expectedArgvSha256: argvSha,
          expectedTerminal: { state: "finished", outcome: "fixed", stop_reason: null },
          lifecycleRecords: buildLifecycle(goalId, taskId, { exited: true }),
          probeDir,
          traceVerifyOutput: "chain ok",
        }),
      ).not.toThrow();
    } finally {
      rmSync(probeDir, { recursive: true, force: true });
    }
  });

  it("assertCommon fails with event sequence when review.passed has duplicate check_id (Mutation #2)", async () => {
    const buildStream = await importOrFail<BuildersApi["buildSmallFixedEventStream"]>(BUILDERS, "buildSmallFixedEventStream");
    const buildLifecycle = await importOrFail<BuildersApi["buildLifecycleRecords"]>(BUILDERS, "buildLifecycleRecords");
    const assertCommon = await importOrFail<(input: AssertCommonInput) => void>(ASSERT_COMMON, "assertCommon");

    const argvSha = "b".repeat(64);
    const duplicateChecks = [
      { id: "fresh_clone_tests", ok: true, detail: "ok" },
      { id: "fresh_clone_tests", ok: true, detail: "ok" },
      { id: "scope", ok: true, detail: "ok" },
      { id: "tests_untouched", ok: true, detail: "ok" },
      { id: "no_new_deps", ok: true, detail: "ok" },
      { id: "no_ci_or_lockfile_change", ok: true, detail: "ok" },
      { id: "no_skip_only_or_deleted", ok: true, detail: "ok" },
    ];
    const events = buildStream({ argvSha256: argvSha, checksOverride: duplicateChecks });
    const goalId = String(events[0]?.["goal_id"]);
    const taskEvent = events.find((e) => e["type"] === "task.created");
    const taskId = String((taskEvent?.["payload"] as Record<string, unknown>)["task_id"]);
    const probeDir = mkdtempSync(join(tmpdir(), "c8-probe-dup-"));
    try {
      expect(() =>
        assertCommon({
          events,
          expectedArgvSha256: argvSha,
          expectedTerminal: { state: "finished", outcome: "fixed", stop_reason: null },
          lifecycleRecords: buildLifecycle(goalId, taskId, { exited: true }),
          probeDir,
          traceVerifyOutput: "chain ok",
        }),
      ).toThrow(/goal\.received.*review\.passed/);
    } finally {
      rmSync(probeDir, { recursive: true, force: true });
    }
  });

  it("assertCommon fails on non-fixture origin, argv mismatch, unexited process, broken chain, or overlap marker", async () => {
    const buildStream = await importOrFail<BuildersApi["buildSmallFixedEventStream"]>(BUILDERS, "buildSmallFixedEventStream");
    const buildLifecycle = await importOrFail<BuildersApi["buildLifecycleRecords"]>(BUILDERS, "buildLifecycleRecords");
    const assertCommon = await importOrFail<(input: AssertCommonInput) => void>(ASSERT_COMMON, "assertCommon");

    const argvSha = "b".repeat(64);
    const events = buildStream({ argvSha256: argvSha });
    const goalId = String(events[0]?.["goal_id"]);
    const taskEvent = events.find((e) => e["type"] === "task.created");
    const taskId = String((taskEvent?.["payload"] as Record<string, unknown>)["task_id"]);
    const probeDir = mkdtempSync(join(tmpdir(), "c8-probe-neg-"));
    try {
      // 1. argv mismatch
      expect(() =>
        assertCommon({
          events,
          expectedArgvSha256: "c".repeat(64),
          expectedTerminal: { state: "finished", outcome: "fixed", stop_reason: null },
          lifecycleRecords: buildLifecycle(goalId, taskId, { exited: true }),
          probeDir,
          traceVerifyOutput: "chain ok",
        }),
      ).toThrow(/argv_sha256/);

      // 2. non-fixture origin
      expect(() =>
        assertCommon({
          events: buildStream({ argvSha256: argvSha, origin: "external" }),
          expectedArgvSha256: argvSha,
          expectedTerminal: { state: "finished", outcome: "fixed", stop_reason: null },
          lifecycleRecords: buildLifecycle(goalId, taskId, { exited: true }),
          probeDir,
          traceVerifyOutput: "chain ok",
        }),
      ).toThrow(/origin/);

      // 3. process group still live
      expect(() =>
        assertCommon({
          events,
          expectedArgvSha256: argvSha,
          expectedTerminal: { state: "finished", outcome: "fixed", stop_reason: null },
          lifecycleRecords: buildLifecycle(goalId, taskId, { exited: false }),
          probeDir,
          traceVerifyOutput: "chain ok",
        }),
      ).toThrow(/still running|not exited/i);

      // 4. chain verification failed
      expect(() =>
        assertCommon({
          events,
          expectedArgvSha256: argvSha,
          expectedTerminal: { state: "finished", outcome: "fixed", stop_reason: null },
          lifecycleRecords: buildLifecycle(goalId, taskId, { exited: true }),
          probeDir,
          traceVerifyOutput: "chain broken at seq 3",
        }),
      ).toThrow(/chain ok/i);

      // 5. overlap probe marker present
      writeFileSync(join(probeDir, `OVERLAP-${taskId}-9999`), "overlap");
      expect(() =>
        assertCommon({
          events,
          expectedArgvSha256: argvSha,
          expectedTerminal: { state: "finished", outcome: "fixed", stop_reason: null },
          lifecycleRecords: buildLifecycle(goalId, taskId, { exited: true }),
          probeDir,
          traceVerifyOutput: "chain ok",
        }),
      ).toThrow(/overlap/i);
    } finally {
      rmSync(probeDir, { recursive: true, force: true });
    }
  });
});
