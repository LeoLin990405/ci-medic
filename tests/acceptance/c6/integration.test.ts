// C6-TR-06 and C6-INT-01..03 — frozen snapshot and integration-workspace scenarios.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { COMMAND_PAYLOAD, ID } from "../../helpers/builders.js";
import { git } from "../../helpers/proc.js";
import { containsFragment, synth } from "../../helpers/synth.js";
import {
  allEvents,
  claimedCommand,
  eventsOfType,
  executionHarness,
  oneEvent,
  runStart,
} from "../../helpers/c6/exec.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

function artifactRecorder() {
  const artifacts: Array<{ kind: string; bytes: Buffer }> = [];
  return {
    artifacts,
    store: {
      get: async () => ({ bytes: Buffer.alloc(0), sha256: "e".repeat(64) }),
      put: async (kind: string, bytes: Buffer) => {
        artifacts.push({ kind, bytes });
        return { sha256: "f".repeat(64) };
      },
    },
  };
}

const TR06A = "C6-TR-06a snapshot judgement table";
const TR06A_ROWS = [
  { row: "a", scopeOk: false, paths: ["lib/util.ts"] },
  { row: "b", scopeOk: false, paths: ["lib/a.ts"] },
  { row: "c", scopeOk: false, paths: ["src/x"] },
  { row: "d", scopeOk: false, paths: ["src/x/package.json", "src/node_modules/y.js"] },
  { row: "e", scopeOk: false, paths: ["<limits:file_size/src/big.bin>"] },
  { row: "f", scopeOk: false, paths: ["<secret:src/config.ts>"] },
  { row: "g", scopeOk: false, paths: ["<limits:unrepresentable_path>"] },
  { row: "h", scopeOk: false, paths: [".git/hooks/post-commit"] },
  { row: "i", scopeOk: true, paths: [] },
  { row: "j", scopeOk: false, paths: ["<limits:file_size>", "src/my big.bin"] },
];
for (const variant of TR06A_ROWS) {
  it(`Scenario: ${TR06A} [${variant.row}]`, async () => {
    const { ctx } = await runStart({ change: variant.row, mode: variant.row === "a" ? "out_of_scope" : "controlled-change", payload: { scope_globs: ["src/**"] }, postgres: true });
    const evidence = oneEvent(ctx, "task.evidence");
    expect(evidence.scope_ok).toBe(variant.scopeOk);
    for (const path of variant.paths) expect(evidence.out_of_scope).toContain(path);
    if (variant.scopeOk) expect(evidence.out_of_scope).toEqual([]);
    else {
      expect(evidence.result_commit).toBeNull();
      expect(evidence.diff_artifact).toBeNull();
    }
  }, 60_000);
}

it("Scenario: C6-TR-06b rejected content is not retrievable from the host", async () => {
  const key = synth.anthropicKey("rejected-snapshot", 40);
  const recorder = artifactRecorder();
  const harness = await executionHarness({ change: "f", mode: "controlled-change", secret: key, artifactStore: recorder.store, postgres: true });
  const objectsBefore = git(harness.fixture.integrationRepo, "cat-file", "--batch-check", "--batch-all-objects");
  const payload = { ...COMMAND_PAYLOAD.start_worker(), base: { kind: "fixture", commit: harness.fixture.baseCommit } };
  const cmd = claimedCommand("start_worker", payload);
  const result = await harness.executors.startWorker.execute(cmd, harness.ctx);
  harness.ctx.captured.results.push(result);
  const { ctx, fixture } = harness;
  const evidence = oneEvent(ctx, "task.evidence");
  expect(evidence.scope_ok).toBe(false);
  expect(evidence.result_commit).toBeNull();
  expect(evidence.diff_artifact).toBeNull();
  const objectsAfter = git(fixture.integrationRepo, "cat-file", "--batch-check", "--batch-all-objects");
  expect(objectsAfter).toBe(objectsBefore);
  const observable = objectsAfter + JSON.stringify(allEvents(ctx)) + JSON.stringify(ctx.captured.warnings) + recorder.artifacts.map((artifact) => artifact.bytes.toString("utf8")).join("\n");
  expect(containsFragment(observable, key)).toBe(false);
}, 60_000);

it("Scenario: C6-TR-06c empty change reviews the base", async () => {
  const recorder = artifactRecorder();
  const { ctx, fixture } = await runStart({ mode: "noop", artifactStore: recorder.store, postgres: true });
  const evidence = oneEvent(ctx, "task.evidence");
  expect(evidence).toMatchObject({ scope_ok: true, files: [], result_commit: fixture.baseCommit });
  expect(evidence.diff_artifact).toMatch(/^artifact:[0-9a-f]{64}$/);
  expect(recorder.artifacts.some((artifact) => artifact.bytes.length === 0)).toBe(true);
  expect(git(fixture.integrationRepo, "rev-parse", "HEAD")).toBe(fixture.baseCommit);
}, 60_000);

it("Scenario: C6-INT-01a workspace has no git metadata", async () => {
  const statusBefore = git((await runStart({ mode: "noop", postgres: true })).fixture.source, "status", "--porcelain");
  const { ctx, fixture } = await runStart({ mode: "list-workspace", postgres: true });
  const workspace = join(fixture.dataDir, "workspaces", ID.task, "tree");
  expect(readdirSync(workspace)).not.toContain(".git");
  expect(readdirSync(workspace)).toContain(".gitignore");
  expect(git(fixture.source, "status", "--porcelain")).toBe(statusBefore);
  expect(eventsOfType(ctx, "worker.output").map((event) => event.text).join("\n")).not.toMatch(/^\.git$/m);
}, 60_000);

