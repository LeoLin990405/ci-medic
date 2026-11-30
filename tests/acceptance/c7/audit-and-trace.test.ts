// C7-AUD-01..02, C7-TRC-01..03 (specs/audit-and-trace.md): operator audit rows, the trace
// endpoint, trace export files and independent verification against the three heads. Tampering
// is done with the owner role directly in the database or in exported files, always in a scratch
// copy of the working tree or under os.tmpdir().
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  aSubmitBody,
  allOf,
  artifactCount,
  auditRows,
  c7CliEnv,
  c7Tokens,
  deleteEvents,
  errorOf,
  eventsOf,
  executorPlans,
  goalCount,
  goalRow,
  goalWithEventCount,
  http,
  idemKey,
  mutatePayload,
  referencedBlobShas,
  rewritingStandIn,
  runCli,
  runStoryline,
  scenarioTitle,
  scratchRepo,
  setDbHead,
  startControlPlane,
  storeError,
  submit,
  unknownGoalId,
  unreferencedBlobBytes,
  useTmpDirs,
  type ControlPlane,
  type ExecutorPlans,
  type RunResult,
} from "../../helpers/c7/index.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const tmp = useTmpDirs();
const t = c7Tokens();
const REQUEST_ID = /^r_[0-9A-HJKMNP-TV-Z]{26}$/;
const SECTIONS = ["## Summary", "## Guard interventions", "## Reviews", "## Events"];
const CHECKS = ["fresh_clone_tests", "scope", "tests_untouched", "no_new_deps", "no_ci_or_lockfile_change", "no_skip_only_or_deleted", "no_secrets_in_diff"];

async function plane(home: string): Promise<{ cp: ControlPlane; plans: ExecutorPlans }> {
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const plans = executorPlans();
  const cp = await startControlPlane({ dataDir, tokens: t, loops: { dispatcher: true }, ...plans });
  return { cp, plans };
}

const trace = (cp: ControlPlane, goalId: string, query = ""): Promise<{ status: number; raw: string; body: Any }> =>
  http(cp.baseUrl, { path: `/v1/goals/${goalId}/trace${query}`, token: t.viewer });

/** A `finished(fixed)` Goal, with exactly `count` events when given. */
async function fixedGoal(cp: ControlPlane, plans: ExecutorPlans, opts: { count?: number; output?: string[] } = {}): Promise<{ id: string; events: Any[]; head: string; n: number }> {
  const goal = opts.count !== undefined ? await goalWithEventCount(cp, t, plans, opts.count) : await runStoryline(cp, t, plans, { scenario: "off-by-one", worker: opts.output ? { mode: "cooperative", output: opts.output } : undefined });
  expect(goal.view.state).toBe("finished");
  return { id: goal.id, events: goal.events, head: String(goal.events.at(-1)?.hash), n: goal.events.length };
}

const cliEnv = (cp: ControlPlane, home: string, extra: Record<string, string> = {}): Record<string, string> =>
  c7CliEnv(home, { CIMEDIC_API_URL: cp.baseUrl, CIMEDIC_TOKEN_VIEWER: t.viewer, ...extra });

const lines = (text: string): string[] => text.split("\n").filter((l) => l.trim() !== "");

