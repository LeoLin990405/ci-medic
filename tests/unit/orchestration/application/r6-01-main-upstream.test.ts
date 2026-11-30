// R7-01: the real `src/main.ts` composes C6 executors and the C5 runtime from upstream entries,
// fails closed when they are absent or inert, and never serves an executor that completes `{}`.
// Every case runs the real composition root as a child process and observes start-up, exit and
// the persisted settlement; nothing here reads source text.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { someTokens } from "../../../helpers/builders.js";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { COMPLETION_DRAFTS, OUTBOX } from "./r7-main-world.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const HOOK = fileURLToPath(new URL("./r7-main-hook.mjs", import.meta.url));
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmp(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `c4-r7-${label}-`));
  dirs.push(dir);
  return dir;
}

type Line = Record<string, unknown>;

function hostEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const tokens = someTokens("r7main");
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: "/tmp",
    TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
    DATABASE_URL: `postgres://app:${tokens.dbPassword}@127.0.0.1:1/cimedic`,
    CIMEDIC_LLM_PROVIDER: "scripted",
    CIMEDIC_TOKEN_VIEWER: tokens.viewer,
    CIMEDIC_TOKEN_OPERATOR: tokens.operator,
    CIMEDIC_TOKEN_ADMIN: tokens.admin,
    NODE_ENV: "test",
    ...extra,
  };
}

interface Run {
  child: ChildProcess;
  stdout(): string;
  stderr(): string;
  exited: Promise<number | null>;
  lines(): Line[];
}

function launch(env: Record<string, string | undefined>, logFile: string, hook = true): Run {
  const args = [
    "--experimental-strip-types",
    ...(hook ? ["--import", HOOK] : []),
    "src/main.ts",
  ];
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { ...env, R7_WORLD_LOG: logFile },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    out += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    err += chunk;
  });
  return {
    child,
    stdout: () => out,
    stderr: () => err,
    exited: new Promise((resolve) => child.on("exit", (code) => resolve(code))),
    lines: () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Line) : []),
  };
}

