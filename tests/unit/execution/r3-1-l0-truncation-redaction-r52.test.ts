// Canon TDD R3-1: L0 output truncation boundary MUST NOT flush undecided secret prefixes
// into worker.output events or worker_output artifact; formal goal.received event with custom
// limits_snapshot.guard_output_bytes_max (R52 / C6-TR-09b / C6-OUT-01a / C1-RED-01/03/04).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validateEvent } from "../../../src/shared-kernel/index.js";
import { createOutputTranslator } from "../../../src/execution/adapters/worker/output-translator.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { createConfiguredFakeWorkerRunner } from "../../../src/execution/adapters/worker/mock/mock-runner.js";
import type {
  ClaimedCommand,
  EventDraft,
  ExecContext,
  GoalSnapshot,
} from "../../../src/execution/ports/executor-context.js";
import { EVENT_PAYLOAD, ID, aLimitsSnapshot, anEvent } from "../../helpers/builders.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("R3-1: L0 output truncation redaction boundary and formal R52 guard_output_bytes_max", () => {
  it("translator discards undecided secret tail when finished in truncated mode", () => {
    const secret = "SYNTH_KNOWN_SECRET_BOUNDARY_9876543210";
    const translator = createOutputTranslator({
      knownSecrets: [secret],
      maxOutputBytes: 4096,
      maxLines: 200,
    });

    // Simulate upstream L0 cutting right inside both a known secret and a pattern secret
    const cutKnown = Buffer.from("safe-line\ntoken=SYNTH_KNOWN_SECRET_B", "utf8");
    const push1 = translator.push("stdout", cutKnown);
    const cutPattern = Buffer.from("err-line\nauth=sk-ant-1234567890", "utf8");
    const push2 = translator.push("stderr", cutPattern);

    const finished = (
      translator.finish as (opts?: { truncated?: boolean }) => ReturnType<typeof translator.finish>
    )({ truncated: true });

    const allLines = [...push1.lines, ...push2.lines, ...finished.lines].map((l) => l.text).join("\n");
    const artifactText = Buffer.from(finished.streamBytes).toString("utf8");

    expect(allLines).toContain("safe-line");
    expect(allLines).toContain("err-line");
    expect(allLines).not.toContain("SYNTH");
    expect(allLines).not.toContain("sk-ant");
    expect(artifactText).toContain("safe-line");
    expect(artifactText).toContain("err-line");
    expect(artifactText).not.toContain("SYNTH");
    expect(artifactText).not.toContain("sk-ant");
  });

  it("formal goal.received with custom guard_output_bytes_max enforces L0 SIGKILL with ZERO secret prefix leak in worker.output events and worker_output artifact", async () => {
    const root = makeTempDir("cimedic-r3-1-");
    const dataDir = path.join(root, "data");
    const wsRoot = path.join(dataDir, "workspaces", ID.task);
    const treeDir = path.join(wsRoot, "tree");
    const metaDir = path.join(wsRoot, ".cimedic", ID.outbox);
    const tempDir = path.join(wsRoot, "tmp");
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const syntheticSecret = "SYNTH_KNOWN_SECRET_BOUNDARY_9876543210";
    // Formal C1 schema minimum for guard_output_bytes_max is 1024 bytes.
    // "safe-line\n" (10) + "a"*995 + "\n" (996) + "token=" (6) = 1012 bytes -> cap at 1024 cuts right through "SYNTH_KNOWN_"
    const customLimit = 1024;

    // 1. Construct and validate a REAL formal goal.received v1 event with R52 custom guard_output_bytes_max
    const limitsSnapshot = {
      ...aLimitsSnapshot(),
      guard_output_bytes_max: customLimit,
    };
    const formalGoalReceivedPayload = {
      ...(EVENT_PAYLOAD["goal.received"]() as Record<string, unknown>),
      limits_snapshot: limitsSnapshot,
    };
    const formalGoalEvent = anEvent("goal.received", {
      payload: formalGoalReceivedPayload,
    });
    const validation = validateEvent(formalGoalEvent);
    expect(validation.ok).toBe(true);

    // 2. Worker script prints safe lines + synthetic secret crossing the 1024-byte L0 boundary + overflow
    const workerScript = path.join(root, "emit-secret-overflow.js");
    fs.writeFileSync(
      workerScript,
      [
        `const secret = ${JSON.stringify(syntheticSecret)};`,
        `process.stdout.write("safe-line\\n" + "a".repeat(995) + "\\ntoken=" + secret + "\\n" + "x".repeat(4096) + "\\n");`,
        `setTimeout(() => process.exit(0), 2000);`,
      ].join("\n"),
      "utf8",
    );

    const progressEvents: EventDraft[] = [];
    const artifacts = new Map<string, Uint8Array>();

    const goal: GoalSnapshot = {
      goal_id: ID.goal,
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: "a".repeat(40),
        allowed_scope: ["src/**"],
        manifest_sha256: "f".repeat(64),
      },
      acceptance: { command_id: "test", argv_sha256: "e".repeat(64) },
      limits_snapshot: limitsSnapshot,
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const ctx: ExecContext = {
      holder: "disp-r3-1",
      host_id: "host-r3-1",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() {
        return { ok: true };
      },
      async appendProgress(drafts) {
        progressEvents.push(...drafts);
      },
      onWake() {
        return () => {};
      },
      async pause() {},
      async nowMs() {
        return Date.now();
      },
      async getGoalSnapshot() {
        return goal;
      },
      async getTaskContext() {
        return null;
      },
      artifacts: {
        async putArtifact(_goalId, kind, bytes) {
          artifacts.set(kind, new Uint8Array(bytes));
          return { sha256: "1".repeat(64), bytes: bytes.byteLength, duplicate: false };
        },
        async getArtifact() {
          return new Uint8Array(0);
        },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const runner = createConfiguredFakeWorkerRunner({
      executable: process.execPath,
      args: [workerScript],
      dataDir,
    });

    const exec = createStartWorkerExecutor({
      sandbox: {
        async prepare() {
          return {
            workspace: {
              rootDir: wsRoot,
              treeDir,
              metaDir,
              writeConfinement: "none",
            },
            async dispose() {},
          };
        },
      },
      runner,
      vcs: {
        async initIntegrationRepo() {},
        async exportTree() {},
        async computeTreeHash() {
          return "a".repeat(40);
        },
        async listTree() {
          return [];
        },
        async hashFileNoWrite() {
          return "0".repeat(40);
        },
        async commitSnapshot() {
          return { resultCommit: "a".repeat(40), diffText: "", files: [] };
        },
        async diffNames() {
          return [];
        },
        async diffText() {
          return "";
        },
        async countObjects() {
          return 0;
        },
      },
      processControl: {
        async scanByOutbox() {
          return [];
        },
        async scanGroup() {
          return [];
        },
        async readGroupStats() {
          return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 };
        },
        async isGroupEmpty() {
          return true;
        },
        async signalGroup() {},
      },
      runtime: createFsExecutionRuntime(dataDir),
      knownSecrets: [syntheticSecret],
      async verifyManifest() {
        return { ok: true };
      },
      async verifyTrust() {
        return { ok: true };
      },
    });

    const cmd: ClaimedCommand<{ mode?: string; scope_globs?: readonly string[]; base?: { kind: "fixture" | "integration"; commit: string } }> = {
      outbox_id: ID.outbox,
      kind: "start_worker",
      goal_id: ID.goal,
      task_id: ID.task,
      claim_token: "c".repeat(32),
      attempts: 1,
      enqueued_event_id: ID.event,
      goal_kill_requested: false,
      payload: { mode: "noop", scope_globs: ["src/**"], base: { kind: "fixture", commit: "a".repeat(40) } },
    };

    const res = await exec.execute(cmd, ctx);
    expect(res.kind).toBe("complete");
    if (res.kind !== "complete") return;

    // Must emit atomic [guard.escalated(resource_output, threshold=32), worker.exited(resource_limit)]
    expect(res.drafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
    const guardDraft = res.drafts[0]!;
    expect(guardDraft.payload["detector"]).toBe("resource_output");
    expect(guardDraft.payload["threshold"]).toBe(customLimit);
    const exitedDraft = res.drafts[1]!;
    expect(exitedDraft.payload["reason"]).toBe("crashed");

    // Check EVERY worker.output event and the persisted worker_output artifact for ZERO prefix leak
    const outputTexts = progressEvents
      .filter((d) => d.type === "worker.output")
      .map((d) => String(d.payload["text"] ?? ""));
    const joinedEvents = outputTexts.join("\n");
    const artifactBytes = artifacts.get("worker_output");
    expect(artifactBytes).toBeDefined();
    const artifactText = Buffer.from(artifactBytes!).toString("utf8");

    expect(joinedEvents).toContain("safe-line");
    expect(artifactText).toContain("safe-line");
    // ZERO prefix of syntheticSecret ("SYNTH", "SYNTH_KNOWN", etc.) may appear anywhere
    expect(joinedEvents).not.toContain("SYNTH");
    expect(artifactText).not.toContain("SYNTH");
  }, 15000);
});
