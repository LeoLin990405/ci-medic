import fs, { readFileSync, readdirSync, statSync } from "node:fs";
import net from "node:net";
import childProcess from "node:child_process";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { requireFile, REPO_ROOT } from "../../helpers/repo.js";
import { run } from "../../helpers/proc.js";
import { synth } from "../../helpers/synth.js";
import { indepEventHash, indepPayloadSha256 } from "../../helpers/jcs.js";
import { DB_CASE_MS, loadFactory, storeConfig, useC2 } from "../../helpers/c2/store.js";
import type { GoalTx } from "../../../src/orchestration/ports/event-store.js";
import { draft, evidenceDraft, exitedDraft, newKillId, newRequest, newTask, outputDraft, receivedDraft, startPayload, stoppedDraft, taskCreatedDraft } from "../../helpers/c2/builders.js";
import { append, bound, claim, eventCount, eventRows, expectFailure, failure, finish, inTx, makeCommand, makeGoal, sleep, tableCount } from "../../helpers/c2/workflow.js";

const c2 = useC2();
const rows = (names: string[]) => names.map((row) => ({ row }));

interface VitestReport {
  testResults: Array<{ assertionResults: Array<{ status: string; fullName: string }> }>;
}

const PORT1 = "C2-PORT-01a contract suite runs on postgres and on the fake";
it.each(rows(["postgres", "fake"]))(`Scenario: ${PORT1} [$row]`, async ({ row }) => {
  await loadFactory();
  requireFile("tests/contract/event-store");
  const args = row === "postgres" ? ["vitest", "run", "tests/contract/event-store"] : ["vitest", "run", "tests/contract/event-store", "-t", "@portable", "--project", "fake"];
  const outputFile = join(c2.tmp(`port01-${row}`), "report.json");
  const r = run("npx", [...args, "--reporter=json", `--outputFile=${outputFile}`], { cwd: REPO_ROOT, timeoutMs: 600000 });
  expect(r.code, r.stderr.slice(0, 2000)).toBe(0);
  const report = JSON.parse(readFileSync(outputFile, "utf8")) as VitestReport;
  const cases = report.testResults.flatMap((f) => f.assertionResults);
  expect(cases.length).toBeGreaterThan(0);
  expect(cases.filter((c) => c.status !== "passed")).toEqual([]);
  if (row === "postgres") expect(cases.every((c) => c.fullName.includes("[postgres]"))).toBe(true);
  else expect(cases.length).toBeGreaterThanOrEqual(25);
}, 600000);

const PORT2 = "C2-PORT-02a errors carry no input values";
it.each(rows(["invalid", "driver", "conflict", "caller"]))(`Scenario: ${PORT2} [$row]`, async ({ row }) => {
  const secret = synth.known(`port02-${row}`);
  if (row === "driver") {
    const ctx = await c2.setup();
    const F = await loadFactory();
    const url = new URL(ctx.db.appUrl);
    url.username = "app";
    url.password = secret;
    url.port = "1";
    const store = F.create("postgres", storeConfig({ appUrl: url.toString() }, { dataDir: ctx.dataDir }));
    const e = await expectFailure("StoreUnavailable", () => store.getGoal("g_00000000000000000000000000"));
    expect(e.text).not.toContain(secret);
    expect(e.text).not.toContain(ctx.db.appUrl);
    return;
  }
  const ctx = await c2.setup({ knownSecrets: [secret] });
  const g = await makeGoal(ctx);
  const c = await makeCommand(g);
  const claimed = await claim(c);
  if (row === "invalid") {
    const d = exitedDraft(bound(c, claimed));
    delete d.payload.exit_code;
    d.payload.detail = secret;
    const e = await expectFailure("InvalidEvent", () => ctx.store.completeCommand(c.outbox, claimed.claim_token, [d]));
    expect(e.text).toContain("/payload/exit_code");
    expect(e.text).not.toContain(secret);
  } else if (row === "conflict") {
    const d = outputDraft(bound(c, claimed));
    await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [d]);
    d.payload.text = secret;
    const e = await expectFailure("IdempotencyConflict", () => ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [d]));
    expect(e.text).toContain(d.idem_key);
    expect(e.text).not.toContain(secret);
  } else {
    class Boom extends Error {}
    const boom = new Boom("caller rollback");
    const before = await eventRows(ctx.store, g.id);
    const e = await failure(() => inTx(g, async (tx) => { await tx.appendEvents([draft("agent.turn.started", { cause: g.cause })]); throw boom; }));
    expect(e.error).toBe(boom);
    expect(await eventRows(ctx.store, g.id)).toEqual(before);
  }
  const serialized = row === "caller" ? "" : (await failure(async () => {
    if (row === "invalid") {
      const d = exitedDraft(bound(c, claimed));
      delete d.payload.exit_code;
      d.payload.detail = secret;
      await ctx.store.completeCommand(c.outbox, claimed.claim_token, [d]);
    }
    if (row === "conflict") {
      const d = outputDraft(bound(c, claimed), 1, secret);
      await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [d]);
    }
  })).text;
  expect(serialized).not.toContain(secret);
  expect(serialized).not.toContain(REPO_ROOT);
  expect(serialized).not.toMatch(/\n\s*at\s/);
}, DB_CASE_MS);