/** Waits until a logged call named `call` appears; fails the case after `timeoutMs`. */
async function waitForCall(run: Run, call: string, timeoutMs = 15_000): Promise<Line> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const hit = run.lines().find((line) => line["call"] === call);
    if (hit !== undefined) return hit;
    if (Date.now() > end) throw new Error(`timed out waiting for ${call}; stderr=${run.stderr().slice(0, 600)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function runToExit(env: Record<string, string | undefined>, hook = true): Promise<{ status: number | null; stdout: string; stderr: string; lines: Line[] }> {
  const dir = tmp("exit");
  const logFile = join(dir, "world.jsonl");
  const run = launch(env, logFile, hook);
  const status = await Promise.race([
    run.exited,
    new Promise<null>((resolve) => {
      setTimeout(() => {
        run.child.kill("SIGKILL");
        resolve(null);
      }, 15_000);
    }),
  ]);
  return { status, stdout: run.stdout(), stderr: run.stderr(), lines: run.lines() };
}

/** Index of the first logged call named `call` (optionally for executor `kind`); -1 when absent. */
function at(lines: Line[], call: string, kind?: string): number {
  return lines.findIndex((line) => line["call"] === call && (kind === undefined || line["kind"] === kind));
}

it("default startup refuses absent upstream executors with exit 11 after the config line", async () => {
  const run = await runToExit(hostEnv({ R7_UPSTREAM: "absent" }));
  expect(run.status, run.stderr.slice(0, 600)).toBe(11);
  expect(run.stdout).toMatch(/"msg"\s*:\s*"config"/);
  expect(run.stderr).toContain("NotImplemented: CommandExecutor");
  // The store is opened first; nothing downstream of the missing executors is touched.
  expect(run.lines.some((line) => line["call"] === "store.start")).toBe(true);
  expect(run.lines.some((line) => line["call"] === "runtime.create")).toBe(false);
}, 30_000);

it("default startup refuses an inert executor port with exit 11 and never claims", async () => {
  const run = await runToExit(hostEnv({ R7_UPSTREAM: "inert" }));
  expect(run.status, run.stderr.slice(0, 600)).toBe(11);
  expect(run.stderr).toContain("NotImplemented: CommandExecutor");
  expect(run.lines.some((line) => line["call"] === "store.claimCommands")).toBe(false);
}, 30_000);

it("configured fake runtime and executors start, complete one real claim, and dispose after the store", async () => {
  const dir = tmp("claim");
  const logFile = join(dir, "world.jsonl");
  const harness = join(dir, "harness.json");
  writeFileSync(harness, JSON.stringify({ trace_dir: dir }));
  const run = launch(hostEnv({ NODE_TEST_HARNESS_FILE: harness }), logFile);
  const completed = await waitForCall(run, "store.completeCommand");
  run.child.kill("SIGTERM");
  expect(await run.exited, run.stderr().slice(0, 600)).toBe(0);
  const lines = run.lines();

  // Configured adapter kinds, never a hard-coded `create("fake", {})`: the harness document is the config.
  expect(lines.filter((line) => line["call"] === "runtime.create")).toEqual([
    { call: "runtime.create", kind: "fake", config: { trace_dir: dir } },
  ]);
  const created = lines.filter((line) => line["call"] === "executor.create");
  expect(created.map((line) => [line["kind"], line["implementation"]]).sort()).toEqual([
    ["run_review", "fake"],
    ["start_worker", "fake"],
    ["stop_worker", "fake"],
  ]);
  expect(created.every((line) => JSON.stringify(line["config"]) === JSON.stringify({ trace_dir: dir }))).toBe(true);

  // C1-ARCH-02 lifecycle: every created port starts before the host serves and is disposed on shutdown.
  expect(at(lines, "runtime.start")).toBeGreaterThan(at(lines, "runtime.create"));
  expect(at(lines, "store.claimCommands")).toBeGreaterThan(at(lines, "runtime.start"));
  for (const kind of ["start_worker", "stop_worker", "run_review"]) {
    expect(at(lines, "executor.start", kind), kind).toBeGreaterThan(at(lines, "executor.create", kind));
    // The store disposes first; the ports it fed are released only after it.
    expect(at(lines, "executor.dispose", kind), kind).toBeGreaterThan(at(lines, "store.dispose"));
  }
  expect(at(lines, "runtime.dispose")).toBeGreaterThan(at(lines, "store.dispose"));

  // A real claim ran through the executor with a complete ExecContext and settled once.
  const executed = lines.find((line) => line["call"] === "executor.execute");
  expect(executed).toMatchObject({ kind: "start_worker", outboxId: OUTBOX, token: "tok-r7", onWake: "function", scope: "object" });
  expect(completed["outboxId"]).toBe(OUTBOX);
  expect(completed["token"]).toBe("tok-r7");
  // A valid executor result reaches completeCommand byte for byte.
  expect(completed["drafts"]).toEqual(COMPLETION_DRAFTS);
  expect(lines.filter((line) => line["call"] === "store.completeCommand")).toHaveLength(1);
  expect(at(lines, "store.beginSpawn")).toBeGreaterThan(-1);
  expect(at(lines, "store.appendCommandEvents")).toBeGreaterThan(-1);
}, 30_000);

it("production startup asks the configured adapters and never the fake kinds", async () => {
  const env = hostEnv({ NODE_ENV: undefined, R7_UPSTREAM: "fake" });
  delete env["NODE_ENV"];
  const run = await runToExit(env);
  // The `real` executor double has no implementation, so start-up fails closed right there.
  expect(run.status, run.stderr.slice(0, 600)).toBe(11);
  expect(run.stderr).toContain("NotImplemented: real start_worker");
  const created = run.lines.filter((line) => line["call"] === "executor.create");
  expect(created.length).toBeGreaterThan(0);
  expect(created.every((line) => line["implementation"] === "real")).toBe(true);
  expect(created.every((line) => JSON.stringify(line["config"]) !== "{}")).toBe(true);
  // `llm_provider: scripted` selects the scripted runtime; `fake` is a test-only kind.
  expect(run.lines.filter((line) => line["call"] === "runtime.create").map((line) => line["kind"])).toEqual(["scripted"]);
}, 30_000);

it("R23-06 main wires the frozen C5 scripted runtime (single-object GoalView, TurnIndex, provider, PromptStore)", async () => {
  const env = hostEnv({ NODE_ENV: undefined, R7_UPSTREAM: "fake" });
  delete env["NODE_ENV"];
  const run = await runToExit(env);
  const lines = run.lines;
  // The C5 GoalView factory is called with the single-object {events, artifacts, tenant_id} shape.
  const gv = lines.find((line) => line["call"] === "goalView.create");
  expect(gv, "createStoreGoalView is wired").toBeDefined();
  expect(gv?.["singleObject"], "C5-GV-01 single object").toBe(true);
  // The scripted runtime gets a store TurnIndex and a scripted provider, and the prompt store loads.
  expect(lines.some((line) => line["call"] === "turnIndex.create" && line["hasEvents"] === true)).toBe(true);
  expect(lines.some((line) => line["call"] === "provider.create" && line["kind"] === "scripted")).toBe(true);
  expect(lines.some((line) => line["call"] === "prompt.load")).toBe(true);
  const rc = lines.find((line) => line["call"] === "runtime.create" && line["kind"] === "scripted");
  expect(rc, "the scripted runtime is created").toBeDefined();
  const config = (rc?.["config"] ?? {}) as Record<string, unknown>;
  for (const key of ["provider", "goalView", "turnIndex", "promptStore", "secrets", "logger"]) {
    expect(Object.keys(config), `runtime config carries ${key}`).toContain(key);
  }
}, 30_000);

it("harness registry modes fail start-up with exit 78 and the documented code", async () => {
  const rows = [
    { registry: "unknown_push", code: "factory_unknown_kind" },
    { registry: "missing_run_review", code: "missing executor run_review" },
    { registry: "duplicate_start_worker", code: "factory_duplicate_kind" },
  ] as const;
  for (const row of rows) {
    const dir = tmp("mode");
    const harness = join(dir, "harness.json");
    writeFileSync(harness, JSON.stringify({ registry: row.registry }));
    const run = await runToExit(hostEnv({ NODE_TEST_HARNESS_FILE: harness }));
    expect(run.status, `${row.registry}: ${run.stderr.slice(0, 400)}`).toBe(78);
    expect(run.stderr).toContain(row.code);
  }
}, 60_000);

it("a harness path that is not a small regular JSON file is refused with exit 78 without blocking", async () => {
  const dir = tmp("harness");
  const good = join(dir, "good.json");
  writeFileSync(good, "{}");
  const link = join(dir, "link.json");
  symlinkSync(good, link);
  const fifo = join(dir, "fifo.json");
  expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
  const oversize = join(dir, "oversize.json");
  writeFileSync(oversize, JSON.stringify({ padding: "x".repeat(70 * 1024) }));
  const notJson = join(dir, "not-json.json");
  writeFileSync(notJson, "{oops");
  const secret = someTokens("r7harness").admin;
  const refused = [fifo, dir, link, oversize, notJson];
  for (const path of refused) {
    // No loader: the refusal is the composition root's own, before any upstream is touched.
    const run = await runToExit(hostEnv({ CIMEDIC_TOKEN_ADMIN: secret, NODE_TEST_HARNESS_FILE: path }), false);
    expect(run.status, `${path}: ${run.stderr.slice(0, 400)}`).toBe(78);
    expect(run.stderr).toContain("test harness must be a regular JSON object file");
    expect(run.stderr).not.toContain(path);
    expect(run.stderr).not.toContain(secret);
  }
  // A valid harness is accepted (emits config line, never exits 78 for invalid harness).
  const accepted = await runToExit(hostEnv({ NODE_TEST_HARNESS_FILE: good }), false);
  expect(accepted.stderr).not.toContain("test harness must be a regular JSON object file");
  expect(accepted.stdout).toMatch(/"msg"\s*:\s*"config"/);
  expect(accepted.status, accepted.stderr.slice(0, 400)).toBe(78);
}, 120_000);

it("an empty {} executor completion is dead, never completed", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "createOrchestrationHost",
  ]);
  const settled: string[] = [];
  let claimed = false;
  const host = createOrchestrationHost({
    renewLease() {},
    advanceGoal() {},
    listGoalsToAdvance() {
      return [];
    },
    writeHeartbeat() {},
    listKillPending() {
      return [];
    },
    tryLock() {
      return true;
    },
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() {
      return [];
    },
    resumeKill() {},
    claim(lane: string) {
      if (lane !== "normal" || claimed) return undefined;
      claimed = true;
      return { goalId: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", kind: "start_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok-empty" };
    },
    execute() {
      return Promise.resolve({});
    },
    recover() {
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
    completeCommand() {
      settled.push("completed");
    },
    failCommand(_outboxId: string, _token: string, failure: unknown) {
      settled.push(`failed:${JSON.stringify(failure)}`);
    },
  });
  host.doorbell();
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
  expect(settled).toEqual(['failed:{"dead":{"error_code":"executor_failed","error":"invalid executor completion"}}']);
});
