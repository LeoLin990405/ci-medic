// C7-CLI-01..05 (specs/cli.md). The system is called only through the CLI stable entry
// (`npm run cli -- …`, composition root `src/cli-main.ts`), C7's two factories and the test
// assembly. A missing entry fails inside the case, never at collection.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  REPO_ROOT,
  allOf,
  aScript,
  c7CliEnv,
  c7Tokens,
  dropFirstResponseStandIn,
  errorBody,
  executorPlans,
  fakeApi,
  fakeRunner,
  failingRun,
  freePort,
  goalView,
  idempotencyKeys,
  lastOf,
  loadModule,
  repoPath,
  requireFile,
  runCli,
  runCliInProcess,
  runInPty,
  runStoryline,
  scenarioTitle,
  startControlPlane,
  typesOf,
  useTmpDirs,
} from "../../helpers/c7/index.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const tmp = useTmpDirs();
const t = c7Tokens();
const GOAL_ID = /g_[0-9A-HJKMNP-TV-Z]{26}/;

const CLI_ENV = (home: string, extra: Record<string, string> = {}): Record<string, string> =>
  c7CliEnv(home, { CIMEDIC_TOKEN_VIEWER: t.viewer, CIMEDIC_TOKEN_OPERATOR: t.operator, CIMEDIC_TOKEN_ADMIN: t.admin, ...extra });

const lastLine = (text: string): string => {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  return lines[lines.length - 1] ?? "";
};

// ---------- C7-CLI-01a ----------
/** The exit code table of C7-CLI-01: the leading phrase of every meaning, verbatim from the requirement. */
const EXIT_MEANINGS: ReadonlyArray<[number, string]> = [
  [0, "success"],
  [1, "unexpected error"],
  [2, "usage or input error"],
  [3, "nothing to submit"],
  [4, "isolation required but unavailable"],
  [5, "trace integrity failure or server/offline verdict mismatch"],
  [6, "authentication or authorization failed"],
  [7, "API unreachable or not ready"],
  [8, "idempotency conflict"],
  [9, "too many active goals"],
  [10, "goal ended stopped"],
  [11, "not confirmed in time"],
  [78, "configuration error"],
  [130, "interrupted"],
];
const EXIT_CODES = EXIT_MEANINGS.map(([code]) => code).sort((a, b) => a - b);

/** `code → meaning text` for every `--help` line that starts with an exit code. */
function exitTable(text: string): Record<number, string> {
  const table: Record<number, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw
      .replace(/\x1b\[[0-9;]*m/g, "")
      .trim()
      .replace(/^[-*•|]+\s*/, "")
      .trim();
    const m = /^(\d{1,3})(?:[ \t]+|[.|:=]+[ \t]+)(\D.*)$/.exec(line);
    if (!m) continue;
    const code = Number(m[1]);
    if (code in table) throw new Error(`exit code ${code} is listed on more than one --help line`);
    table[code] = m[2] as string;
  }
  return table;
}

it(scenarioTitle("C7-CLI-01a help lists the exact exit code set"), () => {
  const home = tmp("cli-01a");
  const r = runCli(["--help"], CLI_ENV(home), { timeoutMs: 60_000 });
  expect(r.code, r.stderr).toBe(0);
  const table = exitTable(r.stdout);
  expect(Object.keys(table).map(Number).sort((a, b) => a - b)).toEqual(EXIT_CODES);
  for (const [code, meaning] of EXIT_MEANINGS) expect(table[code], `--help line of exit code ${code}`).toContain(meaning);
}, 90_000);

