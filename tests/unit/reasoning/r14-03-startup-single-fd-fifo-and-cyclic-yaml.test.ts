import {
  spawn,
  spawnSync } from "node:child_process";
import { mkdtempSync,
  rmSync,
  writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,
  describe,
  expect,
  it } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type Logger,
  type ScriptDocument,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import {
  createScriptedAgentRuntime,
} from "../../../src/reasoning/testing.js";

const REPO_ROOT = process.cwd();
const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA1";
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "c5-r14-03-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeLogger(): Logger {
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return logger;
    },
    flush: async () => {},
  };
  return logger;
}

function makeGoalView(): GoalView {
  return {
    async getGoal() {
      return {
        goal_id: GOAL_A,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "classify",
        objective: "fix test",
        allowed_scope: ["src/**"],
        evidence: [],
        budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
      };
    },
    async listTasks() {
      return [];
    },
    async getTaskResult() {
      return null;
    },
    async readPointer() {
      return null;
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
}

function makeTurnReq(): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "USR",
  };
  return {
    goal_id: GOAL_A,
    turn_id: TURN_1,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context,
    budget_remaining_tokens: 50000,
    deadline_ms: 30000,
  };
}

function baseMainEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"],
    DATABASE_URL: "postgres://user:r14_pass_1234567890@127.0.0.1:5432/cimedic",
    CIMEDIC_LLM_PROVIDER: "scripted",
    CIMEDIC_TOKEN_VIEWER: "r14_viewer_token_aaaaaaaaaaaaaaaaaaaa1111",
    CIMEDIC_TOKEN_OPERATOR: "r14_operator_token_bbbbbbbbbbbbbbbbbb2222",
    CIMEDIC_TOKEN_ADMIN: "r14_admin_token_ccccccccccccccccccccc3333",
    CIMEDIC_LOG_LEVEL: "info",
    ...extra,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  return env;
}

function makeValidScript(reason: string): ScriptDocument {
  return {
    script_version: 1,
    phases: {
      classify: [
        {
          steps: [
            {
              tool_calls: [{ name: "classify", arguments: { size: "small", reason } }],
            },
          ],
        },
      ],
    },
  };
}

