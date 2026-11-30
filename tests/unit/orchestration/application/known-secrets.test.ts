// R4-07: a non-pattern secret must not cross startup, dispatch, seal, or Policy.
import { formalAllowedTools, formalDetectRunaway } from "./r6-helpers.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { someTokens } from "../../../helpers/builders.js";
import { importAllOrFail, importOrFail } from "../../../helpers/importOrFail.js";

const SECRET = "src-secret-glob-value";
const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN = "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OUTBOX = "o_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const DECISION = "e_01ARZ3NDEKTSV4RRFFQ69G5FBV";
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

type AssertPayload = (type: string, payload: unknown, known?: readonly string[]) => unknown;

function runMain(env: Record<string, string>, hook: boolean): { status: number | null; stdout: string; stderr: string } {
  const hookPath = fileURLToPath(new URL("./secret-factory-hook.mjs", import.meta.url));
  const args = hook
    ? ["--experimental-strip-types", "--import", hookPath, "src/main.ts"]
    : ["--experimental-strip-types", "src/main.ts"];
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    env,
    encoding: "utf8",
    timeout: 20_000,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function baseHostEnv(): Record<string, string> {
  const tokens = someTokens("r407");
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: "/tmp",
    DATABASE_URL: `postgres://app:${tokens.dbPassword}@127.0.0.1:1/cimedic`,
    CIMEDIC_LLM_PROVIDER: "scripted",
    CIMEDIC_TOKEN_VIEWER: tokens.viewer,
    CIMEDIC_TOKEN_OPERATOR: tokens.operator,
    CIMEDIC_TOKEN_ADMIN: tokens.admin,
    OPENAI_API_KEY: SECRET,
  };
}

it("scrubs a known secret from a config refusal on stderr", () => {
  const refused = runMain({
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: "/tmp",
    OPENAI_API_KEY: SECRET,
    [`CIMEDIC_${SECRET}`]: "1",
  }, false);
  expect(refused.status).toBe(78);
  expect(refused.stderr).toContain("unknown key");
  expect(refused.stderr).not.toContain(SECRET);
});

it("scrubs a known secret from the NotImplemented line after the config flush", () => {
  const missing = runMain(baseHostEnv(), true);
  expect(missing.status, missing.stderr.slice(0, 500)).toBe(11);
  expect(missing.stdout).toMatch(/"msg"\s*:\s*"config"/);
  expect(missing.stderr).toContain("NotImplemented");
  expect(missing.stderr).not.toContain(SECRET);
});

it("scrubs a known secret from a live NotImplemented detail", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const leaked = wireLiveHost({
    knownSecrets: [SECRET],
    domain: {
      EventStoreFactory: {
        create() {
          throw new Error(`NotImplemented: store ${SECRET}`);
        },
      },
    },
    registry: { create() { return {}; } },
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
  });
  expect(leaked.ok).toBe(false);
  if (!leaked.ok) {
    expect(leaked.detail).toContain("NotImplemented");
    expect(leaked.detail).not.toContain(SECRET);
  }
});