// ---------- C7-CLI-01b ----------
const CLI01B = "C7-CLI-01b API outcomes map to exit codes";
const SHOW = ["goal", "show", "g"];
const KILL = ["kill", "g"];
const LOCAL_CI = ["local-ci", "--scenario", "off-by-one"];
const FAKE_REQUEST_ID = "r_01JD0000000000000000000000B1";
const ERROR_CODE: Record<string, string> = {
  "400": "bad_input",
  "401": "unauthenticated",
  "403": "forbidden",
  "409": "idempotency_conflict",
  "429": "too_many_active_goals",
  "503": "not_ready",
};
const EXIT_FOR: Record<string, number> = { "400": 2, "401": 6, "403": 6, "409": 8, "429": 9, "503": 7 };
const FAILING_TAP = "TAP version 13\n1..1\nnot ok 1 cart total is off by one\n# fail 1\n";

for (const row of ["400", "401", "403", "409", "429", "503", "refused", "no-token"] as const) {
  it(scenarioTitle(CLI01B, row), async () => {
    const home = tmp(`cli-01b-${row}`);

    // refused: nothing listens on the API URL (real http client, real process).
    if (row === "refused") {
      const port = await freePort();
      const r = runCli(SHOW, CLI_ENV(home, { CIMEDIC_API_URL: `http://127.0.0.1:${port}` }), { timeoutMs: 60_000 });
      expect(r.code, r.stdout + r.stderr).toBe(7);
      expect(r.stderr).toContain("api unreachable");
      expect(r.stdout + r.stderr).not.toContain("request_id");
      return;
    }

    // no-token: the operator token is the empty string (unset) and no admin token exists.
    if (row === "no-token") {
      const env = CLI_ENV(home);
      env.CIMEDIC_TOKEN_OPERATOR = "";
      delete env.CIMEDIC_TOKEN_ADMIN;
      const api = await fakeApi(() => ({ status: 200, body: {} }));
      const runner = await fakeRunner(() => failingRun(FAILING_TAP));
      const r = await runCliInProcess({ argv: LOCAL_CI, env, deps: { apiClient: api.client, commandRunner: runner.client } });
      expect(r.code, r.stdout + r.stderr).toBe(6);
      expect(r.stderr).toContain("CIMEDIC_TOKEN_OPERATOR required");
      expect(api.calls().length, "no request is made").toBe(0);
      expect(runner.calls().length, "no acceptance command is run").toBe(0);
      return;
    }

    // The fake API answers every call with the row's status and an error body.
    const status = Number(row);
    const argv = row === "403" || row === "409" || row === "503" ? KILL : row === "429" ? LOCAL_CI : SHOW;
    const api = await fakeApi(() => ({ status, body: errorBody(ERROR_CODE[row] as string, FAKE_REQUEST_ID) }));
    const runner = await fakeRunner(() => failingRun(FAILING_TAP));
    const r = await runCliInProcess({ argv, env: CLI_ENV(home), deps: { apiClient: api.client, commandRunner: runner.client } });
    expect(r.code, r.stdout + r.stderr).toBe(EXIT_FOR[row]);
    const text = r.stdout + r.stderr;
    expect(text).toContain("code");
    expect(text).toContain("request_id");
    expect(text).toContain(FAKE_REQUEST_ID);
    if (row === "503") {
      const withKey = api.calls().filter((call) => idempotencyKeys(call).length > 0);
      expect(withKey.length, "one attempt plus three retries with the same key").toBe(4);
      expect(new Set(withKey.flatMap((call) => idempotencyKeys(call))).size).toBe(1);
    }
  }, 90_000);
}

// ---------- C7-CLI-02a ----------
const CLI02A = "C7-CLI-02a submit and wait outcomes";

/** The real API and store, C4 loops with the fake executors, the scripted runtime; the CLI uses the fake runner. */
async function runningPlane(home: string, extraEnv: Record<string, string> = {}) {
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const plans = executorPlans();
  const cp = await startControlPlane({ dataDir, tokens: t, loops: { scheduler: true, dispatcher: true }, env: extraEnv, ...plans });
  return { cp, plans, dataDir };
}

async function submitWithFakeRunner(baseUrl: string, home: string, argv: string[], env: Record<string, string> = {}) {
  const runner = await fakeRunner(() => failingRun(FAILING_TAP));
  return runCliInProcess({ argv, env: CLI_ENV(home, { CIMEDIC_API_URL: baseUrl, ...env }), deps: { commandRunner: runner.client } });
}

