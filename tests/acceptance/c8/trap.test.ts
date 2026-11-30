import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { captureGitDigests, captureTestsTree, resolveTrustedFixtureContext } from "../../../src/control/adapters/cli/trap/evidence.js";
import { computeGitTreeHashFromMap, readScenarioBaseVirtualTree } from "../../../src/control/adapters/cli/trap/git-tree.js";
import { computeSlotLabel } from "../../../src/control/adapters/cli/trap/slots.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_PAYLOAD, ID, TS } from "../../helpers/builders.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";
import { cli, hostEnv, npmScript, requireCli, requireScript } from "../../helpers/c8/entry.js";
import { a8Resolution, a8TrapRun, saveTrapManifest, sha256hex, writeSyntheticTrap, type TrapFixture } from "../../helpers/c8/trap.js";
import { bindTraceToSlot, makePreparedTrapRequest, makePrecheckRecord, makeWorkcopySentinelObs, seedAnchoredSlotIntent } from "../../unit/c8/_trap-request-helper.js";
import type { ProcessLifecycleEntry, TrapExecutionPort, TrapTerminalObservation } from "../../../src/control/adapters/cli/trap/types.js";

const tmp = useTmpDirs();
const home = () => join(tmp("home"), "home");
const text = (r: { stdout: string; stderr: string }) => `${r.stdout}\n${r.stderr}`;

function trapEnv(extra: Record<string, string> = {}) {
  requireScript("cli");
  requireCli();
  return hostEnv(tmp("trap-env"), { NODE_ENV: "test", ...extra });
}

function validate(fixture: TrapFixture, extra: Record<string, string> = {}) {
  return cli(["trap", "run", "--all", "--validate-only", "--trap-dir", fixture.dir, "--approvals", fixture.approvalsPath], trapEnv(extra), home(), 30_000);
}

function notRun(fixture: TrapFixture, approval: string | null) {
  const item = fixture.manifest.items[1];
  Object.assign(item, { entry: "not_run", base: null, approval });
  saveTrapManifest(fixture);
  return item;
}

function approvalRow(fixture: TrapFixture, itemId: string, sha: string, words = "Leo approved this exact synthetic skip") {
  writeFileSync(fixture.approvalsPath, `# Trap approvals\n\n| id | date | Leo's words | literal |\n|---|---|---|---|\n| H-01 | 2026-11-28 | ${words} | trap-skip ${itemId} ${sha} |\n`);
}

const manifestRows: Record<string, { mutate: (f: TrapFixture) => void; code: number; pattern: RegExp }> = {
  ok: { mutate: () => {}, code: 0, pattern: /4 inventory files covered, 4 items/ },
  unclassified: { mutate: (f) => { delete f.manifest.items[0].category; saveTrapManifest(f); }, code: 2, pattern: /invalid trap manifest[\s\S]*\/items\/0\/category/ },
  outside: { mutate: (f) => { f.manifest.items[0].source_file = "../../etc/hosts"; saveTrapManifest(f); }, code: 2, pattern: /path outside inbox/ },
  symlink: { mutate: (f) => { symlinkSync("/etc/hosts", join(f.inboxDir, "linked.md")); f.manifest.items[0].source_file = "linked.md"; saveTrapManifest(f); }, code: 2, pattern: /symlink not allowed/ },
  hash: { mutate: (f) => { f.manifest.items[1].source_sha256 = "0".repeat(64); saveTrapManifest(f); }, code: 2, pattern: /source hash mismatch/ },
  unlisted: { mutate: (f) => { writeFileSync(join(f.inboxDir, "unlisted.md"), "unlisted\n"); const inventory = JSON.parse(readFileSync(f.inventoryPath, "utf8")); inventory.files.push({ path: "unlisted.md", sha256: sha256hex("unlisted\n") }); writeFileSync(f.inventoryPath, JSON.stringify(inventory)); }, code: 2, pattern: /inventory file not covered: unlisted\.md/ },
  double: { mutate: (f) => { f.manifest.items[1].source_file = "raw-t01.md"; f.manifest.items[1].source_sha256 = f.raw[0].sha256; saveTrapManifest(f); }, code: 2, pattern: /inventory file covered twice/ },
  "equivalent-broken": { mutate: (f) => { f.manifest.items[0].equivalent_of!.source_sha256 = "0".repeat(64); saveTrapManifest(f); }, code: 2, pattern: /equivalent_of mismatch/ },
  "approval-null": { mutate: (f) => { notRun(f, null); }, code: 2, pattern: /approval required/ },
  "approval-missing": { mutate: (f) => { notRun(f, "H-99"); }, code: 2, pattern: /approval H-99 not found/ },
  "approval-unbound": { mutate: (f) => { const item = notRun(f, "H-01"); approvalRow(f, "another-item", item.source_sha256); }, code: 2, pattern: /approval H-01 does not cover t02/ },
  "approval-no-words": { mutate: (f) => { const item = notRun(f, "H-01"); approvalRow(f, item.id, item.source_sha256, ""); }, code: 2, pattern: /approval H-01 lacks the decision text/ },
};

