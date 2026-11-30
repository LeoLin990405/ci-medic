// R13-05 (Auditor 1 C5 / C6-OUT-01, C6-TR-09, C1-RED-01/03/04):
// Worker output translator MUST perform unified arrival-ordered streaming redaction across stdout and stderr
// BEFORE line splitting, line/byte truncation, worker.output event emission, and worker_output artifact assembly:
// 1. Cross-stream PEM private keys (stdout->stderr->stdout, stderr->stdout->stderr, split BEGIN/END headers)
//    and cross-stream split secrets MUST leak ZERO body bytes or recoverable fragments into worker.output or streamBytes.
// 2. Mid-PEM / mid-secret truncation under maxLines, maxOutputBytes, and finish({ truncated: true }) MUST fail closed,
//    and same-stream secrets interrupted by other-stream noise MUST still be redacted.
// 3. End-to-end start_worker execution against a real child emitting cross-stream PEM MUST persist ZERO PEM body
//    substrings in both appendProgress worker.output events and the putArtifact("worker_output") artifact.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOutputTranslator,
  type TranslatedOutputLine,
} from "../../../src/execution/adapters/worker/output-translator.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { createConfiguredFakeWorkerRunner } from "../../../src/execution/adapters/worker/mock/mock-runner.js";
import type {
  ClaimedCommand,
  EventDraft,
  ExecContext,
  GoalSnapshot,
} from "../../../src/execution/ports/executor-context.js";
import { ID, aLimitsSnapshot } from "../../helpers/builders.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup races
      }
    }
  }
});