const PORT3 = "C2-PORT-03a pipeline rules at every entry point";
it.each(rows(["seven-entries", "structural", "free-text-long", "structural-long", "float-allowed", "float-forbidden", "unsafe-int", "audit-meta", "artifact-binary", "non-json"]))(`Scenario: ${PORT3} [$row]`, async ({ row }) => {
  const secret = synth.known(`port03-${row}`);
  const ctx = await c2.setup({ knownSecrets: [secret] });
  if (row === "artifact-binary") {
    await expectFailure("artifact_not_utf8", () => ctx.store.putBlob(Buffer.from([0xff, 0xfe, 0xfd])));
    expect(readdirSync(ctx.dataDir, { recursive: true }).filter((p) => statSync(join(ctx.dataDir, p)).isFile())).toEqual([]);
    expect(await tableCount(ctx, "artifacts")).toBe(0);
    return;
  }
  if (row === "audit-meta") {
    const valid = { role: "admin", action: "kill_global", target: "*", request_id: newRequest(), kill_id: newKillId() };
    for (const value of [{ ...valid, role: "root" }, { ...valid, target: "../x" }, { ...valid, request_id: secret }]) await expectFailure("InvalidEvent", () => ctx.store.recordOperatorAction(value));
    expect(await tableCount(ctx, "operator_audit")).toBe(0);
    return;
  }
  if (row === "seven-entries") {
    const kGoal = await ctx.store.createGoal({ draft: receivedDraft({ externalRef: "seven-entries-0001", objective: `objective ${secret}` }), artifacts: [] }, { max_active: 5 });
    const goalId = kGoal.goal.id;
    const cause = kGoal.events[0].id;
    const holder = "host-a";
    const acquired = await ctx.store.acquireLease(goalId, holder, 60000);
    expect(acquired).not.toBeNull();
    const lease = { holder, epoch: acquired.epoch };
    const task = newTask();
    const command = await ctx.store.withGoalTx(goalId, lease, async (tx: GoalTx) => {
      const [created] = await tx.appendEvents([taskCreatedDraft(task, cause, "worker", { objective: `task ${secret}` })]);
      expect(created?.payload.objective).toBe("task [REDACTED:known_secret]");
      await tx.upsertTaskProjection({
        id: task, goal_id: goalId, role: "worker", step_id: null, plan_version: 0, executor: "mock",
        objective: created.payload.objective, scope_globs: ["src/**"], state: "pending", attempt: 1,
        retry_of: null, result: null, failure: null,
      });
      return tx.enqueueCommand({ kind: "start_worker", task_id: task, payload: startPayload(task, { objective: `command ${secret}` }), idem_key: `start_worker:${task}` });
    });
    const outbox = command.outbox_id ?? command.id;
    const [claimed] = await ctx.store.claimCommands({ holder: "host-a", kinds: ["start_worker"], limit: 1, lease_ms: 60000 });
    await ctx.store.failCommand(outbox, claimed.claim_token, { retry_in_ms: 1, error: `failure ${secret}` });
    await sleep(20);
    const [reclaimed] = await ctx.store.claimCommands({ holder: "host-a", kinds: ["start_worker"], limit: 1, lease_ms: 60000 });
    const b = { task, outbox, cause, token: reclaimed.claim_token };
    await ctx.store.appendCommandEvents(outbox, reclaimed.claim_token, [outputDraft(b, 1, `output ${secret}`)]);
    await ctx.store.putArtifact(goalId, "ci_log", Buffer.from(`artifact ${secret}`));
    await ctx.store.withGoalTx(goalId, lease, async (tx: GoalTx) => {
      const stopped = stoppedDraft(cause, "internal_error");
      stopped.payload.summary = `stop ${secret}`;
      await tx.appendEvents([stopped]);
      await tx.updateGoalProjection({ state: "stopped", stop_reason: "internal_error" });
    });
    let text = "";
    for (const table of ["goals", "events", "tasks", "outbox", "operator_audit", "artifacts", "artifact_refs"]) text += JSON.stringify((await ctx.db.owner.query(`SELECT * FROM ${table}`)).rows);
    const walk = (dir: string): void => {
      for (const p of readdirSync(dir, { recursive: true })) {
        const full = join(dir, p);
        if (statSync(full).isFile()) text += readFileSync(full).toString("utf8");
      }
    };
    walk(ctx.dataDir);
    expect(text).not.toContain(secret);
    expect(text.split("[REDACTED:known_secret]").length - 1).toBeGreaterThanOrEqual(7);
    return;
  }
  const g = await makeGoal(ctx);
  const c = await makeCommand(g);
  const claimed = await claim(c);
  const b = bound(c, claimed);
  if (row === "structural") {
    await expectFailure("secret_in_structural_field", () => append(g, [taskCreatedDraft(newTask(), g.cause, "worker", { scope_globs: [secret] })]));
  } else if (row === "free-text-long") {
    const d = outputDraft(b, 1, "x".repeat(10240));
    const [stored] = await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [d]);
    expect(Buffer.byteLength(stored.payload.text)).toBeLessThanOrEqual(4096);
    expect(stored.payload.truncated).toBe(true);
  } else if (row === "structural-long") {
    const d = outputDraft(b);
    d.idem_key = "x".repeat(400);
    await expectFailure("InvalidEvent", () => ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [d]));
  } else {
    const exit = exitedDraft(b, row === "float-allowed" ? "exited" : "crashed");
    if (row === "float-forbidden") exit.payload.duration_ms = 1.5;
    if (row === "unsafe-int") exit.payload.duration_ms = 2 ** 53;
    if (row === "non-json") {
      for (const value of [10n, () => 1]) {
        const d = outputDraft(b);
        d.payload.text = value;
        await expectFailure("InvalidEvent", () => ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [d]));
      }
    } else if (row === "float-allowed") {
      const evidence = evidenceDraft(b, { worker_report: { subtype: "success", num_turns: 1, cost_usd: 0.41 } });
      await ctx.store.completeCommand(c.outbox, claimed.claim_token, [exit, evidence]);
      const events = await eventRows(ctx.store, g.id);
      const stored = events.find((e) => e.type === "task.evidence");
      expect(stored.payload.worker_report.cost_usd).toBe(0.41);
      expect(indepEventHash(stored)).toBe(stored.hash);
      expect(indepPayloadSha256(stored.payload)).toBe(stored.payload_sha256);
    } else {
      await expectFailure(row === "unsafe-int" ? "number_out_of_range" : "InvalidEvent", () => ctx.store.completeCommand(c.outbox, claimed.claim_token, [exit]));
    }
  }
}, DB_CASE_MS);