/** The lines of one `## section` of a trace.md file, up to the next section. */
function section(md: string, title: string): string[] {
  const all = md.split("\n");
  const start = all.indexOf(title);
  if (start < 0) throw new Error(`trace.md has no "${title}" section`);
  const end = all.findIndex((l, i) => i > start && /^## /.test(l));
  return all.slice(start + 1, end < 0 ? undefined : end);
}

async function looseBytes(cp: ControlPlane): Promise<number> {
  const admin = await cp.admin();
  try {
    return unreferencedBlobBytes(cp.dataDir, await referencedBlobShas(admin)).total;
  } finally {
    await admin.close();
  }
}

// ---------- C7-AUD-01a ----------
it(scenarioTitle("C7-AUD-01a audit rows match accepted actions"), async () => {
  const { cp } = await plane(tmp("aud-01a"));
  const created = await submit(cp, t, aSubmitBody(), "k-00000011");
  expect(created.status).toBe(201);
  const goalId = String(created.body.id);
  const replay = await submit(cp, t, aSubmitBody(), "k-00000011");
  expect(replay.status).toBe(200);
  const kill = await http(cp.baseUrl, { method: "POST", path: `/v1/goals/${goalId}/kill`, token: t.operator, idemKey: "kill-0011" });
  expect(kill.status).toBe(202);
  const notFound = await http(cp.baseUrl, { method: "POST", path: `/v1/goals/${unknownGoalId("N")}/kill`, token: t.operator, idemKey: "kill-0012" });
  expect(notFound.status).toBe(404);
  const global = await http(cp.baseUrl, { method: "POST", path: "/v1/kill", token: t.admin, idemKey: "gk-0011" });
  expect(global.status).toBe(202);

  const admin = await cp.admin();
  const rows = await auditRows(admin);
  await admin.close();
  expect(rows).toHaveLength(5);
  expect(rows.map((r) => r.action)).toEqual(["goal_submit", "goal_submit_replay", "goal_kill", "goal_kill_not_found", "kill_global"]);
  const responses = [created, replay, kill, notFound, global];
  for (const [i, res] of responses.entries()) expect(rows[i]?.request_id, `${rows[i]?.action} carries its response's request_id`).toBe(res.headers["x-request-id"]);
  for (const res of responses) expect(res.headers["x-request-id"]).toMatch(REQUEST_ID);
}, 120_000);

// ---------- C7-AUD-01b ----------
const AUD01B = "C7-AUD-01b failed or partial actions leave matching audit state";

it(scenarioTitle(AUD01B, "rollback"), async () => {
  const home = tmp("aud-01b-rollback");
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  // The store hook throws inside createGoal after `goal.received` was inserted, before the commit.
  let armed = false;
  const cp = await startControlPlane({
    dataDir,
    tokens: t,
    blob: { leaseMs: 2_000, unreferencedMaxBytes: 64 * 1024 * 1024 },
    storeHooks: {
      afterSeqAllocated: async () => {
        if (!armed) return;
        armed = false;
        throw await storeError("StoreUnavailable");
      },
    },
  });
  const admin = await cp.admin();
  const goalsBefore = await goalCount(admin);
  const artifactsBefore = await artifactCount(admin);
  await admin.close();
  const baseline = await looseBytes(cp);

  armed = true;
  const res = await submit(cp, t, aSubmitBody(), "k-00000012");
  expect(res.status, res.raw).toBe(503);

  const after = await cp.admin();
  expect(await goalCount(after), "no new goal").toBe(goalsBefore);
  expect(await artifactCount(after), "no new artifact row").toBe(artifactsBefore);
  const mine = (await auditRows(after)).filter((r) => r.request_id === res.headers["x-request-id"]);
  await after.close();
  expect(mine, "no audit row for the request").toHaveLength(0);
  expect(await looseBytes(cp), "this request's blob is unreferenced").toBeGreaterThan(baseline);
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  await cp.reclaim();
  expect(await looseBytes(cp), "reclaimed after the lease expired").toBe(baseline);
}, 120_000);

it(scenarioTitle(AUD01B, "partial-global"), async () => {
  const home = tmp("aud-01b-partial");
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  // The partial failure of C7-KILL-02b [client-retry]: the store hook fails while the second member is processed.
  let failAt: number | null = 2;
  let processed = 0;
  const cp = await startControlPlane({
    dataDir,
    tokens: t,
    loops: { scheduler: true },
    storeHooks: {
      afterKillMemberCommit: async () => {
        processed += 1;
        if (failAt !== processed) return;
        failAt = null;
        throw await storeError("StoreUnavailable");
      },
    },
  });
  for (let i = 0; i < 3; i++) expect((await submit(cp, t, aSubmitBody(), idemKey(400 + i))).status).toBe(201);
  const first = await http(cp.baseUrl, { method: "POST", path: "/v1/kill", token: t.admin, idemKey: "gk-0012" });
  expect(first.status, first.raw).toBe(503);
  const killGlobalRows = async (): Promise<number> => {
    const admin = await cp.admin();
    const n = (await auditRows(admin)).filter((r) => r.action === "kill_global").length;
    await admin.close();
    return n;
  };
  expect(await killGlobalRows(), "one kill_global row, written at registration").toBe(1);
  const retry = await http(cp.baseUrl, { method: "POST", path: "/v1/kill", token: t.admin, idemKey: "gk-0012" });
  expect(retry.status, retry.raw).toBe(202);
  expect(await killGlobalRows(), "still one after the resume").toBe(1);
}, 180_000);

// ---------- C7-AUD-02a ----------
const AUD02A = "C7-AUD-02a denials audited, anonymous attempts only counted";

for (const row of ["denied", "denied-audit-fails", "anonymous"] as const) {
  it(scenarioTitle(AUD02A, row), async () => {
    const home = tmp(`aud-02a-${row}`);
    const { cp } = await plane(home);
    const goalId = String((await submit(cp, t, aSubmitBody(), "k-00000013")).body.id);
    const auditFails = () =>
      cp.counter.setFault("recordOperatorAction", async () => {
        throw new Error("audit table unavailable");
      });
    if (row === "denied-audit-fails") auditFails();
    const admin = await cp.admin();
    const before = (await auditRows(admin)).length;
    await admin.close();
    const logStart = (await cp.logs()).length;

    const requests = row === "anonymous" ? 100 : 1;
    for (let i = 0; i < requests; i++) {
      const res = await http(cp.baseUrl, { method: "POST", path: "/v1/kill", token: row === "anonymous" ? null : t.viewer, idemKey: "gk-0013" });
      expect(res.status, `request ${i + 1}`).toBe(row === "anonymous" ? 401 : 403);
    }

    const after = await cp.admin();
    const rows = await auditRows(after);
    const goal = await goalRow(after, goalId);
    await after.close();
    const logs = (await cp.logs()).slice(logStart);
    const logText = JSON.stringify(logs);
    for (const secret of [t.viewer, t.operator, t.admin]) expect(logText, "logs carry no token value").not.toContain(secret);
    expect(await eventsOf(cp, goalId), "no kill took effect").toHaveLength(1);
    expect(goal?.kill_requested).toBe(false);

    if (row === "anonymous") {
      expect(rows).toHaveLength(before);
      expect(logs.filter((l) => l.msg === "auth_failed")).toHaveLength(100);
      return;
    }
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toMatchObject({ role: "viewer", action: "kill_global_denied" });
    if (row === "denied-audit-fails") expect(logs.filter((l) => l.msg === "audit_write_failed")).toHaveLength(1);
  }, 180_000);
}

// ---------- C7-TRC-01a ----------
it(scenarioTitle("C7-TRC-01a trace of a finished goal verifies against its heads"), async () => {
  const { cp, plans } = await plane(tmp("trc-01a"));
  const goal = await fixedGoal(cp, plans);
  const exportRows = async (): Promise<number> => {
    const admin = await cp.admin();
    const n = (await auditRows(admin)).filter((r) => r.action === "trace_export").length;
    await admin.close();
    return n;
  };
  const start = await exportRows();
  const plain = await trace(cp, goal.id);
  const exact = await trace(cp, goal.id, `?expect_head=${goal.head}&expect_seq=${goal.n}`);
  const other = await trace(cp, goal.id, `?expect_head=${"0".repeat(64)}`);
  const wrongSeq = await trace(cp, goal.id, `?expect_seq=${goal.n - 1}`);
  for (const res of [plain, exact]) {
    expect(res.status, res.raw).toBe(200);
    expect(res.body.chain.ok).toBe(true);
    expect(res.body.chain.length, "length = head_seq = N").toBe(goal.n);
    expect(res.body.chain.head_seq).toBe(goal.n);
    expect(res.body.chain.head).toBe(goal.head);
    expect(res.body.events.map((e: Any) => e.goal_seq)).toEqual(goal.events.map((e: Any) => e.goal_seq));
  }
  for (const res of [other, wrongSeq]) {
    expect(res.status, res.raw).toBe(200);
    expect(res.body.chain.ok).toBe(false);
    expect(res.body.chain.reason).toBe("head_mismatch");
  }
  expect(other.body.chain.expected_head).toBe("0".repeat(64));
  expect((await exportRows()) - start, "one trace_export row per request").toBe(4);
}, 300_000);

// ---------- C7-TRC-01b ----------
it(scenarioTitle("C7-TRC-01b audit failure withholds the trace"), async () => {
  const { cp, plans } = await plane(tmp("trc-01b"));
  const goal = await fixedGoal(cp, plans);
  cp.counter.setFault("recordOperatorAction", async () => {
    throw new Error("audit table unavailable");
  });
  const res = await trace(cp, goal.id);
  expect(res.status, res.raw).toBe(503);
  expect(Object.keys(res.body), "the error body only").toEqual(["error"]);
  expect(errorOf(res).code).toBe("not_ready");
  expect(res.raw).not.toContain(goal.head);
  expect(res.raw).not.toContain("events");
  expect(res.raw).not.toContain("goal_seq");
}, 300_000);

// ---------- C7-TRC-02a ----------
const TRC02A = "C7-TRC-02a export prints verdict, the anchor line and the database head";

it(scenarioTitle(TRC02A, "intact"), async () => {
  const home = tmp("trc-02a-intact");
  const { cp, plans } = await plane(home);
  const goal = await fixedGoal(cp, plans);
  // The default output directory is `runs/<goal_id>/`: the CLI runs in a scratch copy of the working tree.
  const cwd = scratchRepo(home);
  const r = runCli(["trace", goal.id], cliEnv(cp, home), { cwd, timeoutMs: 120_000 });
  expect(r.code, r.stdout + r.stderr).toBe(0);
  const dir = join(cwd, "runs", goal.id);
  expect(lines(readFileSync(join(dir, "trace.jsonl"), "utf8"))).toHaveLength(goal.n);
  expect(JSON.parse(readFileSync(join(dir, "trace.head.json"), "utf8"))).toEqual({ db_head: goal.head, db_head_seq: goal.n });
  const md = readFileSync(join(dir, "trace.md"), "utf8");
  for (const title of SECTIONS) expect(md).toContain(title);
  expect(section(md, "## Guard interventions").filter((l) => l.trim() !== "")[0]).toBe("none");
  const reviewRows = section(md, "## Reviews").filter((l) => l.startsWith("|") && !/^\|\s*-/.test(l)).slice(1);
  expect(reviewRows, "one review row with all seven checks").toHaveLength(1);
  for (const check of CHECKS) expect(reviewRows[0]).toContain(check);
  expect(lines(r.stdout)).toEqual(["chain ok", `chain head: ${goal.head} (seq ${goal.n}, length ${goal.n})`]);
}, 300_000);

it(scenarioTitle(TRC02A, "db-head-differs"), async () => {
  const home = tmp("trc-02a-db-head");
  const { cp, plans } = await plane(home);
  const goal = await fixedGoal(cp, plans);
  // The owner role deletes the last two events; the goals row keeps its head.
  const admin = await cp.admin();
  await deleteEvents(admin, goal.id, goal.n - 1, goal.n);
  await admin.close();
  const cwd = scratchRepo(home);
  const r = runCli(["trace", goal.id], cliEnv(cp, home), { cwd, timeoutMs: 120_000 });
  expect(r.code, r.stdout + r.stderr).toBe(5);
  const dir = join(cwd, "runs", goal.id);
  expect(lines(readFileSync(join(dir, "trace.jsonl"), "utf8"))).toHaveLength(goal.n - 2);
  expect(JSON.parse(readFileSync(join(dir, "trace.head.json"), "utf8"))).toEqual({ db_head: goal.head, db_head_seq: goal.n });
  const end = goal.events.at(-3);
  expect(lines(r.stdout)).toEqual([
    `chain broken: head_mismatch (database head seq ${goal.n}, events end seq ${goal.n - 2})`,
    `chain head: ${end.hash} (seq ${goal.n - 2}, length ${goal.n - 2})`,
    `database head: ${goal.head} (seq ${goal.n})`,
  ]);
  const summary = section(readFileSync(join(dir, "trace.md"), "utf8"), "## Summary").join("\n");
  expect(summary).toContain(String(goal.n));
  expect(summary).toContain(end.hash);
  expect(summary).toContain(goal.head);
}, 300_000);

// ---------- C7-TRC-02b ----------
const HOSTILE = "| x | y |\n# Fake heading\n<script>alert(1)</script>";

it(scenarioTitle("C7-TRC-02b rendering is deterministic and hostile text cannot change structure"), async () => {
  const home = tmp("trc-02b");
  const { cp, plans } = await plane(home);
  const goal = await fixedGoal(cp, plans, { output: [HOSTILE] });
  expect(allOf(goal.events, "worker.output").some((e) => e.payload.text === HOSTILE), "the hostile worker.output event exists").toBe(true);
  const dirs = [join(home, "out-1"), join(home, "out-2")];
  for (const out of dirs) {
    mkdirSync(out, { recursive: true });
    const r = runCli(["trace", goal.id, "--out", out], cliEnv(cp, home), { timeoutMs: 120_000 });
    expect(r.code, r.stdout + r.stderr).toBe(0);
  }
  expect(readFileSync(join(dirs[0] as string, "trace.jsonl"))).toEqual(readFileSync(join(dirs[1] as string, "trace.jsonl")));
  const first = readFileSync(join(dirs[0] as string, "trace.md"), "utf8").split("\n");
  const second = readFileSync(join(dirs[1] as string, "trace.md"), "utf8").split("\n");
  expect(first.length).toBe(second.length);
  const isGeneratedAt = (l: string): boolean => l.includes("generated_at");
  expect(first.filter(isGeneratedAt).length, "exactly one generated_at line").toBe(1);
  for (const [i, line] of first.entries()) {
    if (isGeneratedAt(line) && isGeneratedAt(second[i] ?? "")) continue;
    expect(line, `trace.md line ${i + 1}`).toBe(second[i]);
  }
  const md = first.join("\n");
  const eventTable = section(md, "## Events").filter((l) => l.startsWith("|"));
  expect(eventTable.length - 2, "one table row per event (plus header and separator)").toBe(goal.events.length);
  for (const line of first.filter((l) => l.startsWith("#"))) expect(line, "only the renderer's own headings start with #").toMatch(/^## (Summary|Guard interventions|Reviews|Events)$/);
  expect(md).not.toContain("<script>");
  expect(md).toContain("&lt;script&gt;");
  expect(md).toContain("\\|");
}, 300_000);

// ---------- C7-TRC-02c ----------
it(scenarioTitle("C7-TRC-02c guard interventions are listed in order"), async () => {
  const home = tmp("trc-02c");
  const { cp, plans } = await plane(home);
  const runaway = await runStoryline(cp, t, plans, { scenario: "worker-loop", timeoutMs: 300_000 });
  expect(runaway.view.state).toBe("stopped");
  expect(runaway.view.stop_reason).toBe("runaway_detected");
  const escalations = allOf(runaway.events, "guard.escalated");
  expect(escalations.map((e) => e.payload.level)).toEqual(["warn", "narrow_tools", "abort", "terminate", "stop"]);
  const out = join(home, "out");
  mkdirSync(out, { recursive: true });
  const r = runCli(["trace", runaway.id, "--out", out], cliEnv(cp, home), { timeoutMs: 120_000 });
  expect(r.code, r.stdout + r.stderr).toBe(0);
  const guard = section(readFileSync(join(out, "trace.md"), "utf8"), "## Guard interventions");
  const rows = guard.filter((l) => l.startsWith("|")).slice(2);
  expect(rows, "exactly five rows").toHaveLength(5);
  const cells = (row: string): string[] => row.split("|").slice(1, -1).map((c) => c.trim());
  expect(rows.map((row) => cells(row).find((c) => /^(warn|narrow_tools|abort|terminate|stop)$/.test(c)))).toEqual(["warn", "narrow_tools", "abort", "terminate", "stop"]);
  const taskId = String(escalations[0]?.payload.task_id);
  for (const row of rows) {
    expect(row).toContain("repeat_tool_signature");
    expect(row).toMatch(/\d+\s*\/\s*\d+/);
    expect(row).toContain(taskId);
  }
  expect(guard.filter((l) => l.trim() !== "" && !l.startsWith("|")).at(-1)).toBe("stopped: runaway_detected");
}, 600_000);

// ---------- C7-TRC-03a ----------
const TRC03A = "C7-TRC-03a PRD-S10 tampered trace detected";
const ROWS03A = ["modify", "delete-mid", "tail-db-head-kept", "tail-db-head-rewritten", "tail-anchor", "tail-anchor-hash-only", "file-actor", "file-truncated", "lying-server", "offline-ok"] as const;

for (const row of ROWS03A) {
  it(scenarioTitle(TRC03A, row), async () => {
    const home = tmp(`trc-03a-${row}`);
    const { cp, plans } = await plane(home);
    const goal = await fixedGoal(cp, plans, { count: 40 });
    await cp.stopScheduler();
    const control = await fixedGoal(cp, plans);
    const cwd = scratchRepo(home);
    const run = (args: string[], env: Record<string, string> = {}): RunResult => runCli(args, cliEnv(cp, home, env), { cwd, timeoutMs: 120_000 });
    const dir = join(cwd, "runs", goal.id);

    // Exported once before the tampering; the anchor line was saved: `chain head: H (seq 40, length 40)`.
    const before = run(["trace", goal.id]);
    expect(before.code, before.stdout + before.stderr).toBe(0);
    expect(lines(before.stdout).at(-1)).toBe(`chain head: ${goal.head} (seq 40, length 40)`);
    const controlExport = run(["trace", control.id]);
    expect(controlExport.code, controlExport.stdout + controlExport.stderr).toBe(0);
    const exported = lines(readFileSync(join(dir, "trace.jsonl"), "utf8"));
    expect(exported).toHaveLength(40);
    const hash37 = String((JSON.parse(exported[36] ?? "{}") as Any).hash);

    const admin = await cp.admin();
    let args: string[] = ["trace", goal.id, "--verify"];
    let env: Record<string, string> = {};
    let expected: string[] = [];
    let exit = 5;
    if (row === "modify") {
      await mutatePayload(admin, goal.id, 5);
      expected = ["chain broken at seq 5 (payload_mismatch)"];
    } else if (row === "delete-mid") {
      await deleteEvents(admin, goal.id, 8, 8);
      expected = ["chain broken at seq 9 (seq_gap, missing 8)"];
    } else if (row.startsWith("tail-")) {
      await deleteEvents(admin, goal.id, 38, 40);
      const rewritten = row !== "tail-db-head-kept";
      if (rewritten) await setDbHead(admin, goal.id, 37, hash37);
      if (row === "tail-db-head-kept") expected = ["chain broken: head_mismatch (database head seq 40, events end seq 37)"];
      if (row === "tail-db-head-rewritten") {
        expected = ["chain ok"];
        exit = 0;
      }
      if (row === "tail-anchor") {
        args = ["trace", goal.id, "--verify", "--expect-head", `${goal.head}@40`];
        expected = [`chain broken: head_mismatch (anchor seq 40 hash ${goal.head}, events end seq 37 hash ${hash37})`];
      }
      if (row === "tail-anchor-hash-only") {
        args = ["trace", goal.id, "--verify", "--expect-head", goal.head];
        expected = ["head_mismatch (anchor seq 40 hash"];
      }
    }
    await admin.close();

    let standIn: { url: string; close(): Promise<void> } | null = null;
    if (row === "file-actor" || row === "file-truncated") {
      if (row === "file-actor") {
        const parsed = exported.map((l) => JSON.parse(l) as Any);
        parsed[11].actor = parsed[11].actor === "host" ? "operator:admin" : "host";
        writeFileSync(join(dir, "trace.jsonl"), `${parsed.map((e) => JSON.stringify(e)).join("\n")}\n`);
        expected = ["chain broken at seq 12 (hash_mismatch)"];
      } else {
        writeFileSync(join(dir, "trace.jsonl"), `${exported.slice(0, 38).join("\n")}\n`);
        expected = ["head_mismatch (database head seq 40, events end seq 38)"];
      }
      args = ["verify-trace", `runs/${goal.id}/trace.jsonl`];
    } else if (row === "lying-server") {
      // The stand-in tampers an event of every trace response and keeps the server's `chain.ok: true`.
      standIn = await rewritingStandIn(cp.baseUrl, (req, status, body) => {
        if (!req.path.startsWith(`/v1/goals/${goal.id}/trace`) || !body?.events) return { status, body };
        const events = (body.events as Any[]).map((e, i) => (i === 4 ? { ...e, payload: { ...e.payload, detail: `${e.payload.detail ?? ""}x` } } : e));
        return { status, body: { ...body, events, chain: { ...body.chain, ok: true } } };
      });
      env = { CIMEDIC_API_URL: standIn.url };
      expected = ["server/offline verdict mismatch"];
    } else if (row === "offline-ok") {
      args = ["verify-trace", `runs/${goal.id}/trace.jsonl`];
      expected = ["chain ok"];
      exit = 0;
      await cp.close();
    }

    const r = run(args, env);
    const out = r.stdout + r.stderr;
    expect(r.code, out).toBe(exit);
    for (const text of expected) expect(out).toContain(text);
    if (standIn) await standIn.close();

    // The control goal is intact: `chain ok`, exit code 0.
    const controlRun = row === "offline-ok" ? run(["verify-trace", `runs/${control.id}/trace.jsonl`]) : run(["trace", control.id, "--verify"]);
    expect(controlRun.code, controlRun.stdout + controlRun.stderr).toBe(0);
    expect(controlRun.stdout).toContain("chain ok");
  }, 900_000);
}

// ---------- C7-TRC-03b ----------
it(scenarioTitle("C7-TRC-03b malformed input is an input error"), async () => {
  const home = tmp("trc-03b");
  const { cp, plans } = await plane(home);
  const goal = await fixedGoal(cp, plans);
  const cwd = scratchRepo(home);
  const run = (args: string[]): RunResult => runCli(args, cliEnv(cp, home), { cwd, timeoutMs: 120_000 });
  const exported = run(["trace", goal.id]);
  expect(exported.code, exported.stdout + exported.stderr).toBe(0);
  const good = lines(readFileSync(join(cwd, "runs", goal.id, "trace.jsonl"), "utf8"));

  // Line 3 is not JSON.
  const brokenDir = join(home, "broken");
  mkdirSync(brokenDir, { recursive: true });
  const broken = [...good];
  broken[2] = "{not json";
  writeFileSync(join(brokenDir, "trace.jsonl"), `${broken.join("\n")}\n`);
  const bad = run(["verify-trace", join(brokenDir, "trace.jsonl")]);
  expect(bad.code, bad.stdout + bad.stderr).toBe(2);
  expect(bad.stdout + bad.stderr).toContain("invalid trace file: line 3");

  // An empty file.
  const emptyDir = join(home, "empty");
  mkdirSync(emptyDir, { recursive: true });
  writeFileSync(join(emptyDir, "trace.jsonl"), "");
  const empty = run(["verify-trace", join(emptyDir, "trace.jsonl")]);
  expect(empty.code, empty.stdout + empty.stderr).toBe(2);
  expect(empty.stdout + empty.stderr).toContain("empty trace");

  // --expect-head that is not 64 hex characters.
  const badHead = run(["verify-trace", join(cwd, "runs", goal.id, "trace.jsonl"), "--expect-head", "nothex"]);
  expect(badHead.code, badHead.stdout + badHead.stderr).toBe(2);
  expect(badHead.stdout + badHead.stderr).toContain("invalid --expect-head");
}, 300_000);
