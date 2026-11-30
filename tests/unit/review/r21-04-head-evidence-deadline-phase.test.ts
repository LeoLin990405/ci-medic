// R21-04 (A1 #4 + A2 #4): head obligation discovery, shared stop deadline, phase-tagged signal/refused rows.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { appendLifecycleEvent } from "../../../src/execution/adapters/lifecycle/recorder.js";
import {
  createFsExecutionRuntime,
  reviewHeadCustodyObligationPresent,
  reviewHeadMetaDir,
} from "../../../src/execution/index.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

const dummyVcs: Vcs = {
  async initIntegrationRepo() {},
  async listTree() { return []; },
  async exportTree() {},
  async computeTreeHash() { return "a".repeat(40); },
  async hashFileNoWrite() { return "a".repeat(40); },
  async commitSnapshot(_r, b) { return { resultCommit: b, diffText: "", files: [] }; },
  async diffNames() { return []; },
  async diffText() { return ""; },
  async countObjects() { return 0; },
};

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R21-04 head evidence, deadline, and lifecycle phase tagging", () => {
  it("stop_worker head stop shares base deadline without a +450ms floor (A2 #4)", () => {
    const src = fs.readFileSync(
      path.join(repoRoot, "src/execution/application/stop-worker-executor.ts"),
      "utf8",
    );
    expect(src).toContain("reviewHeadCustodyObligationPresent?.");
    expect(src).not.toMatch(/deadlineMonoMs:\s*Math\.max\(hostMonotonicMs\(\)\s*\+\s*450/);
    expect(src).toMatch(/phase:\s*"head"/);
    expect(src).toMatch(/phase:\s*"base"/);
  });

  it("trusted-review-runner and trusted-command-held tag signal/refused lifecycle with phase (A2 #4)", () => {
    const runner = fs.readFileSync(
      path.join(repoRoot, "src/review/adapters/runtime/trusted-review-runner.ts"),
      "utf8",
    );
    const held = fs.readFileSync(
      path.join(repoRoot, "src/execution/adapters/trusted-command-held.ts"),
      "utf8",
    );
    expect(runner).toContain("reviewHeadCustodyObligationPresent");
    expect(runner).toMatch(/params\.phase !== undefined \? \{ phase: params\.phase \}/);
    expect(held).toContain("custodyLifecyclePhase");
    expect(held).toMatch(/kind: "refused"/);
    expect(held).toMatch(/custodyLifecyclePhase !== undefined \? \{ phase: custodyLifecyclePhase \}/);
  });

  it("discover head obligation from head-phase notified only (no on-disk head meta) (A1 #4)", () => {
    const root = makeTempDir("cimedic-r21-04-notified-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r21_04_not";
    const taskId = "t_r21_04_not";
    const outboxId = "o_r21_04_not";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const metaDir = runtime.metaDirForReview!(taskId, outboxId);
    appendLifecycleEvent(dataDir, {
      kind: "notified",
      role: "review",
      goal_id: goalId,
      task_id: taskId,
      outbox_id: outboxId,
      pgid: 44001,
      source: "supervisor",
      monotonic_ms: 1,
      wall_ts: new Date().toISOString(),
      phase: "head",
    });
    const obligated = reviewHeadCustodyObligationPresent(dataDir, metaDir, outboxId, {
      headLifecycleNotified: true,
    });
    expect(obligated).toBe(true);
    expect(fs.existsSync(reviewHeadMetaDir(metaDir))).toBe(false);
  });

  it("discover head obligation from head release_authorized only (A1 #4)", () => {
    const root = makeTempDir("cimedic-r21-04-relauth-");
    const dataDir = path.join(root, "data");
    const taskId = "t_r21_04_ra";
    const outboxId = "o_r21_04_ra";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const metaDir = runtime.metaDirForReview!(taskId, outboxId);
    const headMeta = reviewHeadMetaDir(metaDir);
    fs.mkdirSync(headMeta, { recursive: true });
    fs.writeFileSync(
      path.join(headMeta, "release_authorized"),
      JSON.stringify({ run: "head", authorized_at: new Date().toISOString() }) + "\n",
      "utf8",
    );
    expect(
      reviewHeadCustodyObligationPresent(dataDir, metaDir, outboxId, {
        headReleaseAuthorized: true,
      }),
    ).toBe(true);
  });
});