const PORT4 = "C2-PORT-04a terminal consistency checks";
it.each(rows(["ok", "projection-only", "event-only", "reason-mismatch", "double", "frozen", "rollback"]))(`Scenario: ${PORT4} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  if (row === "frozen") {
    await finish(g);
    await expectFailure("GoalTerminal", () => inTx(g, (tx) => tx.updateGoalProjection({ state: "stopped", stop_reason: "internal_error" })));
    await inTx(g, (tx) => tx.updateGoalProjection({ spent: { tokens: 5, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 } }));
    expect((await ctx.store.getGoal(g.id)).spent.tokens).toBe(5);
    return;
  }
  const operation = () => inTx(g, async (tx) => {
    if (row === "double") {
      await tx.appendEvents([draft("goal.finished", { cause: g.cause }), stoppedDraft(g.cause)]);
      await tx.updateGoalProjection({ state: "stopped", stop_reason: "kill_switch" });
    } else {
      if (row !== "projection-only") await tx.appendEvents([stoppedDraft(g.cause)]);
      if (row !== "event-only") await tx.updateGoalProjection({ state: "stopped", stop_reason: row === "reason-mismatch" ? "internal_error" : "kill_switch" });
      if (row === "rollback") throw new Error("rollback");
    }
  });
  if (row === "ok") await operation();
  else await expectFailure(row === "rollback" ? "rollback" : "ProjectionMismatch", operation);
  const goal = await ctx.store.getGoal(g.id);
  if (row === "ok") expect(goal).toMatchObject({ state: "stopped", stop_reason: "kill_switch" });
  else expect(goal.state).not.toBe("stopped");
  expect((await eventRows(ctx.store, g.id)).filter((e) => ["goal.finished", "goal.stopped"].includes(e.type))).toHaveLength(row === "ok" ? 1 : 0);
}, DB_CASE_MS);

const FACT = "C2-FACT-01a factory contract for the event store";
it.each(rows(["postgres", "fake", "sqlite", "invalid", "fake-prod", "no-io", "dispose", "test-options-prod"]))(`Scenario: ${FACT} [$row]`, async ({ row }) => {
  const F = await loadFactory();
  if (row === "fake") {
    process.env.NODE_ENV = "test";
    const store = F.create("fake", {});
    expect(typeof store.createGoal).toBe("function");
    expect(typeof store.start).toBe("function");
    expect(typeof store.dispose).toBe("function");
    await store.dispose();
    return;
  }
  if (row === "sqlite") {
    await expectFailure("factory_unknown_kind", () => F.create("sqlite", {}));
    return;
  }
  if (row === "invalid") {
    const e = await expectFailure("factory_invalid_config", () => F.create("postgres", {}));
    expect(e.text).toContain("database_url");
    return;
  }
  if (row === "fake-prod" || row === "test-options-prod") {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const e = await expectFailure(row === "fake-prod" ? "factory_fake_in_production" : "factory_invalid_config", () => F.create(row === "fake-prod" ? "fake" : "postgres", row === "fake-prod" ? {} : { database_url: "postgres://app:x@127.0.0.1/db" }, row === "test-options-prod" ? { hooks: {} } : undefined));
      if (row === "test-options-prod") expect(e.text).toContain("/options");
    } finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; }
    return;
  }
  const ctx = await c2.setup({ noStart: true });
  const config = storeConfig(ctx.db, { dataDir: ctx.dataDir });
  if (row === "postgres") {
    const store = F.create("postgres", config, { hooks: {} });
    expect(typeof store.createGoal).toBe("function");
    await store.start();
    await store.dispose();
  } else if (row === "no-io") {
    const connect = vi.spyOn(net, "connect");
    const spawn = vi.spyOn(childProcess, "spawn");
    const spawnSync = vi.spyOn(childProcess, "spawnSync");
    const read = vi.spyOn(fs, "readFileSync");
    try {
      F.create("postgres", config, { hooks: {} });
      expect({ network: connect.mock.calls.length, spawn: spawn.mock.calls.length + spawnSync.mock.calls.length, files: read.mock.calls.length }).toEqual({ network: 0, spawn: 0, files: 0 });
    } finally { connect.mockRestore(); spawn.mockRestore(); spawnSync.mockRestore(); read.mockRestore(); }
  } else {
    const store = F.create("postgres", config, { hooks: {} });
    await store.start();
    await store.dispose();
    await store.dispose();
    expect(await ctx.db.owner.scalar(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND application_name = '${config.application_name}'`)).toBe("0");
  }
}, DB_CASE_MS);
