import {
  spawnSync } from "node:child_process";
import { mkdirSync,
  mkdtempSync,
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
  parseAbortReason,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import {
  createScriptedAgentRuntime,
} from "../../../src/reasoning/testing.js";

const REPO_ROOT = process.cwd();
const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "c5-r13-05-"));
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

function baseMainEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"],
    NODE_ENV: "test",
    DATABASE_URL: "postgres://user:r13_pass_1234567890@127.0.0.1:5432/cimedic",
    CIMEDIC_LLM_PROVIDER: "scripted",
    CIMEDIC_TOKEN_VIEWER: "r13_viewer_token_aaaaaaaaaaaaaaaaaaaa1111",
    CIMEDIC_TOKEN_OPERATOR: "r13_operator_token_bbbbbbbbbbbbbbbbbb2222",
    CIMEDIC_TOKEN_ADMIN: "r13_admin_token_ccccccccccccccccccccc3333",
    CIMEDIC_LOG_LEVEL: "info",
    ...extra,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  return env;
}

describe("R13-05 (Auditor 1 Imp #1 & #2): regular-file explicit script_path, YAML failing path diagnostic, and String(signal.reason)", () => {
  it("rejects non-regular special files (FIFO, /dev/null, directory) on explicit script_path without hanging (exit 78)", async () => {
    const dir = makeTempDir();
    const subDir = join(dir, "a-dir");
    mkdirSync(subDir);

    // 1. In-process /dev/null (character device) and directory must fail as "script unreadable" (not JSON parse error).
    for (const nonRegular of ["/dev/null", subDir]) {
      const created = createScriptedAgentRuntime({
        script_path: nonRegular,
        turnIndex: {
          countTurnsStartedBefore: async () => 0,
          targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
        },
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
      });
      await expect(created.start()).rejects.toMatchObject({
        name: "ScriptStartupError",
        exitCode: 78,
        message: "script unreadable",
      });
      await created.dispose();
    }
  });

  it("rejects real POSIX FIFO on explicit script_path in both scripted.ts and src/main.ts without hanging (exit 78)", () => {
    const dir = makeTempDir();
    const fifoPath = join(dir, "script.fifo");
    const mk = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
    expect(mk.status).toBe(0);

    // 1. Direct scripted.ts check in isolated child with timeout so RED fails fast instead of hanging Vitest.
    const probeCode = [
      'import { register } from "node:module";',
      'import { pathToFileURL } from "node:url";',
      'await register("./register-ts.mjs", pathToFileURL("./src/main.ts").href);',
      'const { BreakerRegistry } = await import(pathToFileURL("./src/reasoning/index.ts").href); const { createScriptedAgentRuntime } = await import(pathToFileURL("./src/reasoning/testing.ts").href);',
      'const logger = { debug(){}, info(){}, warn(){}, error(){}, child(){ return logger; }, flush: async () => {} };',
      'const gv = { getGoal: async () => { throw new Error("unused"); }, listTasks: async () => [], getTaskResult: async () => null, readPointer: async () => null, readEvent: async () => null, listEvents: async () => [] };',
      'const ti = { countTurnsStartedBefore: async () => 0, targetOf: async () => ({ origin: "fixture", fixture: "x", scenario: "s" }) };',
      'const h = createScriptedAgentRuntime({ script_path: process.env.FIFO_PATH, turnIndex: ti, goalView: gv, breakers: new BreakerRegistry(), secrets: { get: () => undefined, allValues: () => [] }, logger });',
      'try { await h.start(); console.log("UNEXPECTED_OK"); } catch (e) { console.log(`ERR:${e?.exitCode}:${e?.message}`); } finally { await h.dispose(); }',
    ].join("\n");
    const directFifoRes = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", probeCode],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, FIFO_PATH: fifoPath },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    expect(directFifoRes.signal).toBeNull();
    expect(directFifoRes.status).toBe(0);
    expect(directFifoRes.stdout.trim()).toBe("ERR:78:script unreadable");

    // 2. src/main.ts with CIMEDIC_SCRIPT_PATH=<fifoPath>
    const mainEnvFifo = spawnSync(process.execPath, ["--experimental-strip-types", "src/main.ts"], {
      cwd: REPO_ROOT,
      env: baseMainEnv({ CIMEDIC_SCRIPT_PATH: fifoPath }),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(mainEnvFifo.signal).toBeNull();
    expect(mainEnvFifo.status).toBe(78);
    expect(mainEnvFifo.stderr.trim()).toBe("script unreadable");

    // 3. src/main.ts with YAML-only script_path=<fifoPath> (CIMEDIC_SCRIPT_PATH unset)
    const yamlFifoCfg = join(dir, "cfg-fifo.yaml");
    writeFileSync(yamlFifoCfg, `llm_provider: scripted\nscript_path: ${JSON.stringify(fifoPath)}\n`);
    const mainYamlFifo = spawnSync(process.execPath, ["--experimental-strip-types", "src/main.ts"], {
      cwd: REPO_ROOT,
      env: baseMainEnv({
        CIMEDIC_LLM_PROVIDER: undefined,
        CIMEDIC_SCRIPT_PATH: undefined,
        CIMEDIC_CONFIG: yamlFifoCfg,
      }),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(mainYamlFifo.signal).toBeNull();
    expect(mainYamlFifo.status).toBe(78);
    expect(mainYamlFifo.stderr.trim()).toBe("script unreadable");
  }, 30_000);

  it("preserves sanitized JSON error path diagnostics when failing script_path is configured only via YAML (CIMEDIC_SCRIPT_PATH unset)", () => {
    const dir = makeTempDir();
    const badScriptPath = join(dir, "bad-script.json");
    writeFileSync(
      badScriptPath,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                {
                  // Missing required `arguments` field on tool_calls[0]
                  tool_calls: [{ name: "get_goal" }],
                },
              ],
            },
          ],
        },
      }),
    );

    const yamlCfg = join(dir, "config.yaml");
    writeFileSync(
      yamlCfg,
      `llm_provider: scripted\nscript_path: ${JSON.stringify(badScriptPath)}\n`,
    );

    const res = spawnSync(process.execPath, ["--experimental-strip-types", "src/main.ts"], {
      cwd: REPO_ROOT,
      env: baseMainEnv({
        CIMEDIC_LLM_PROVIDER: undefined,
        CIMEDIC_SCRIPT_PATH: undefined,
        CIMEDIC_CONFIG: yamlCfg,
      }),
      encoding: "utf8",
      timeout: 10_000,
    });

    expect(res.signal).toBeNull();
    expect(res.status).toBe(78);
    expect(res.stderr).toContain("invalid script /phases/classify/0/steps/0/tool_calls/0");
    expect(res.stderr).not.toContain(dir);
  }, 20_000);

  it("maps non-string AbortSignal.reason via String(signal.reason) in parseAbortReason and PiAgentRuntime (C5-TURN-04)", async () => {
    // 1. Direct parseAbortReason checks
    expect(parseAbortReason({ toString: () => "kill" })).toBe("kill");
    expect(parseAbortReason({ toString: () => "runaway" })).toBe("runaway");
    expect(parseAbortReason({ toString: () => "lease_lost" })).toBe("lease_lost");
    expect(parseAbortReason({ toString: () => "turn_timeout" })).toBe("turn_timeout");
    expect(parseAbortReason({ toString: () => "unrelated_reason" })).toBe("shutdown");
    expect(parseAbortReason(Object.create(null))).toBe("shutdown");
    expect(
      parseAbortReason({
        toString(): string {
          throw new Error("toString failure");
        },
      }),
    ).toBe("shutdown");

    // 2. End-to-end PiAgentRuntime with custom object AbortSignal reasons converting to "kill" and "runaway"
    const neverProvider: LLMProvider = {
      providerId: "fake",
      model: "fake-model",
      hostKey: "fake.local",
      maxOutputTokens: 2048,
      marginPct: 0.15,
      marginAbs: 500,
      guardTokens: 0,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 5000,
      async countInputTokens() {
        return { ok: true, input_tokens: 40 };
      },
      async stream(_payload, opts) {
        const sig = opts instanceof AbortSignal ? opts : opts.signal;
        return new Promise((resolve) => {
          const onAbort = (): void => {
            resolve({ ok: false, error_kind: "aborted" });
          };
          if (sig.aborted) {
            onAbort();
            return;
          }
          sig.addEventListener("abort", onAbort, { once: true });
        });
      },
    };

    const rt = AgentRuntimeFactory.create("pi", {
      provider: neverProvider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await rt.start();

    const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "USR" };
    const makeReq = (turnSuffix: string): TurnRequest => ({
      goal_id: GOAL_A,
      turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${turnSuffix}`,
      phase: "classify",
      attempt: 1,
      awaiting_seq: 1,
      allowed_tools: ["classify", "stop"],
      context,
      budget_remaining_tokens: 50000,
      deadline_ms: 30000,
    });

    const acKill = new AbortController();
    acKill.abort({ toString: () => "kill" });
    const resKill = await rt.runtime.runTurn({
      ...makeReq("5K01"),
      signal: acKill.signal,
      onEvent: async () => {},
    });
    expect(resKill.kind).toBe("aborted");
    if (resKill.kind === "aborted") {
      expect(resKill.abort_reason).toBe("kill");
    }

    const acRunaway = new AbortController();
    const pRunaway = rt.runtime.runTurn({
      ...makeReq("5R01"),
      signal: acRunaway.signal,
      onEvent: async () => {},
    });
    setTimeout(() => {
      acRunaway.abort({ toString: () => "runaway" });
    }, 10);
    const resRunaway = await pRunaway;
    expect(resRunaway.kind).toBe("aborted");
    if (resRunaway.kind === "aborted") {
      expect(resRunaway.abort_reason).toBe("runaway");
    }

    await rt.dispose();
  });
});
