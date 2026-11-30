import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ContextBuilder,
  FilePromptStore,
  PromptStartupError,
  StoreUnavailableError,
  createPromptStore,
  createStoreGoalView,
  type EventEnvelope,
  type GoalSnapshot,
  type GoalView,
  type Logger,
  type PromptStore,
} from "../../../src/reasoning/index.js";

const REPO_ROOT = resolve(process.cwd());
const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const EV_OLD = "e_01ARZ3NDEKTSV4RRFFQ69G5E03";
const tempDirs: string[] = [];

function makeTempDir(prefix = "c5-r18-04-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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

function createDeploymentTreeCopy(label: string): string {
  const tree = makeTempDir(`cimedic-r18-04-${label}-`);
  cpSync(join(REPO_ROOT, "src"), join(tree, "src"), { recursive: true });
  cpSync(join(REPO_ROOT, "contracts"), join(tree, "contracts"), { recursive: true });
  cpSync(join(REPO_ROOT, "tsconfig.json"), join(tree, "tsconfig.json"));
  cpSync(join(REPO_ROOT, "package.json"), join(tree, "package.json"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(tree, "node_modules"), "dir");
  mkdirSync(join(tree, "fixtures"), { recursive: true });
  return tree;
}

function baseMainEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"],
    NODE_ENV: "production",
    DATABASE_URL: "postgres://user:r18_pass_1234567890@127.0.0.1:5432/cimedic",
    CIMEDIC_LLM_PROVIDER: "openai",
    CIMEDIC_LLM_MODEL: "gpt-test",
    OPENAI_API_KEY: "sk-r18-04-prompt-startup-test-12345678",
    CIMEDIC_TOKEN_VIEWER: "r18_viewer_token_aaaaaaaaaaaaaaaaaaaa1111",
    CIMEDIC_TOKEN_OPERATOR: "r18_operator_token_bbbbbbbbbbbbbbbbbb2222",
    CIMEDIC_TOKEN_ADMIN: "r18_admin_token_ccccccccccccccccccccc3333",
    CIMEDIC_LOG_LEVEL: "info",
    ...extra,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  return env;
}

function makeBaseGoal(): GoalSnapshot {
  return {
    goal_id: GOAL_A,
    tenant_id: "default",
    fixture: "fix-math",
    scenario: "s1",
    origin: "fixture",
    state: "dispatch",
    objective: "fix test",
    allowed_scope: ["src/**"],
    evidence: [],
    budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
  };
}

function makeGoalView(anchor: EventEnvelope | null): GoalView {
  return {
    async getGoal() {
      return makeBaseGoal();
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
      return anchor;
    },
    async listEvents() {
      return anchor ? [anchor] : [];
    },
  };
}

describe("R18-04 (Auditor 2 #2 & Auditor 1 Imp #1): validate {{allowed_tools}} placeholder & feedback anchor goal_seq", () => {
  it("rejects valid-version Markdown prompt missing {{allowed_tools}} in FilePromptStore.load() and src/main.ts startup (exit 78)", async () => {
    const dir = makeTempDir("r18-md-no-placeholder-");
    const mdWithoutPlaceholder = [
      "prompt_version: p1",
      "You only propose decisions; you cannot execute anything.",
      "",
      "## Tool Descriptions",
      "- classify: Classify {{allowed_tools}} should not count inside tool descriptions.",
      "- stop: Stop safely.",
      "",
    ].join("\n");
    writeFileSync(join(dir, "p1.md"), mdWithoutPlaceholder);

    const store = new FilePromptStore({ prompts_dir: dir });
    await expect(store.load()).rejects.toThrow(PromptStartupError);
    await expect(store.load()).rejects.toMatchObject({
      exitCode: 78,
      message: "prompt missing allowed_tools placeholder",
    });

    const deployTree = createDeploymentTreeCopy("md-no-placeholder");
    writeFileSync(
      join(deployTree, "src", "reasoning", "prompts", "p1.md"),
      mdWithoutPlaceholder,
    );
    const res = spawnSync(process.execPath, [join(deployTree, "src", "main.ts")], {
      cwd: deployTree,
      env: baseMainEnv(),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(res.signal).toBeNull();
    expect(res.status).toBe(78);
    expect(res.stdout).not.toContain('"msg":"config"');
    expect(res.stderr).toContain("prompt missing allowed_tools placeholder");
    expect(res.stderr).not.toMatch(/^\s+at\s+/m);
  }, 15_000);

  it("rejects valid-version JSON prompt missing {{allowed_tools}} in FilePromptStore.load() and src/main.ts startup (exit 78)", async () => {
    const dir = makeTempDir("r18-json-no-placeholder-");
    const jsonWithoutPlaceholder = JSON.stringify({
      prompt_version: "p1",
      system_template: "prompt_version: p1\nYou only propose decisions; you cannot execute anything.",
      tool_descriptions: { classify: "Classify goal", stop: "Stop safely" },
    });
    writeFileSync(join(dir, "p1.json"), jsonWithoutPlaceholder);

    const store = createPromptStore({ prompts_dir: dir });
    await expect(store.load()).rejects.toThrow(PromptStartupError);
    await expect(store.load()).rejects.toMatchObject({
      exitCode: 78,
      message: "prompt missing allowed_tools placeholder",
    });

    const deployTree = createDeploymentTreeCopy("json-no-placeholder");
    unlinkSync(join(deployTree, "src", "reasoning", "prompts", "p1.md"));
    writeFileSync(
      join(deployTree, "src", "reasoning", "prompts", "p1.json"),
      jsonWithoutPlaceholder,
    );
    const res = spawnSync(process.execPath, [join(deployTree, "src", "main.ts")], {
      cwd: deployTree,
      env: baseMainEnv(),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(res.signal).toBeNull();
    expect(res.status).toBe(78);
    expect(res.stdout).not.toContain('"msg":"config"');
    expect(res.stderr).toContain("prompt missing allowed_tools placeholder");
  }, 15_000);

  it("deterministically emits every phase-allowed decision tool in ContextBuilder.build() even when a custom PromptStore omits {{allowed_tools}}", async () => {
    const customStore: PromptStore = {
      async load() {
        return {
          prompt_version: "p1",
          system_template: "prompt_version: p1\nMinimal custom template without placeholder.",
          tool_descriptions: {
            dispatch: "Dispatch a worker task.",
            stop: "Stop safely.",
            submit_plan: "Propose a plan.",
          },
        };
      },
    };
    const builder = new ContextBuilder({
      goalView: makeGoalView(null),
      secrets: { get: () => undefined, allValues: () => [] },
      prompts: customStore,
      logger: makeLogger(),
    });
    const built = await builder.build(
      {
        tenant_id: "default",
        goal_id: GOAL_A,
        phase: "dispatch",
        attempt: 1,
        awaiting_seq: 1,
        allowed_tools: ["dispatch", "stop"],
      },
      new AbortController().signal,
    );
    expect(built.system).toContain("- dispatch: Dispatch a worker task.");
    expect(built.system).toContain("- stop: Stop safely.");
    expect(built.system).not.toContain("submit_plan");
  });

  it("fails closed with StoreUnavailableError in ContextBuilder.build() and createStoreGoalView().readEvent() when feedback anchor goal_seq mismatches awaiting_seq or is missing", async () => {
    const staleSeqAnchor: EventEnvelope = {
      event_id: EV_OLD,
      tenant_id: "default",
      goal_id: GOAL_A,
      goal_seq: 3, // stale seq when awaiting_seq = 9 is requested!
      ts: "2026-11-28T00:00:00.000Z",
      type: "policy.rejected",
      v: 1,
      actor: "policy",
      payload: { rule: "scope", detail: "STALE_SEQ3_FEEDBACK_MUST_NOT_LEAK" },
    };

    const validPromptStore: PromptStore = {
      async load() {
        return {
          prompt_version: "p1",
          system_template: "prompt_version: {{prompt_version}}\nAllowed:\n{{allowed_tools}}",
          tool_descriptions: { dispatch: "dispatch", stop: "stop" },
        };
      },
    };

    // 1. ContextBuilder with wrong goal_seq (3 !== 9) on same Goal & tenant MUST fail closed!
    const bWrongSeq = new ContextBuilder({
      goalView: makeGoalView(staleSeqAnchor),
      secrets: { get: () => undefined, allValues: () => [] },
      prompts: validPromptStore,
      logger: makeLogger(),
    });
    await expect(
      bWrongSeq.build(
        {
          tenant_id: "default",
          goal_id: GOAL_A,
          phase: "dispatch",
          attempt: 2,
          awaiting_seq: 9,
          allowed_tools: ["dispatch", "stop"],
        },
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(StoreUnavailableError);

    // 2. ContextBuilder with missing goal_seq on same Goal & tenant MUST fail closed!
    const missingSeqAnchor = { ...staleSeqAnchor } as unknown as Record<string, unknown>;
    delete missingSeqAnchor["goal_seq"];
    const bMissingSeq = new ContextBuilder({
      goalView: makeGoalView(missingSeqAnchor as unknown as EventEnvelope),
      secrets: { get: () => undefined, allValues: () => [] },
      prompts: validPromptStore,
      logger: makeLogger(),
    });
    await expect(
      bMissingSeq.build(
        {
          tenant_id: "default",
          goal_id: GOAL_A,
          phase: "dispatch",
          attempt: 2,
          awaiting_seq: 9,
          allowed_tools: ["dispatch", "stop"],
        },
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(StoreUnavailableError);

    // 3. createStoreGoalView().readEvent() via getBySeq fast path returning wrong goal_seq MUST fail closed!
    const storeView = createStoreGoalView({
      tenant_id: "default",
      events: {
        async listByGoal() {
          return [staleSeqAnchor];
        },
        async getBySeq() {
          return staleSeqAnchor;
        },
      },
      artifacts: {
        async getArtifact() {
          return null;
        },
      },
    });
    await expect(
      storeView.readEvent(GOAL_A, 9, new AbortController().signal),
    ).rejects.toBeInstanceOf(StoreUnavailableError);
  });
});