describe("R13-05: Worker arrival-ordered cross-stream PEM/secret redaction and fail-closed truncation (A1 C5)", () => {
  it("redacts cross-stream PEM private keys (stdout->stderr->stdout, stderr->stdout->stderr, and split BEGIN/END headers) BEFORE emitting worker.output lines or buffering streamBytes (A1 C5)", () => {
    // Subcase A: stdout BEGIN -> stderr multi-line PEM body -> stdout END
    {
      const translator = createOutputTranslator();
      const bodyLines = Array.from(
        { length: 30 },
        (_, i) => `SYNTH_PEM_BODY_FWD_${String(i).padStart(4, "0")}_QUJDREVGR0hJSktMTU5PUFFSU1RV`,
      );
      const emitted: TranslatedOutputLine[] = [];
      emitted.push(...translator.push("stdout", Buffer.from("BANNER_A\n-----BEGIN PRIVATE KEY-----\n", "utf8")).lines);
      emitted.push(...translator.push("stderr", Buffer.from(bodyLines.join("\n") + "\n", "utf8")).lines);
      emitted.push(...translator.push("stdout", Buffer.from("-----END PRIVATE KEY-----\nAFTER_FWD\n", "utf8")).lines);
      const fin = translator.finish();
      emitted.push(...fin.lines);

      const eventsText = emitted.map((l) => l.text).join("\n");
      const artifactText = Buffer.from(fin.streamBytes).toString("utf8");

      expect(eventsText).toContain("BANNER_A");
      expect(eventsText).toContain("[REDACTED:private_key]");
      expect(eventsText).toContain("AFTER_FWD");
      expect(eventsText).not.toContain("SYNTH_PEM_BODY_FWD_");
      expect(eventsText).not.toContain("QUJDREVGR0hJSktMTU5P");

      expect(artifactText).toContain("BANNER_A");
      expect(artifactText).toContain("[REDACTED:private_key]");
      expect(artifactText).toContain("AFTER_FWD");
      expect(artifactText).not.toContain("SYNTH_PEM_BODY_FWD_");
      expect(artifactText).not.toContain("QUJDREVGR0hJSktMTU5P");
    }

    // Subcase B: reverse stderr BEGIN -> stdout multi-line PEM body -> stderr END
    {
      const translator = createOutputTranslator();
      const bodyLines = Array.from(
        { length: 30 },
        (_, i) => `SYNTH_PEM_BODY_REV_${String(i).padStart(4, "0")}_WXYZ0123456789ABCDEFGH`,
      );
      const emitted: TranslatedOutputLine[] = [];
      emitted.push(
        ...translator.push("stderr", Buffer.from("ERR_BANNER\n-----BEGIN RSA PRIVATE KEY-----\n", "utf8")).lines,
      );
      emitted.push(...translator.push("stdout", Buffer.from(bodyLines.join("\n") + "\n", "utf8")).lines);
      emitted.push(
        ...translator.push("stderr", Buffer.from("-----END RSA PRIVATE KEY-----\nAFTER_REV\n", "utf8")).lines,
      );
      const fin = translator.finish();
      emitted.push(...fin.lines);

      const eventsText = emitted.map((l) => l.text).join("\n");
      const artifactText = Buffer.from(fin.streamBytes).toString("utf8");

      expect(eventsText).toContain("[REDACTED:private_key]");
      expect(eventsText).toContain("AFTER_REV");
      expect(eventsText).not.toContain("SYNTH_PEM_BODY_REV_");
      expect(eventsText).not.toContain("WXYZ0123456789ABCDEFGH");

      expect(artifactText).toContain("[REDACTED:private_key]");
      expect(artifactText).toContain("AFTER_REV");
      expect(artifactText).not.toContain("SYNTH_PEM_BODY_REV_");
      expect(artifactText).not.toContain("WXYZ0123456789ABCDEFGH");
    }

    // Subcase C: split PEM BEGIN header across stdout -> stderr, body across stderr/stdout, split END across stdout -> stderr
    {
      const translator = createOutputTranslator();
      const emitted: TranslatedOutputLine[] = [];
      emitted.push(...translator.push("stdout", Buffer.from("START_SPLIT\n-----BEGIN PRIVATE", "utf8")).lines);
      emitted.push(
        ...translator.push(
          "stderr",
          Buffer.from(" KEY-----\nSYNTH_PEM_SPLIT_HDR_BODY_01\nSYNTH_PEM_SPLIT_HDR_BODY_02\n", "utf8"),
        ).lines,
      );
      emitted.push(
        ...translator.push("stdout", Buffer.from("SYNTH_PEM_SPLIT_HDR_BODY_03\n-----END PRIVATE", "utf8")).lines,
      );
      emitted.push(...translator.push("stderr", Buffer.from(" KEY-----\nAFTER_SPLIT_HDR\n", "utf8")).lines);
      const fin = translator.finish();
      emitted.push(...fin.lines);

      const eventsText = emitted.map((l) => l.text).join("\n");
      const artifactText = Buffer.from(fin.streamBytes).toString("utf8");

      expect(eventsText).toContain("[REDACTED:private_key]");
      expect(eventsText).toContain("AFTER_SPLIT_HDR");
      expect(eventsText).not.toContain("SYNTH_PEM_SPLIT_HDR_BODY_");

      expect(artifactText).toContain("[REDACTED:private_key]");
      expect(artifactText).toContain("AFTER_SPLIT_HDR");
      expect(artifactText).not.toContain("SYNTH_PEM_SPLIT_HDR_BODY_");
    }

    // Subcase D: pattern secret (sk-ant) and known secret split across stdout -> stderr
    {
      const knownSecret = "SYNTH_CROSS_WORKER_SECRET_9876543210";
      const translator = createOutputTranslator({ knownSecrets: [knownSecret] });
      const emitted: TranslatedOutputLine[] = [];
      emitted.push(...translator.push("stdout", Buffer.from("tok=sk-ant-api03-AAAAAAAAAAAAAAAA", "utf8")).lines);
      emitted.push(...translator.push("stderr", Buffer.from("BBBBBBBBBBBBBBBBBBBB\n", "utf8")).lines);
      emitted.push(...translator.push("stdout", Buffer.from("k=SYNTH_CROSS_WORKER_", "utf8")).lines);
      emitted.push(...translator.push("stderr", Buffer.from("SECRET_9876543210\n", "utf8")).lines);
      const fin = translator.finish();
      emitted.push(...fin.lines);

      const eventsText = emitted.map((l) => l.text).join("\n");
      const artifactText = Buffer.from(fin.streamBytes).toString("utf8");

      for (const frag of ["AAAAAAAAAAAAAAAA", "BBBBBBBBBBBBBBBB", "SYNTH_CROSS_WORKER_", "SECRET_9876543210"]) {
        expect(eventsText).not.toContain(frag);
        expect(artifactText).not.toContain(frag);
      }
      expect(eventsText).toContain("[REDACTED:");
      expect(artifactText).toContain("[REDACTED:");
    }
  });

  it("fails closed on mid-PEM and mid-secret truncation across stdout/stderr under maxLines, maxOutputBytes, and truncated finish(), and redacts same-stream secrets interrupted by other-stream noise (A1 C5)", () => {
    // Subcase A: maxLines truncation mid-PEM across stdout -> stderr
    {
      const translator = createOutputTranslator({ maxLines: 3, maxOutputBytes: 64 * 1024 });
      const emitted: TranslatedOutputLine[] = [];
      emitted.push(...translator.push("stdout", Buffer.from("l1\nl2\n-----BEGIN PRIVATE KEY-----\n", "utf8")).lines);
      emitted.push(
        ...translator.push(
          "stderr",
          Buffer.from(
            "TRUNC_LINE_PEM_BODY_01\nTRUNC_LINE_PEM_BODY_02\nTRUNC_LINE_PEM_BODY_03\nTRUNC_LINE_PEM_BODY_04\n",
            "utf8",
          ),
        ).lines,
      );
      const fin = translator.finish({ truncated: true });
      emitted.push(...fin.lines);

      const eventsText = emitted.map((l) => l.text).join("\n");
      const artifactText = Buffer.from(fin.streamBytes).toString("utf8");
      expect(eventsText).toContain("l1");
      expect(eventsText).toContain("l2");
      expect(eventsText).not.toContain("TRUNC_LINE_PEM_BODY_");
      expect(artifactText).not.toContain("TRUNC_LINE_PEM_BODY_");
    }

    // Subcase B: maxOutputBytes truncation BEFORE/MID PEM across stdout -> stderr fails closed
    {
      const translator = createOutputTranslator({ maxLines: 200, maxOutputBytes: 40 });
      const emitted: TranslatedOutputLine[] = [];
      const r1 = translator.push(
        "stdout",
        Buffer.from("prefix_line_exceeding_forty_bytes_0123456789012345\n-----BEGIN PRIVATE KEY-----\n", "utf8"),
      );
      emitted.push(...r1.lines);
      const r2 = translator.push("stderr", Buffer.from("TRUNC_BYTE_PEM_BODY_SECRET_LINE\n", "utf8"));
      emitted.push(...r2.lines);
      const fin = translator.finish({ truncated: true });
      emitted.push(...fin.lines);

      expect(r1.limitExceeded).toBe(true);
      expect(fin.streamBytes.byteLength).toBeLessThanOrEqual(40);
      const eventsText = emitted.map((l) => l.text).join("\n");
      const artifactText = Buffer.from(fin.streamBytes).toString("utf8");
      expect(eventsText).not.toContain("TRUNC_BYTE_PEM_BODY_");
      expect(artifactText).not.toContain("TRUNC_BYTE_PEM_BODY_");
    }

    // Subcase C: same-stream secret interrupted by noise on the other stream MUST still be redacted
    {
      const secret = "SYNTH_INTERLEAVE_SECRET_TAIL_4242";
      const translator = createOutputTranslator({ knownSecrets: [secret] });
      const emitted: TranslatedOutputLine[] = [];
      emitted.push(...translator.push("stdout", Buffer.from("val=SYNTH_INTERLEAVE_", "utf8")).lines);
      emitted.push(...translator.push("stderr", Buffer.from("stderr_noise_line\n", "utf8")).lines);
      emitted.push(...translator.push("stdout", Buffer.from("SECRET_TAIL_4242\n", "utf8")).lines);
      const fin = translator.finish();
      emitted.push(...fin.lines);

      const eventsText = emitted.map((l) => l.text).join("\n");
      const artifactText = Buffer.from(fin.streamBytes).toString("utf8");
      expect(eventsText).toContain("stderr_noise_line");
      expect(eventsText).toContain("[REDACTED:known_secret]");
      expect(eventsText).not.toContain("SYNTH_INTERLEAVE_");
      expect(eventsText).not.toContain("SECRET_TAIL_4242");
      expect(artifactText).not.toContain("SYNTH_INTERLEAVE_");
      expect(artifactText).not.toContain("SECRET_TAIL_4242");
    }
  });

  it("start_worker executor end-to-end redacts cross-stream PEM private keys across real child stdout/stderr in BOTH persisted worker.output progress events and worker_output artifact (A1 C5)", async () => {
    const root = makeTempDir("cimedic-r13-05-e2e-");
    const dataDir = path.join(root, "data");
    const wsRoot = path.join(dataDir, "workspaces", ID.task);
    const treeDir = path.join(wsRoot, "tree");
    const metaDir = path.join(wsRoot, ".cimedic", ID.outbox);
    const tempDir = path.join(wsRoot, "tmp");
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const bodyLines = Array.from(
      { length: 20 },
      (_, i) => `E2E_CROSS_PEM_BODY_${String(i).padStart(3, "0")}_MIIEvQIBADANBgkqhkiG9w0BAQEF`,
    );

    const workerScript = path.join(root, "cross-stream-pem-worker.mjs");
    fs.writeFileSync(
      workerScript,
      [
        'process.stdout.write("WORKER_START\\n-----BEGIN PRIVATE KEY-----\\n");',
        "await new Promise((r) => setTimeout(r, 45));",
        `process.stderr.write(${JSON.stringify(bodyLines.join("\n") + "\n")});`,
        "await new Promise((r) => setTimeout(r, 45));",
        'process.stdout.write("-----END PRIVATE KEY-----\\nWORKER_DONE_MARKER\\n");',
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
      limits_snapshot: aLimitsSnapshot(),
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const ctx: ExecContext = {
      holder: "disp-r13-05",
      host_id: "host-r13-05",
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
      runtime: {
        ...createFsExecutionRuntime(dataDir),
        async evaluateSnapshot() {
          return {
            scopeOk: true,
            outOfScope: [],
            entries: [],
          };
        },
      },
      async verifyManifest() {
        return { ok: true };
      },
      async verifyTrust() {
        return { ok: true };
      },
    });

    const cmd: ClaimedCommand<{
      mode?: string;
      scope_globs?: readonly string[];
      base?: { kind: "fixture" | "integration"; commit: string };
    }> = {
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

    const outputTexts = progressEvents
      .filter((d) => d.type === "worker.output")
      .map((d) => String(d.payload["text"] ?? ""));
    const joinedEvents = outputTexts.join("\n");

    const artifactBytes = artifacts.get("worker_output");
    expect(artifactBytes).toBeDefined();
    const artifactText = Buffer.from(artifactBytes!).toString("utf8");

    expect(joinedEvents).toContain("WORKER_START");
    expect(joinedEvents).toContain("[REDACTED:private_key]");
    expect(joinedEvents).toContain("WORKER_DONE_MARKER");
    expect(artifactText).toContain("WORKER_START");
    expect(artifactText).toContain("[REDACTED:private_key]");
    expect(artifactText).toContain("WORKER_DONE_MARKER");

    // ZERO synthetic PEM body substrings or >=8-byte fragments may appear in EITHER persisted output!
    for (const frag of ["E2E_CROSS_PEM_BODY_", "MIIEvQIBADANBgkqhkiG", "BgkqhkiG9w0BAQEF"]) {
      expect(joinedEvents).not.toContain(frag);
      expect(artifactText).not.toContain(frag);
    }
  }, 15_000);
});