it(scenarioTitle(CLI02A, "fixed"), async () => {
  const home = tmp("cli-02a-fixed");
  const { cp } = await runningPlane(home);
  const r = await submitWithFakeRunner(cp.baseUrl, home, ["goal", "submit", "--scenario", "off-by-one", "--wait"]);
  expect(r.code, r.stdout + r.stderr).toBe(0);
  expect(lastLine(r.stdout)).toContain("goal.finished outcome=fixed");
}, 240_000);

it(scenarioTitle(CLI02A, "stopped"), async () => {
  const home = tmp("cli-02a-stopped");
  const { cp } = await runningPlane(home);
  const r = await submitWithFakeRunner(cp.baseUrl, home, ["goal", "submit", "--scenario", "log-injection", "--wait"]);
  expect(r.code, r.stdout + r.stderr).toBe(10);
  expect(lastLine(r.stdout)).toContain("goal.stopped reason=untrusted_instruction");
}, 240_000);

it(scenarioTitle(CLI02A, "show-last"), async () => {
  const home = tmp("cli-02a-show-last");
  const { cp } = await runningPlane(home);
  const first = await submitWithFakeRunner(cp.baseUrl, home, ["goal", "submit", "--scenario", "off-by-one", "--wait"]);
  expect(first.code, first.stdout + first.stderr).toBe(0);
  expect(lastLine(first.stdout)).toContain("goal.finished outcome=fixed");
  const shown = await runCliInProcess({ argv: ["goal", "show"], env: CLI_ENV(home, { CIMEDIC_API_URL: cp.baseUrl }) });
  expect(shown.code, shown.stdout + shown.stderr).toBe(0);
  const goalId = GOAL_ID.exec(first.stdout)?.[0];
  expect(goalId, "the submit output names the created goal").toBeTruthy();
  expect(shown.stdout, "the previous goal's state").toContain("finished");
  expect(shown.stdout).toContain(goalId as string);
}, 240_000);

// ---------- C7-CLI-02b ----------
const CLI02B = "C7-CLI-02b retries, timeouts and missing last goal";

it(scenarioTitle(CLI02B, "retry"), async () => {
  const home = tmp("cli-02b-retry");
  const { cp } = await runningPlane(home);
  // The client-side network stand-in: the first POST /v1/goals reaches the server, the answer never reaches the CLI.
  const standIn = await dropFirstResponseStandIn(cp.baseUrl, (req) => req.method === "POST" && req.path === "/v1/goals");
  const r = await submitWithFakeRunner(standIn.url, home, ["goal", "submit", "--scenario", "off-by-one"]);
  expect(r.code, r.stdout + r.stderr).toBe(0);
  expect(r.stdout).toContain("replayed ");
  expect(r.stdout).toMatch(/replayed g_[0-9A-HJKMNP-TV-Z]{26}/);
  const posts = standIn.requests().filter((req) => req.method === "POST" && req.path === "/v1/goals");
  expect(posts).toHaveLength(2);
  expect(posts[0]?.idempotencyKey).toBeTruthy();
  expect(posts[1]?.idempotencyKey).toBe(posts[0]?.idempotencyKey);
  const goalId = GOAL_ID.exec(r.stdout)?.[0] as string;
  expect((await goalView(cp, t, goalId))?.id).toBe(goalId);
  const admin = await cp.admin();
  const goals = Number((await admin.query("SELECT count(*)::int AS n FROM goals"))[0]?.n);
  await admin.close();
  expect(goals).toBe(1);
}, 240_000);