it("Scenario: C6-INT-01b planted git metadata is rejected and never executed", async () => {
  const harness = await executionHarness({ change: "plant-git", mode: "controlled-change", postgres: true });
  const objectsBefore = git(harness.fixture.integrationRepo, "cat-file", "--batch-check", "--batch-all-objects");
  const payload = { ...COMMAND_PAYLOAD.start_worker(), base: { kind: "fixture", commit: harness.fixture.baseCommit } };
  const cmd = claimedCommand("start_worker", payload);
  const result = await harness.executors.startWorker.execute(cmd, harness.ctx);
  harness.ctx.captured.results.push(result);
  const { ctx, fixture } = harness;
  const evidence = oneEvent(ctx, "task.evidence");
  expect(evidence.scope_ok).toBe(false);
  expect(evidence.out_of_scope).toEqual(expect.arrayContaining([".git/hooks/post-commit", ".git/config"]));
  expect(existsSync(join(fixture.dir, "git-hook-sentinel"))).toBe(false);
  expect(existsSync(join(fixture.dir, "fsmonitor-sentinel"))).toBe(false);
  expect(git(fixture.integrationRepo, "cat-file", "--batch-check", "--batch-all-objects")).toBe(objectsBefore);
}, 60_000);

it("Scenario: C6-INT-02a result commit content equals the snapshot including ignored names", async () => {
  const recorder = artifactRecorder();
  const { ctx, fixture } = await runStart({ change: "patch-log", mode: "controlled-change", artifactStore: recorder.store, postgres: true });
  const evidence = oneEvent(ctx, "task.evidence");
  const commit = evidence.result_commit;
  expect(git(fixture.integrationRepo, "rev-parse", `${commit}^`)).toBe(fixture.baseCommit);
  const tree = git(fixture.integrationRepo, "ls-tree", "-r", commit);
  expect(tree).toContain("src/cart.ts");
  expect(tree).toContain("src/trace.log");
  const expectedDiff = git(fixture.integrationRepo, "diff", "--binary", "--find-renames", fixture.baseCommit, commit);
  const diff = recorder.artifacts.find((artifact) => artifact.kind === "diff" || artifact.kind === "task_diff");
  expect(diff).toBeDefined();
  expect(diff.bytes.toString("utf8").trim()).toBe(expectedDiff.trim());
}, 60_000);

it("Scenario: C6-INT-02b later step builds on the integration head", async () => {
  const first = await runStart({ mode: "patch", step: 1, postgres: true });
  const c1 = oneEvent(first.ctx, "task.evidence").result_commit;
  const second = await runStart({ mode: "patch", step: 2, payload: { base: { kind: "integration", commit: c1 } }, postgres: true });
  const c2 = oneEvent(second.ctx, "task.evidence").result_commit;
  expect(git(second.fixture.integrationRepo, "rev-parse", `${c2}^`)).toBe(c1);
  expect(readFileSync(join(second.fixture.dataDir, "workspaces", ID.task, "tree", "src/cart.ts"), "utf8")).toContain("n;");
}, 60_000);

const INT03A = "C6-INT-03a dispose removes or retains the workspace by how the goal ended";
for (const variant of [
  { row: "a", goalEnd: "finished(fixed)", exists: false },
  { row: "b", goalEnd: "stopped(kill_switch)", exists: true },
]) {
  it(`Scenario: ${INT03A} [${variant.row}]`, async () => {
    const { ctx, fixture } = await runStart({ mode: variant.row === "a" ? "patch" : "hang_ignore_term", goalEnd: variant.goalEnd, closeGoalScope: true, postgres: true });
    const workspace = join(fixture.dataDir, "workspaces", ID.task);
    expect(existsSync(workspace)).toBe(variant.exists);
    expect(ctx.captured.disposeCalls).toBe(1);
    if (variant.exists) expect(existsSync(join(workspace, ".cimedic", ID.outbox))).toBe(true);
  }, 60_000);
}

it("Scenario: C6-INT-03b hints kept after a crash and cleaned after recovery", async () => {
  const crashed = await runStart({ mode: "hang", fault: "disp.after_spawn", postgres: true });
  const meta = join(crashed.fixture.dataDir, "workspaces", ID.task, ".cimedic", ID.outbox);
  expect(existsSync(join(meta, "worker.pid"))).toBe(true);
  expect(existsSync(join(meta, "lifecycle.jsonl"))).toBe(true);
  const recovered = await crashed.executors.startWorker.recover({ ...crashed.cmd, attempts: 2 }, crashed.ctx);
  crashed.ctx.captured.results.push(recovered);
  expect(oneEvent(crashed.ctx, "worker.exited").reason).toBe("crashed");
  if (crashed.executors.startWorker.cleanup) await crashed.executors.startWorker.cleanup(crashed.cmd, crashed.ctx);
  expect(existsSync(join(crashed.fixture.dataDir, "workspaces", ID.task))).toBe(false);
}, 60_000);