it("scrubs a known secret from an executor failure", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const notes: string[] = [];
  const failed: unknown[] = [];
  let claimed = false;
  const store = {
    start() {},
    claimCommands(input: { kinds: string[] }) {
      if (claimed || !input.kinds.includes("start_worker")) return [];
      claimed = true;
      return [{
        goalId: GOAL,
        kind: "start_worker" as const,
        attempts: 1,
        outbox_id: OUTBOX,
        claim_token: "tok-secret",
      }];
    },
    completeCommand() {
      return { ok: true };
    },
    failCommand(_outboxId: string, _token: string, failure: unknown) {
      failed.push(failure);
    },
    withGoalTx(_goalId: string, _lease: unknown, run: (tx: unknown) => unknown) {
      return run({});
    },
    withEmergencyTx(_goalId: string, run: (tx: unknown) => unknown) {
      return run({});
    },
    subscribe() {
      return () => undefined;
    },
    recordHeartbeat() {},
    listKillPending() { return []; },
    takeOverForKill() {},
    resumeKill() {},
    // R19-H1: the resume scan's listing is a required port at start-up, like the three above.
    listIncompleteKills() { return []; },
  };
  const wired = wireLiveHost({
    knownSecrets: [SECRET],
    onExecutorError(line: string) {
      notes.push(line);
    },
    domain: {
      EventStoreFactory: { create() { return store; } },
      Goal: { rehydrate() { return {}; } },
      step() { return { state: {}, effects: [] }; },
      projection() { return {}; },
      detectRunaway: formalDetectRunaway,
      allowedTools: formalAllowedTools,
      emergencyStop() { return []; },
      check() { return { allow: true }; },
      AgentRuntime: { async runTurn() { return {}; } },
      ContextBuilder: { build() { return { prompt_version: "p3", system: "s", user: "u" }; } },
    },
    registry: {
      create() {
        return {
          port: {
            execute() {
              throw new Error(`executor ${SECRET} failed`);
            },
            recover() {
              return Promise.resolve({ kind: "retry", error: "later", delay_ms: 1 });
            },
            cleanup() {
              return Promise.resolve({ confirmed_gone: true });
            },
          },
        };
      },
    },
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  wired.host.doorbell();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await wired.host.shutdown();
  const published = JSON.stringify({ notes, failed });
  expect(published).not.toContain(SECRET);
  expect(notes.length).toBeGreaterThan(0);
  expect(failed.length).toBeGreaterThan(0);
});

it("redacts known secrets in event text and rejects them in structural fields", async () => {
  const assertPayload = (await importOrFail(
    "src/orchestration/application/seal.ts",
    "assertPayload",
  )) as AssertPayload;
  const redacted = assertPayload("policy.rejected", {
    decision_event_id: DECISION,
    turn_id: TURN,
    tool: "dispatch",
    rule: "schema",
    detail: `rejected ${SECRET}`,
    overreach: false,
    rejections_in_phase: 1,
  }, [SECRET]);
  expect(JSON.stringify(redacted)).not.toContain(SECRET);

  let thrown = "";
  try {
    assertPayload("goal.stopped", {
      reason: "internal_error",
      summary: "stop",
      side_effects: [{ kind: "workspace", ref: SECRET, final_state: "terminating" }],
    }, [SECRET]);
  } catch (error) {
    thrown = error instanceof Error ? error.message : "throw";
  }
  expect(thrown).not.toBe("");
  expect(thrown).not.toContain(SECRET);
});

it("runs writePipeline before Policy and keeps a known secret out of the decision", async () => {
  const settleTurn = await importOrFail("src/orchestration/application/turn.ts", "settleTurn");
  const settle = async (decision: unknown) => {
    const checks: unknown[] = [];
    const appended: unknown[] = [];
    await settleTurn({
      view: {
        goal_id: GOAL,
        kill_requested: false,
        terminal: false,
        open_turn_id: TURN,
        operator_kill_written: true,
        stop_reason: "",
        phase: "dispatch",
      },
      turnId: TURN,
      knownSecrets: [SECRET],
      result: {
        kind: "decision",
        name: "dispatch",
        decision,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
      step(state: unknown) {
        return { state, effects: [] };
      },
      policy: {
        check(_state: unknown, seen: unknown) {
          checks.push(seen);
          return { allow: true, flags: [] };
        },
      },
      store: {
        withGoalTx(_goalId: string, run: (tx: {
          append(event: unknown): { id: string };
          writeProjection(projection: unknown, source: string): void;
          writeCursor(cursor: number): void;
        }) => void) {
          run({
            append(event) {
              appended.push(event);
              return { id: DECISION };
            },
            writeProjection() {},
            writeCursor() {},
          });
        },
      },
    });
    return { checks, appended };
  };

  const structural = await settle({
    tool: "dispatch",
    args: { objective: "fix the off-by-one", scope_globs: [SECRET] },
  });
  expect(JSON.stringify(structural.checks)).not.toContain(SECRET);
  expect(JSON.stringify(structural.appended)).not.toContain(SECRET);
  expect(structural.checks).toEqual([]);

  const text = await settle({
    tool: "dispatch",
    args: { objective: `please ${SECRET}`, scope_globs: ["src/**"] },
  });
  expect(text.checks).toHaveLength(1);
  expect(JSON.stringify(text.checks)).not.toContain(SECRET);
  expect(JSON.stringify(text.appended)).not.toContain(SECRET);
});