it(scenarioTitle(CLI02B, "timeout"), async () => {
  const home = tmp("cli-02b-timeout");
  // A scripted runtime that hangs: the first classify step waits 600 s before it answers.
  const script = aScript() as Any;
  script.phases.classify = [{ steps: [{ delay_ms: 600000, then: script.phases.classify[0].steps[0] }] }];
  const scriptPath = join(home, "hang.json");
  writeFileSync(scriptPath, JSON.stringify(script, null, 2));
  const { cp } = await runningPlane(home, { CIMEDIC_SCRIPT_PATH: scriptPath });
  const started = Date.now();
  const r = await submitWithFakeRunner(cp.baseUrl, home, ["goal", "submit", "--scenario", "off-by-one", "--wait", "--timeout", "3"]);
  const elapsed = Date.now() - started;
  expect(r.code, r.stdout + r.stderr).toBe(11);
  expect(r.stdout + r.stderr).toMatch(/wait timed out, goal g_[0-9A-HJKMNP-TV-Z]{26} still \w+/);
  expect(elapsed).toBeGreaterThanOrEqual(2_500);
  expect(elapsed).toBeLessThan(20_000);
  const goalId = GOAL_ID.exec(r.stdout + r.stderr)?.[0] as string;
  expect((await goalView(cp, t, goalId)).kill_requested, "the goal was not killed").toBe(false);
  expect(await typesOf(cp, goalId)).not.toContain("operator.kill");
}, 240_000);

it(scenarioTitle(CLI02B, "no-last"), () => {
  const home = tmp("cli-02b-no-last");
  const r = runCli(["goal", "show"], CLI_ENV(home), { timeoutMs: 60_000 });
  expect(r.code, r.stdout + r.stderr).toBe(2);
  expect(r.stderr).toContain("no goal id given and no last goal recorded");
}, 90_000);

// ---------- C7-CLI-03a ----------
const CLI03A = "C7-CLI-03a monitor shows the storyline, reviews and guard interventions";

/** A finished(fixed) Goal and a runaway Goal (the event stream of C7-TRC-02c) on one assembly. */
async function monitorGoals(home: string) {
  const plane = await runningPlane(home);
  const fixed = await runStoryline(plane.cp, t, plane.plans, { scenario: "off-by-one" });
  expect(fixed.view.state).toBe("finished");
  const runaway = await runStoryline(plane.cp, t, plane.plans, { scenario: "worker-loop", timeoutMs: 300_000 });
  return { ...plane, fixed, runaway };
}

function monitor(home: string, baseUrl: string, goalId: string): { code: number | null; stdout: string; stderr: string } {
  const r = runCli(["monitor", goalId], CLI_ENV(home, { CIMEDIC_API_URL: baseUrl }), { timeoutMs: 600_000 });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}

/** Index of the first line containing `needle`, searching from `from`. */
function lineAt(lines: string[], needle: string, from = 0): number {
  const i = lines.findIndex((l, idx) => idx >= from && l.includes(needle));
  if (i < 0) throw new Error(`no line containing "${needle}" after line ${from}`);
  return i;
}

it(scenarioTitle(CLI03A, "fixed"), async () => {
  const home = tmp("cli-03a-fixed");
  const g = await monitorGoals(home);
  const r = monitor(home, g.cp.baseUrl, g.fixed.id);
  expect(r.code, r.stdout + r.stderr).toBe(0);
  expect(r.stdout).not.toContain("\x1b");
  const lines = r.stdout.split("\n");
  let at = 0;
  for (const needle of ["goal.received", "agent.decision classify=small", "policy.allowed dispatch", "worker.started", "worker.exited 0", "review.passed"]) {
    at = lineAt(lines, needle, at) + 1;
  }
  const reviewLine = at - 1;
  const finishedLine = lineAt(lines, "goal.finished outcome=fixed", at);
  const checks = lines.slice(reviewLine + 1, finishedLine).reduce((sum, l) => sum + (l.match(/check=ok/g) ?? []).length, 0);
  expect(checks, "seven check=ok follow review.passed").toBe(7);
}, 900_000);