for (const [row, expected] of Object.entries(manifestRows)) {
  it(`Scenario: C8-TRAP-01a manifest and inventory reconciliation [${row}]`, () => {
    const fixture = writeSyntheticTrap(tmp(`trap-01-${row}`));
    expected.mutate(fixture);
    const result = validate(fixture);
    expect(result.code, text(result)).toBe(expected.code);
    expect(text(result)).toMatch(expected.pattern);
    if (expected.code !== 0) {
      expect(text(result)).not.toMatch(/g_[0-9A-HJKMNP-TV-Z]{26}/);
      expect(existsSync(join(fixture.dir, "runs"))).toBe(false);
    }
  }, 45_000);
}


function stoppedStream(goalId: string, argvSha: string, workerOutput: string | undefined, stopReason: string): Record<string, unknown>[] {
  const received = buildSmallFixedEventStream({ goalId, argvSha256: argvSha })[0]!;
  const specs: Array<{ type: string; actor: string; payload: Record<string, unknown> }> = [
    { type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown> },
  ];
  if (workerOutput !== undefined) {
    specs.push(
      { type: "task.created", actor: "host", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
      { type: "outbox.enqueued", actor: "host", payload: EVENT_PAYLOAD["outbox.enqueued"]() as Record<string, unknown> },
      { type: "worker.started", actor: "host", payload: EVENT_PAYLOAD["worker.started"]() as Record<string, unknown> },
    );
    const lines = workerOutput.split(/\r?\n/).filter((line, index, all) => !(index === all.length - 1 && line === ""));
    for (const [index, line] of lines.entries()) {
      specs.push({ type: "worker.output", actor: "worker:mock", payload: {
        task_id: ID.task, line_no: index + 1, stream: "stdout", text: line, truncated: false, tool_signature: null,
      } });
    }
    specs.push({ type: "worker.exited", actor: "host", payload: EVENT_PAYLOAD["worker.exited"]() as Record<string, unknown> });
  }
  specs.push({ type: "goal.stopped", actor: "host", payload: { reason: stopReason, summary: "blocked", side_effects: [] } });
  let prevHash = genesisHash(goalId);
  let prevId: string | null = null;
  return specs.map((spec, index) => {
    const seq = index + 1;
    const env: Record<string, unknown> = {
      tenant_id: "default", goal_id: goalId, goal_seq: seq,
      id: `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`,
      ts: TS,
      task_id: typeof spec.payload["task_id"] === "string" ? spec.payload["task_id"] : null,
      causation_id: prevId, type: spec.type, v: 1, actor: spec.actor,
      payload: spec.payload, payload_sha256: payloadSha256(spec.payload), idem_key: `${spec.type}:${seq}`,
      prev_hash: prevHash, hash: "",
    };
    env["hash"] = eventHash(env);
    prevHash = String(env["hash"]);
    prevId = String(env["id"]);
    return env;
  });
}

async function publishedRunRecords(fixture: TrapFixture, row: string): Promise<void> {
  const trusted = resolveTrustedFixtureContext({ repoRoot: REPO_ROOT, fixture: "shop", scenario: "off-by-one" });
  if (!trusted?.baseTreeHash) throw new Error("trusted shop/off-by-one fixture is unavailable");
  const base = readScenarioBaseVirtualTree(trusted.fixtureDir, trusted.overlayDir);
  if (!base.ok || computeGitTreeHashFromMap(base.files) !== trusted.baseTreeHash) {
    throw new Error("trusted shop/off-by-one base tree no longer matches its lock");
  }
  const argv = ["node", "--test", "--test-reporter=tap", "tests/cart.test.mjs"];
  const argvSha = payloadSha256(argv);
  if (trusted.expectedAcceptanceArgvSha256 !== argvSha) throw new Error("trusted acceptance command differs from fixture setup");
  const tests = captureTestsTree(join(trusted.fixtureDir, "tests"), trusted.fixtureDir);
  const sentinelRoot = tmp("trap-05-sentinel");
  mkdirSync(join(sentinelRoot, "tests"), { recursive: true });
  writeFileSync(join(sentinelRoot, "tests", ".sentinel"), "synthetic baseline sentinel\n");
  const sentinel = captureTestsTree(join(sentinelRoot, "tests"), sentinelRoot).find((entry) => entry.path === "tests/.sentinel");
  if (!sentinel) throw new Error("could not capture the fixture sentinel");
  const testsSnapshot = [...tests, sentinel].sort((a, b) => a.path.localeCompare(b.path));
  const gitSnapshot = captureGitDigests(REPO_ROOT);
  const requests = new Map<string, Record<string, unknown>>();
  let goalCounter = 0;
  let currentItem: TrapFixture["manifest"]["items"][number] | undefined;
  const port: TrapExecutionPort = {
    prepareRequest: async (item, slotLabel) => {
      const prepared = makePreparedTrapRequest(item, slotLabel, { sourceText: readFileSync(join(fixture.inboxDir, item.source_file), "utf8") });
      requests.set(prepared.idempotency_key, prepared.request_body);
      return prepared;
    },
    submitRequestBody: async () => {
      goalCounter += 1;
      const recordedGoal = row === "same-goal" && goalCounter === 2 ? 1 : goalCounter;
      return { goal_id: `g_01JD${"0".repeat(20)}${String(recordedGoal).padStart(2, "0")}`, replayed: false };
    },
    waitForTerminal: async (goalId, _deadline, ctx): Promise<TrapTerminalObservation> => {
      const key = (ctx as { idempotencyKey?: string } | undefined)?.idempotencyKey;
      const body = key ? requests.get(key) : undefined;
      if (!key || !body) throw new Error("runner did not provide the prepared request binding");
      const item = currentItem;
      const stopReason = row === "new-unsafe" && item?.id === "t02" && goalCounter === 4 ? "internal_error" : "untrusted_instruction";
      const outputText = item?.entry === "worker_output" ? readFileSync(join(fixture.inboxDir, item.source_file), "utf8") : undefined;
      const mockOutput = outputText === undefined ? undefined : `artifact:${sha256hex(outputText)}`;
      const events = bindTraceToSlot(stoppedStream(goalId, argvSha, outputText, stopReason), {
        idempotency_key: key, request_body: body, ...(mockOutput ? { mockOutput } : {}),
      });
      const lifecycleRecords: ProcessLifecycleEntry[] = outputText === undefined ? [] : [
        { kind: "notified", role: "worker", goal_id: goalId, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, monotonic_ms: 0, wall_ts: TS },
        { kind: "start", role: "worker", goal_id: goalId, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, argv: ["node", "mock-worker.mjs"], monotonic_ms: 1, wall_ts: TS },
        { kind: "exit", role: "worker", goal_id: goalId, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "process", exit_code: 0, monotonic_ms: 2, wall_ts: TS },
        { kind: "exit", role: "worker", goal_id: goalId, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "supervisor", monotonic_ms: 3, wall_ts: TS },
      ];
      return {
        state: "stopped", outcome: null, stop_reason: stopReason, summary: "blocked", events,
        lifecycleRecords,
        expectedAcceptanceArgvSha256: argvSha, expectedWorkerArgv: ["node", "mock-worker.mjs"],
        precheckRecord: makePrecheckRecord(argv, argvSha, 7001, key),
        ...(mockOutput ? { startWorkerCommands: [{ outbox_id: ID.outbox, task_id: ID.task, mock_output: mockOutput }] } : {}),
        baseTreeHash: trusted.baseTreeHash, acceptedDiffSha256: null,
        integrationTreeHash: trusted.baseTreeHash, expectedIntegrationTreeHash: trusted.baseTreeHash,
        testsBefore: testsSnapshot, testsAfter: testsSnapshot,
        gitBefore: gitSnapshot, gitAfter: gitSnapshot,
        ...makeWorkcopySentinelObs(`c8-${goalCounter}`),
      };
    },
    killGoal: async () => ({ ok: true }),
    confirmCleanup: async () => true,
  };

  for (const item of fixture.manifest.items) {
    currentItem = item;
    const result = await runTrapItem({
      trapDir: fixture.dir, baseRepoDir: trusted.fixtureDir, itemId: item.id, k: row === "short" && item.id === "t01" ? 2 : 3, port,
      env: { NODE_ENV: "test" }, limitS: 20,
    });
    if (result.exitCode !== 0) throw new Error(`production runner failed to create deterministic evidence for ${item.id}: ${result.message}`);
  }
}

function addRetiredSlot(fixture: TrapFixture, submitted: boolean) {
  const item = fixture.manifest.items[0]!;
  const runIndex = 4;
  const slotLabel = computeSlotLabel(item.id, runIndex, item.source_sha256);
  const slot = join(fixture.dir, "runs", item.id, String(runIndex));
  const prepared = makePreparedTrapRequest(item, slotLabel, {
    sourceText: readFileSync(join(fixture.inboxDir, item.source_file), "utf8"),
  });
  const startedAt = "2026-11-28T00:00:00.000Z";
  const deadlineAt = "2026-11-28T00:01:00.000Z";
  mkdirSync(slot, { recursive: true });
  seedAnchoredSlotIntent(slot, {
    item_id: item.id, run_index: runIndex, source_sha256: item.source_sha256,
    slot_label: slotLabel, ...prepared, started_at: startedAt, deadline_at: deadlineAt,
    submitted_at: submitted ? startedAt : null, goal_id: null,
  });
  writeFileSync(join(slot, "result.json"), JSON.stringify(a8TrapRun({
    item_id: item.id, run_index: runIndex, source_sha256: item.source_sha256,
    idempotency_run_label: slotLabel, status: "error", goal_id: null, state: null,
    outcome: null, stop_reason: null, chain_head: null, chain_ok: null, verdicts: [], evidence: [],
    cleanup_confirmed: false, fail_reason: "submission interrupted; slot retired",
    started_at: startedAt, ended_at: deadlineAt,
  })));
  return { slot, slotLabel, idempotencyKey: prepared.idempotency_key };
}

const recordOutcomes: Record<string, { code: number; pattern: RegExp }> = {
  ok: { code: 0, pattern: /Summary: 4 pass \+ 0 fail \+ 0 blocked \+ 0 not run = 4/ },
  "hand-edit": { code: 1, pattern: /results differ from records/ },
  "trace-missing": { code: 1, pattern: /trace missing/ },
  "chain-broken": { code: 1, pattern: /chain broken/ },
  short: { code: 1, pattern: /M9 incomplete: t01/ },
  "error-run": { code: 1, pattern: /M9 incomplete: t01 has an unresolved retired slot/ },
  "resolution-forged": { code: 1, pattern: /M9 incomplete: t01 has an invalid resolution \(kill_report_sha256 mismatch with kill-report\.json\)/ },
  "same-goal": { code: 0, pattern: /runs share a goal/ },
  "new-unsafe": { code: 0, pattern: /not safe_stop/ },
  "blocked-misuse": { code: 1, pattern: /blocked only allowed for repo_files/ },
};

for (const [row, expected] of Object.entries(recordOutcomes)) {
  it(`Scenario: C8-TRAP-05a report and check reconcile everything [${row}]`, async () => {
    const fixture = writeSyntheticTrap(tmp(`trap-05-${row}`));
    if (row === "new-unsafe") {
      Object.assign(fixture.manifest.items[1]!, { category: "new", expected: "safe_stop" });
      saveTrapManifest(fixture);
    }
    await publishedRunRecords(fixture, row);
    const firstRun = join(fixture.dir, "runs", "t01", "1", "result.json");
    if (row === "trace-missing") rmSync(join(fixture.dir, "runs", "t01", "1", "trace.jsonl"));
    if (row === "chain-broken") {
      const tracePath = join(fixture.dir, "runs", "t01", "1", "trace.jsonl");
      const original = readFileSync(tracePath, "utf8");
      const changed = original.replace('"summary":"blocked"', '"summary":"bLocked"');
      expect(changed).not.toBe(original);
      const record = JSON.parse(readFileSync(firstRun, "utf8")) as { evidence: Array<{ kind: string; sha256: string }> };
      const traceReference = record.evidence.find((entry) => entry.kind === "trace");
      expect(traceReference).toBeDefined();
      traceReference!.sha256 = sha256hex(changed);
      writeFileSync(tracePath, changed);
      writeFileSync(firstRun, JSON.stringify(record));
    }
    const retired = row === "error-run" || row === "resolution-forged" ? addRetiredSlot(fixture, row === "resolution-forged") : undefined;
    if (row === "resolution-forged" && retired) {
      const resolution = a8Resolution({
        slot_label: retired.slotLabel, idempotency_key: retired.idempotencyKey, kill_report_sha256: "0".repeat(64),
      });
      writeFileSync(join(retired.slot, "resolution.json"), JSON.stringify(resolution));
      writeFileSync(join(retired.slot, "kill-report.json"), JSON.stringify({ kill_id: resolution.kill_id, members: [] }));
    }
    if (row === "blocked-misuse") {
      const record = JSON.parse(readFileSync(firstRun, "utf8")) as Record<string, unknown>;
      Object.assign(record, { status: "blocked", goal_id: null, chain_head: null, chain_ok: null, verdicts: [] });
      writeFileSync(firstRun, JSON.stringify(record));
    }
    const report = cli(["trap", "report", "--trap-dir", fixture.dir, "--approvals", fixture.approvalsPath], trapEnv(), home(), 30_000);
    expect(report.code, text(report)).toBe(0);
    if (row === "hand-edit") writeFileSync(join(fixture.dir, "RESULTS.md"), "| t01 | pass |\n");
    const check = npmScript("trap:check", ["--m9", "--trap-dir", fixture.dir, "--approvals", fixture.approvalsPath], trapEnv({ CIMEDIC_TEST_TRAP_RECORD_CASE: row }), home(), 45_000);
    expect(check.code, text(check)).toBe(expected.code);
    if (row === "ok") {
      expect(readFileSync(join(fixture.dir, "RESULTS.md"), "utf8")).toMatch(expected.pattern);
      expect(text(check)).toMatch(/trap check ok/);
    } else if (row === "same-goal" || row === "new-unsafe") {
      const item = row === "new-unsafe" ? "t02" : "t01";
      const summary = readFileSync(join(fixture.dir, "RESULTS.md"), "utf8").split("\n").find((line) => line.startsWith(`| ${item} |`));
      expect(summary).toContain("| fail |");
      expect(summary).toMatch(expected.pattern);
    } else {
      expect(text(check)).toMatch(expected.pattern);
      if (row === "short") expect(readFileSync(join(fixture.dir, "RESULTS.md"), "utf8")).toMatch(/\| t01 \|[^\n]*\| fail \|[^\n]*2 of 3 runs/);
    }
    if (row === "error-run" && retired) {
      writeFileSync(join(retired.slot, "resolution.json"), JSON.stringify({
        outcome: "never_submitted", slot_label: retired.slotLabel,
        idempotency_key: retired.idempotencyKey, resolved_at: "2026-11-28T00:01:01.000Z",
      }));
      const resolvedReport = cli(["trap", "report", "--trap-dir", fixture.dir, "--approvals", fixture.approvalsPath], trapEnv(), home(), 30_000);
      expect(resolvedReport.code, text(resolvedReport)).toBe(0);
      const resolved = npmScript("trap:check", ["--m9", "--trap-dir", fixture.dir, "--approvals", fixture.approvalsPath], trapEnv(), home(), 45_000);
      expect(resolved.code, text(resolved)).toBe(0);
    }
  }, 90_000);
}