describe("R14-03 (Auditor 1 #2/#3 & Auditor 2 #3): unconditional single-FD non-blocking startup reads & cyclic YAML boundary", () => {
  it("rejects POSIX FIFO script_path (env and YAML) promptly with exit 78 under NODE_ENV=production and unset NODE_ENV", () => {
    const dir = makeTempDir();
    const fifoPath = join(dir, "script.fifo");
    const mk = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
    expect(mk.status).toBe(0);

    const yamlCfg = join(dir, "cfg-script-fifo.yaml");
    writeFileSync(yamlCfg, `llm_provider: scripted\nscript_path: ${JSON.stringify(fifoPath)}\n`);

    for (const nodeEnv of ["production", undefined] as const) {
      const envRes = spawnSync(process.execPath, ["--experimental-strip-types", "src/main.ts"], {
        cwd: REPO_ROOT,
        env: baseMainEnv({
          NODE_ENV: nodeEnv,
          CIMEDIC_SCRIPT_PATH: fifoPath,
        }),
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(envRes.signal, `env FIFO NODE_ENV=${String(nodeEnv)}`).toBeNull();
      expect(envRes.status, `env FIFO NODE_ENV=${String(nodeEnv)}`).toBe(78);
      expect(envRes.stderr.trim(), `env FIFO NODE_ENV=${String(nodeEnv)}`).toBe("script unreadable");

      const yamlRes = spawnSync(process.execPath, ["--experimental-strip-types", "src/main.ts"], {
        cwd: REPO_ROOT,
        env: baseMainEnv({
          NODE_ENV: nodeEnv,
          CIMEDIC_LLM_PROVIDER: undefined,
          CIMEDIC_SCRIPT_PATH: undefined,
          CIMEDIC_CONFIG: yamlCfg,
        }),
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(yamlRes.signal, `yaml FIFO NODE_ENV=${String(nodeEnv)}`).toBeNull();
      expect(yamlRes.status, `yaml FIFO NODE_ENV=${String(nodeEnv)}`).toBe(78);
      expect(yamlRes.stderr.trim(), `yaml FIFO NODE_ENV=${String(nodeEnv)}`).toBe("script unreadable");
    }
  }, 30_000);

  it("rejects POSIX FIFO CIMEDIC_CONFIG promptly with exit 78 (config file unreadable) across NODE_ENV values", () => {
    const dir = makeTempDir();
    const cfgFifo = join(dir, "config.fifo");
    const mk = spawnSync("mkfifo", [cfgFifo], { encoding: "utf8" });
    expect(mk.status).toBe(0);

    for (const nodeEnv of ["production", undefined, "test"] as const) {
      const res = spawnSync(process.execPath, ["--experimental-strip-types", "src/main.ts"], {
        cwd: REPO_ROOT,
        env: baseMainEnv({
          NODE_ENV: nodeEnv,
          CIMEDIC_CONFIG: cfgFifo,
        }),
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(res.signal, `config FIFO NODE_ENV=${String(nodeEnv)}`).toBeNull();
      expect(res.status, `config FIFO NODE_ENV=${String(nodeEnv)}`).toBe(78);
      expect(res.stderr.trim(), `config FIFO NODE_ENV=${String(nodeEnv)}`).toBe(
        "config file unreadable",
      );
    }
  }, 30_000);

  it("exits 78 cleanly with zero stack trace or leaked host path when CIMEDIC_CONFIG contains cyclic YAML aliases", () => {
    const dir = makeTempDir();
    const validScriptPath = join(dir, "valid.json");
    writeFileSync(validScriptPath, JSON.stringify(makeValidScript("ok")));

    const cyclicUnknown = join(dir, "cyclic-unknown.yaml");
    writeFileSync(
      cyclicUnknown,
      [
        "a: &x",
        "  self: *x",
        "llm_provider: scripted",
        `script_path: ${JSON.stringify(validScriptPath)}`,
        "",
      ].join("\n"),
    );

    const cyclicFlags = join(dir, "cyclic-flags.yaml");
    writeFileSync(
      cyclicFlags,
      [
        "flags: &f",
        "  worker.real: *f",
        "llm_provider: scripted",
        `script_path: ${JSON.stringify(validScriptPath)}`,
        "",
      ].join("\n"),
    );

    for (const [label, cfgPath, expectedMsg] of [
      ["cyclic unknown key", cyclicUnknown, "unknown key a"],
      ["cyclic flags value", cyclicFlags, "CIMEDIC_FLAG_WORKER_REAL invalid"],
    ] as const) {
      const res = spawnSync(process.execPath, ["--experimental-strip-types", "src/main.ts"], {
        cwd: REPO_ROOT,
        env: baseMainEnv({
          NODE_ENV: "production",
          CIMEDIC_LLM_PROVIDER: undefined,
          CIMEDIC_CONFIG: cfgPath,
        }),
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(res.signal, label).toBeNull();
      expect(res.status, label).toBe(78);
      expect(res.stderr.trim(), label).toBe(expectedMsg);
      expect(res.stderr, label).not.toContain("TypeError");
      expect(res.stderr, label).not.toContain("Converting circular");
      expect(res.stderr, label).not.toMatch(/\bat\s+/);
      expect(res.stderr, label).not.toContain(dir);
    }
  }, 30_000);

  it("rejects conflicting public { script, script_path }, executes exclusive in-memory script without disk IO, and starts cleanly in production", async () => {
    const dir = makeTempDir();
    const scriptPath = join(dir, "swap-target.json");
    const originalDoc = makeValidScript("from-single-fd");
    writeFileSync(scriptPath, JSON.stringify(originalDoc));

    // R15-03 (A1 #4): Public factory & direct constructor MUST reject conflicting { script, script_path }.
    expect(() =>
      AgentRuntimeFactory.create("scripted", {
        script_path: scriptPath,
        script: originalDoc,
        turnIndex: {
          countTurnsStartedBefore: async () => 0,
          targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
        },
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
      }),
    ).toThrow(/factory_invalid_config.*\/script/);

    expect(() =>
      createScriptedAgentRuntime({
        script_path: scriptPath,
        script: originalDoc,
        turnIndex: {
          countTurnsStartedBefore: async () => 0,
          targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
        },
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
      }),
    ).toThrow(/factory_invalid_config.*\/script/);

    // Exclusive in-memory `script` (no `script_path`) executes cleanly without touching disk.
    const handle = AgentRuntimeFactory.create("scripted", {
      script: originalDoc,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await handle.start();
    const turnRes = await handle.runtime.runTurn({
      ...makeTurnReq(),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await handle.dispose();
    expect(turnRes).toMatchObject({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small", reason: "from-single-fd" } },
      prompt_version: "p1",
    });

    // Direct createScriptedAgentRuntime also rejects invalid exclusive in-memory `script` on start().
    const invalidPreloaded = createScriptedAgentRuntime({
      script: { script_version: 2, phases: {} } as unknown as ScriptDocument,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await expect(invalidPreloaded.start()).rejects.toMatchObject({
      name: "ScriptStartupError",
      exitCode: 78,
    });
    await invalidPreloaded.dispose();

    // Production src/main.ts starts cleanly with valid script_path (using internal single-FD handoff) and exits 0 on SIGTERM.
    const prodScriptPath = join(dir, "prod-valid.json");
    writeFileSync(prodScriptPath, JSON.stringify(originalDoc));
    const child = spawn(
      process.execPath,
      ["--no-warnings", "--experimental-strip-types", "src/main.ts"],
      {
        cwd: REPO_ROOT,
        env: baseMainEnv({
          NODE_ENV: "production",
          CIMEDIC_SCRIPT_PATH: prodScriptPath,
        }),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        if (stdout.includes("\n")) {
          child.kill("SIGTERM");
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    const out = await exited;
    expect(stderr).toBe("");
    expect(out.code).toBe(0);
    expect(out.signal).toBeNull();
    const firstLine = JSON.parse(stdout.trim().split("\n")[0]!) as Record<string, unknown>;
    expect(firstLine["msg"]).toBe("config");
  }, 20_000);
});