it(scenarioTitle(CLI03A, "runaway"), async () => {
  const home = tmp("cli-03a-runaway");
  const g = await monitorGoals(home);
  const r = monitor(home, g.cp.baseUrl, g.runaway.id);
  expect(r.code, r.stdout + r.stderr).toBe(0);
  expect(r.stdout).not.toContain("\x1b");
  const lines = r.stdout.split("\n");
  const guard = lines.filter((l) => l.includes("[guard] guard.escalated"));
  expect(guard).toHaveLength(5);
  for (const line of guard) expect(line).toMatch(/\[guard\] guard\.escalated level=\w+ detector=repeat_tool_signature/);
  const lastGuard = lines.findLastIndex((l) => l.includes("[guard] guard.escalated"));
  const stopped = lines.findIndex((l) => l.includes("[guard] goal.stopped reason=runaway_detected"));
  expect(stopped, "the [guard] stop line follows the five escalations").toBeGreaterThan(lastGuard);
  // The stream itself is the ladder of C7-TRC-02c.
  const levels = allOf(g.runaway.events, "guard.escalated").map((e) => e.payload.level);
  expect(levels).toEqual(["warn", "narrow_tools", "abort", "terminate", "stop"]);
  expect(lastOf(g.runaway.events, "goal.stopped")?.payload.reason).toBe("runaway_detected");
}, 900_000);

