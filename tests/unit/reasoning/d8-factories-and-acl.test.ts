import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  READ_ONLY_TOOL_NAMES,
  type GoalView,
  type LLMProvider,
  type Logger,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA1";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "c5-d8-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    const e = err as { code?: string; message?: string };
    return `${e.code ?? ""} ${e.message ?? ""}`;
  }
  return "(no error)";
}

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
        objective: "fix",
        allowed_scope: ["src/**"],
        evidence: [],
        budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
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
  return {
    goal_id: GOAL_A,
    turn_id: TURN_1,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context: { prompt_version: "p1", system: "SYS", user: "USR" },
    budget_remaining_tokens: 100000,
    deadline_ms: 30000,
  };
}

describe("D8: AgentRuntimeFactory, LLMProviderFactory, and C5-ACL-01a zero-pi-type check", () => {
  it("passes AgentRuntimeFactory contract (each-kind, invalid, unknown, fake-prod, bad-script, dispose) (C5-FAC-01a)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    expect(AgentRuntimeFactory.kinds().sort()).toEqual(["fake", "pi", "scripted"]);

    // each-kind: create() does no I/O; returns both runtime and port
    for (const kind of AgentRuntimeFactory.kinds()) {
      const cfg = AgentRuntimeFactory.exampleConfig(kind);
      const created = AgentRuntimeFactory.create(kind, cfg);
      expect(typeof created.runtime.runTurn).toBe("function");
      expect(created.port).toBe(created.runtime);
      await created.start();
      await created.dispose();
      await created.dispose(); // idempotent
    }

    // fake kind works directly in test profile
    const fakeCreated = AgentRuntimeFactory.create("fake", {
      results: [
        {
          kind: "decision",
          decision: { tool: "classify", args: { size: "small", reason: "fake" } },
          usage: { input_tokens: 1, output_tokens: 1 },
          prompt_version: "p1",
        },
      ],
    });
    await fakeCreated.start();
    const fakeRes = await fakeCreated.runtime.runTurn({
      ...makeTurnReq(),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(fakeRes.kind).toBe("decision");
    await fakeCreated.dispose();

    // invalid: scripted missing script_path & trusted_lock -> factory_invalid_config /script_path
    const invalidErr = codeOf(() => AgentRuntimeFactory.create("scripted", { secret: "DO_NOT_LEAK" }));
    expect(invalidErr).toContain("factory_invalid_config");
    expect(invalidErr).toContain("/script_path");
    expect(invalidErr).not.toContain("DO_NOT_LEAK");

    // unknown kind
    expect(codeOf(() => AgentRuntimeFactory.create("gpt", {}))).toContain("factory_unknown_kind");

    // bad-script: create() succeeds (no IO), start() fails with invalid script
    const dir = makeTempDir();
    const badScriptPath = join(dir, "bad.json");
    writeFileSync(badScriptPath, JSON.stringify({ script_version: 2, phases: {} }));
    const badCreated = AgentRuntimeFactory.create("scripted", {
      script_path: badScriptPath,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ fixture: "f", scenario: "s" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await expect(badCreated.start()).rejects.toThrow(/invalid script/);

    // dispose cancels in-flight turn -> aborted(shutdown)
    const slowProvider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "slow",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 10 };
      },
      async stream(_payload, opts) {
        await new Promise<void>((resolve) => {
          opts.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { ok: false, error_kind: "aborted" };
      },
    };
    const piCreated = AgentRuntimeFactory.create("pi", {
      provider: slowProvider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await piCreated.start();
    const pendingTurn = piCreated.runtime.runTurn({
      ...makeTurnReq(),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    setTimeout(() => void piCreated.dispose(), 20);
    const abortedRes = await pendingTurn;
    expect(abortedRes).toEqual({
      kind: "aborted",
      abort_reason: "shutdown",
      usage: { input_tokens: 522, output_tokens: 2048 },
    });

    // fake-prod
    vi.stubEnv("NODE_ENV", "production");
    expect(codeOf(() => AgentRuntimeFactory.create("fake", { results: [] }))).toContain(
      "factory_fake_in_production",
    );
  });

  it("passes LLMProviderFactory contract (each-kind, invalid, unknown, fake-prod, dispose) (C5-FAC-01b)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    expect(LLMProviderFactory.kinds().sort()).toEqual(["anthropic", "deepseek", "fake", "openai", "scripted"]);

    for (const kind of LLMProviderFactory.kinds()) {
      const created = LLMProviderFactory.create(kind, LLMProviderFactory.exampleConfig(kind));
      expect(typeof created.provider.countInputTokens).toBe("function");
      expect(typeof created.provider.stream).toBe("function");
      expect(created.port).toBe(created.provider);
      await created.start();
      await created.dispose();
      await created.dispose();
    }

    const inv = codeOf(() => LLMProviderFactory.create("anthropic", {}));
    expect(inv).toContain("factory_invalid_config");
    expect(inv).toContain("/model");

    expect(codeOf(() => LLMProviderFactory.create("mistral", {}))).toContain("factory_unknown_kind");

    vi.stubEnv("NODE_ENV", "production");
    expect(codeOf(() => LLMProviderFactory.create("fake", {}))).toContain(
      "factory_fake_in_production",
    );
  });

  it("exports zero types originating from @earendil-works/* in src/reasoning/index.ts (C5-ACL-01a)", () => {
    const entryPath = resolve("src/reasoning/index.ts");
    const configPath = resolve("tsconfig.json");
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, resolve("."));
    const program = ts.createProgram([entryPath], parsed.options);
    const checker = program.getTypeChecker();
    const sf = program.getSourceFile(entryPath);
    expect(sf).toBeDefined();

    const moduleSym = checker.getSymbolAtLocation(sf!);
    expect(moduleSym).toBeDefined();
    const exports = checker.getExportsOfModule(moduleSym!);
    const exportNames = exports.map((s) => s.getName());

    expect(exportNames).toContain("AgentRuntimeFactory");
    expect(exportNames).toContain("LLMProviderFactory");
    expect(exportNames).toContain("createStoreGoalView");
    expect(exportNames).toContain("ContextBuilder");
    expect(exportNames).toContain("READ_ONLY_TOOL_NAMES");
    expect(READ_ONLY_TOOL_NAMES).toEqual([
      "get_goal",
      "list_tasks",
      "get_task_result",
      "read_evidence",
    ]);

    const visited = new Set<ts.Type>();
    const violations: string[] = [];

    function inspectType(type: ts.Type, originName: string, depth: number): void {
      if (depth > 8 || visited.has(type)) return;
      visited.add(type);
      const sym = type.getSymbol() ?? type.aliasSymbol;
      if (sym) {
        for (const decl of sym.getDeclarations() ?? []) {
          const fileName = decl.getSourceFile().fileName;
          if (fileName.includes("@earendil-works")) {
            violations.push(`${originName} -> ${sym.getName()} (${fileName})`);
          }
        }
      }
      if (type.isUnionOrIntersection()) {
        for (const t of type.types) inspectType(t, originName, depth + 1);
      }
      for (const prop of type.getProperties()) {
        const pt = checker.getTypeOfSymbol(prop);
        inspectType(pt, `${originName}.${prop.getName()}`, depth + 1);
      }
      for (const sig of type.getCallSignatures()) {
        inspectType(sig.getReturnType(), `${originName}()`, depth + 1);
        for (const param of sig.getParameters()) {
          inspectType(checker.getTypeOfSymbol(param), `${originName}(${param.getName()})`, depth + 1);
        }
      }
    }

    for (const sym of exports) {
      const resolvedSym =
        sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
      for (const decl of resolvedSym.getDeclarations() ?? []) {
        const fileName = decl.getSourceFile().fileName;
        if (fileName.includes("@earendil-works")) {
          violations.push(`${sym.getName()} (${fileName})`);
        }
      }
      const type = checker.getDeclaredTypeOfSymbol(resolvedSym);
      inspectType(type, sym.getName(), 0);
      const valType = checker.getTypeOfSymbol(resolvedSym);
      inspectType(valType, sym.getName(), 0);
    }

    expect(violations).toEqual([]);
  }, 30_000);
});