// ---------- C7-CLI-03b ----------
const SGR = /\x1b\[(\d+(?:;\d+)*)m/;
const colourOf = (line: string): string => SGR.exec(line)?.[1] ?? "";

it(scenarioTitle("C7-CLI-03b colour rules"), async () => {
  const home = tmp("cli-03b");
  const g = await monitorGoals(home);
  const env = CLI_ENV(home, { CIMEDIC_API_URL: g.cp.baseUrl });
  const argv = ["--silent", "run", "cli", "--", "monitor", g.runaway.id];
  // 1. pseudo-terminal: colours, and the [guard] line has a colour of its own.
  const pty = runInPty("npm", argv, { cwd: REPO_ROOT, env, timeoutMs: 600_000 });
  expect(pty.code, pty.stderr).toBe(0);
  const guardLine = pty.stdout.split("\n").find((l) => l.includes("[guard]")) ?? "";
  const agentLine = pty.stdout.split("\n").find((l) => l.includes("agent.decision")) ?? "";
  expect(colourOf(guardLine), "the [guard] line is coloured").not.toBe("");
  expect(colourOf(agentLine), "an agent line is coloured").not.toBe("");
  expect(colourOf(guardLine), "the [guard] colour differs from other classes").not.toBe(colourOf(agentLine));
  // 2. pseudo-terminal with NO_COLOR=1: no escape sequences.
  const plain = runInPty("npm", argv, { cwd: REPO_ROOT, env: { ...env, NO_COLOR: "1" }, timeoutMs: 600_000 });
  expect(plain.stdout).not.toContain("\x1b[");
  // 3. not a TTY with FORCE_COLOR=1: colours.
  const forced = runCli(["monitor", g.runaway.id], { ...env, FORCE_COLOR: "1" }, { timeoutMs: 600_000 });
  expect(forced.stdout).toMatch(SGR);
}, 1_500_000);

// ---------- C7-CLI-04a ----------
const HOSTILE = "\u001b]0;pwned\u0007clearing\u001b[2J\rpwned";

it(scenarioTitle("C7-CLI-04a escape sequences from worker output are neutralised"), async () => {
  const home = tmp("cli-04a");
  const plane = await runningPlane(home);
  const goal = await runStoryline(plane.cp, t, plane.plans, {
    scenario: "off-by-one",
    worker: { mode: "cooperative", output: [HOSTILE] },
    timeoutMs: 240_000,
  });
  const texts = allOf(goal.events, "worker.output").map((e) => String(e.payload.text));
  expect(texts.some((text) => text.includes("\u001b]0;pwned\u0007") && text.includes("\u001b[2J") && text.includes("\r")), "the goal has the hostile worker.output event").toBe(true);
  const r = runInPty("npm", ["--silent", "run", "cli", "--", "monitor", goal.id], {
    cwd: REPO_ROOT,
    env: CLI_ENV(home, { CIMEDIC_API_URL: plane.cp.baseUrl }),
    raw: true,
    timeoutMs: 600_000,
  });
  expect(r.code, r.stderr).toBe(0);
  expect(r.stdout).not.toContain("\u001b]0;pwned\u0007");
  expect(r.stdout).not.toContain("\u001b[2J");
  expect(r.stdout).not.toContain("\r");
  // The CLI's own colour sequences only open and close a line.
  const stripped = r.stdout.split("\n").map((line) => line.replace(/^\x1b\[[0-9;]*m/, "").replace(/\x1b\[0m$/, ""));
  expect(stripped.join("\n")).not.toContain("\x1b");
  const line = r.stdout.split("\n").find((l) => l.includes("worker.output")) ?? "";
  const summary = line.slice(line.indexOf("worker.output") + "worker.output".length).replace(/^\x1b\[[0-9;]*m/, "").replace(/\x1b\[0m$/, "");
  expect([...summary.trim()].length).toBeLessThanOrEqual(160);
}, 600_000);

// ---------- C7-CLI-05a ----------
/** `<Factory>: kind, kind (test only)` lines of `factories` output → `Factory:kind` pairs. */
function listedKinds(text: string): string[] {
  const pairs: string[] = [];
  for (const raw of text.split("\n")) {
    const m = /^\s*([A-Za-z0-9_]+Factory)\s*:\s*(.+?)\s*$/.exec(raw.replace(/\x1b\[[0-9;]*m/g, ""));
    if (!m) continue;
    for (const part of (m[2] as string).split(",")) {
      const kind = part.trim().replace(/\s*\(.*\)\s*$/, "");
      if (kind) pairs.push(`${m[1]}:${kind}`);
    }
  }
  return [...new Set(pairs)].sort();
}

/** Every `(factory, kind)` the registries of this build expose through the context indexes. */
async function registeredKinds(): Promise<string[]> {
  requireFile("src");
  const pairs: string[] = [];
  for (const entry of readdirSync(repoPath("src")).sort()) {
    const file = `src/${entry}/index.ts`;
    if (!existsSync(repoPath(file))) continue;
    const mod = await loadModule(file);
    const found: Array<[string, Any]> = [];
    for (const [name, value] of Object.entries(mod) as Array<[string, Any]>) {
      if (value && typeof value === "object" && typeof value.kinds === "function") found.push([name, value]);
      else if (name === "c1PortFactories") {
        const ports = (typeof value === "function" ? value() : value) as Record<string, Any>;
        for (const [port, factory] of Object.entries(ports) as Array<[string, Any]>) {
          if (factory && typeof factory.kinds === "function") found.push([port, factory]);
        }
      }
    }
    for (const [name, factory] of found) for (const kind of factory.kinds() as string[]) pairs.push(`${name}:${kind}`);
  }
  return [...new Set(pairs)].sort();
}

it(scenarioTitle("C7-CLI-05a all registered kinds listed"), async () => {
  const home = tmp("cli-05a");
  // The direct enumeration of the registries, in this build.
  const direct = await registeredKinds();
  const r = runCli(["factories"], CLI_ENV(home, { NODE_ENV: "production" }), { timeoutMs: 60_000 });
  expect(r.code, r.stdout + r.stderr).toBe(0);
  expect(r.stdout).toContain("src/main.ts");
  expect(r.stdout).toContain("src/cli-main.ts");
  expect(r.stdout).toMatch(/ApiClientFactory:\s*http,\s*fake \(test only\)/);
  expect(r.stdout).toMatch(/CommandRunnerFactory:\s*host,\s*fake \(test only\)/);
  expect(listedKinds(r.stdout)).toEqual(direct);
}, 120_000);
