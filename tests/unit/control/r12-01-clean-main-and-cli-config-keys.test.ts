// R12-01 Canon TDD regression tests (Auditor 1 C1, C2; Auditor 2 #6: C1-CFG-01, C1-CFG-01b, H-18 R52, C7-API-10/12, C7-AUD-01, C7-KILL-01):
// 1. `src/main.ts` rejects unregistered `CIMEDIC_TEST_INMEMORY_STORE=true` with exit 78 even under `NODE_ENV=test`,
//    removes the R52 bypass & `requireWriteConfinement: false` from `src/main.ts`, and `src/control` exports NO
//    test-only in-memory store.
// 2. Test-harness HTTP composition (`createHttpServer` + `createGoalService` + `inmemory-host-harness.ts` reading
//    `cimedic.json` & `TRUSTED.lock` `entries`) starts a `shop/off-by-one` Goal ACTIVE (`state: "classify"`,
//    `origin: "fixture"`), records real operator audit rows, kills the ACTIVE Goal via CLI `kill <id>` writing
//    `operator.kill` + `goal.stopped` correlated to that exact `kill_id` + matching audit row, and drains an
//    in-flight slow HTTP request across `server.close()`.
// 3. CLI config validation (`resolveClientCliConfig`, `runCli`, AND real `src/cli-main.ts`) enforces C1's full
//    key/flag/testOnly allowlist: unknown `CIMEDIC_*` env vars, unknown YAML keys, unknown flags, and test-only
//    keys outside `NODE_ENV=test` ALL exit 78 with 0 HTTP requests and 0 pending-kill writes — while still
//    skipping server `script_path` file reads on disk.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { createTraceService } from "../../../src/audit/index.js";
import * as control from "../../../src/control/index.js";
import {
  ApiClientFactory,
  createHttpServer,
  EXIT_CODES,
  resolveClientCliConfig,
  runCli,
  type ControlLogger,
  type ControlTelemetry,
} from "../../../src/control/index.js";
import { createGoalService } from "../../../src/orchestration/index.js";
import { createInMemoryTestHostPorts } from "./inmemory-host-harness.js";
import { bindTestControlServer } from "./loopback-http-helper.js";

const REPO_ROOT = resolve(process.cwd());
const OPENAPI_YAML = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const SHOP_OFF_BY_ONE_COMMIT = "d4ebec1ec6f7ea39eb68f8075baf2d6af1890667";

const VIEWER_TOK = "viewer_r12_01_token_0123456789abcdef012345";
const OPERATOR_TOK = "operator_r12_01_token_0123456789abcdef0123";
const ADMIN_TOK = "admin_r12_01_token_0123456789abcdef0123456";
const GOAL_ID = "g_01JD0000000000000000R1201A";

function noopLogger(): ControlLogger {
  const self: ControlLogger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => self,
  };
  return self;
}

function noopTelemetry(): ControlTelemetry {
  return {
    startSpan: () => ({ setAttr: () => undefined, recordError: () => undefined, end: () => undefined }),
    counter: () => ({ inc: () => undefined }),
    histogram: () => ({ observe: () => undefined }),
  };
}

function makeIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (c: string) => {
        stdout += c;
      },
      stderr: (c: string) => {
        stderr += c;
      },
      isTTY: false,
    },
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

function writeMinimalScript(dir: string): string {
  const scriptPath = join(dir, "script.json");
  writeFileSync(
    scriptPath,
    JSON.stringify({
      script_version: 1,
      phases: {
        classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "test" } }] }] }],
        dispatch: [{ attempt: 1, steps: [{ tool_calls: [{ name: "stop", arguments: { reason_code: "policy_denied", summary: "s" } }] }] }],
        finalize: [{ steps: [{ tool_calls: [{ name: "finish", arguments: { outcome: "fixed", summary: "ok", evidence: [] } }] }] }],
      },
    }),
  );
  return scriptPath;
}

describe("R12-01 clean src/main.ts (no env backdoor / R52 bypass) and full C1 key validation in CLI", () => {
  it("A1 C1 / A2 #6: src/main.ts rejects CIMEDIC_TEST_INMEMORY_STORE=true with exit 78 even under NODE_ENV=test and removes R52/test-store bypasses", () => {
    const mainSrc = readFileSync(join(REPO_ROOT, "src/main.ts"), "utf8");
    expect(mainSrc).not.toContain("CIMEDIC_TEST_INMEMORY_STORE");
    expect(mainSrc).not.toContain("createTestInMemoryHostPorts");
    expect(mainSrc).not.toContain("limitsDefaults");
    expect(mainSrc).not.toContain("requireWriteConfinement: false");
    expect(
      (control as Record<string, unknown>)["createTestInMemoryHostPorts"],
      "production src/control index MUST NOT export createTestInMemoryHostPorts",
    ).toBeUndefined();

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r12-01-main-reject-"));
    try {
      const scriptPath = writeMinimalScript(tmp);
      const dataDir = join(tmp, "data");
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const res = spawnSync(process.execPath, [join(REPO_ROOT, "src/main.ts")], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 10_000,
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          NODE_ENV: "test",
          DATABASE_URL: "postgres://app:dbpass_r12_01_0123456789abcdef@127.0.0.1:1/cimedic",
          CIMEDIC_LLM_PROVIDER: "scripted",
          CIMEDIC_SCRIPT_PATH: scriptPath,
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_API_BIND: "127.0.0.1",
          CIMEDIC_API_PORT: "18881",
          CIMEDIC_API_URL: "http://127.0.0.1:18881",
          CIMEDIC_TOKEN_VIEWER: VIEWER_TOK,
          CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK,
          CIMEDIC_TOKEN_ADMIN: ADMIN_TOK,
          CIMEDIC_TEST_INMEMORY_STORE: "true",
        },
      });
      expect(res.status, `stdout=${res.stdout} stderr=${res.stderr}`).toBe(EXIT_CODES.CONFIG_ERROR);
      expect(res.stderr).toMatch(/unknown key CIMEDIC_TEST_INMEMORY_STORE/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 C1 / A2 #6: test-harness HTTP composition starts shop/off-by-one ACTIVE, kills it with correlated kill_id + audit row, and drains slow HTTP across server.close()", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r12-01-harness-"));
    const dataDir = join(tmp, "host-data");
    const cliDataDir = join(tmp, "cli-data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(cliDataDir, { recursive: true, mode: 0o700 });

    const ports = createInMemoryTestHostPorts({
      repoRoot: REPO_ROOT,
      dataDir,
      fixturesRoot: "./fixtures",
    });
    const goalService = createGoalService({
      store: ports.store,
      artifactStore: ports.artifactStore,
      fixtureLoader: ports.fixtureLoader,
      flags: {
        "worker.real": false,
        "sandbox.container": false,
        "review.llm": false,
        "trigger.github": false,
        "workflow.large": false,
        "telemetry.otlp": false,
      },
      knownSecrets: [],
      maxActiveGoals: 5,
      nodeEnv: "test",
      limitsDefaults: { guard_output_bytes_max: 262_144 },
    });
    const traceService = createTraceService({
      reader: ports.eventReader,
      clock: { now: () => new Date().toISOString() },
    });
    const server = createHttpServer({
      openApiYaml: OPENAPI_YAML,
      tokens: { viewer: VIEWER_TOK, operator: OPERATOR_TOK, admin: ADMIN_TOK },
      allowNonLoopback: false,
      logger: noopLogger(),
      telemetry: noopTelemetry(),
      goalService,
      traceService,
      readiness: ports.readiness,
      auditSink: ports.auditSink,
      requireWriteConfinement: false,
    });

    const bound = await bindTestControlServer(server, 18882);
    try {
      const reqFile = join(tmp, "submit.json");
      writeFileSync(
        reqFile,
        JSON.stringify({
          idempotency_key: "r12-01-active-submit-0001",
          body: {
            trigger: "manual",
            objective: "R12-01 active fixture goal kill verification",
            target: {
              kind: "local-fixture",
              fixture: "shop",
              scenario: "off-by-one",
              base_commit: SHOP_OFF_BY_ONE_COMMIT,
              allowed_scope: ["src/**"],
            },
            acceptance: { command_id: "test" },
            evidence_inline: [{ kind: "ci_log", content: "FAIL tests/cart.test.mjs" }],
          },
        }),
      );

      const apiClient = ApiClientFactory.create("http", {
        baseUrl: bound.baseUrl,
        fetchImpl: bound.fetchImpl,
      }).port;

      const ioSub = makeIo();
      const subCode = await runCli(["goal", "submit", "--request-file", reqFile], {
        env: {
          CIMEDIC_API_URL: bound.baseUrl,
          CIMEDIC_DATA_DIR: cliDataDir,
          CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK,
        },
        cwd: tmp,
        io: ioSub.io,
        apiClient,
      });
      expect(subCode, `stdout=${ioSub.stdout} stderr=${ioSub.stderr}`).toBe(EXIT_CODES.SUCCESS);
      const goalId = /g_[0-9A-HJKMNP-TV-Z]{26}/.exec(ioSub.stdout)?.[0] ?? "";
      expect(goalId).toMatch(/^g_/);

      // Verify submitted Goal started ACTIVE (`state: "classify"`, NOT stopped as `external`!)
      const recBeforeKill = ports.getGoalRecord(goalId);
      expect(recBeforeKill).not.toBeNull();
      expect(recBeforeKill!.goal["state"], "trusted fixture Goal MUST start ACTIVE (classify)").toBe("classify");
      expect(recBeforeKill!.goal["stop_reason"]).toBeNull();
      expect(recBeforeKill!.events.map((e) => e["type"])).toEqual(["goal.received"]);

      // Now kill the ACTIVE Goal via CLI and verify correlated kill_id events + terminal state + audit rows!
      const ioKill = makeIo();
      const killCode = await runCli(["kill", goalId], {
        env: {
          CIMEDIC_API_URL: bound.baseUrl,
          CIMEDIC_DATA_DIR: cliDataDir,
          CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK,
        },
        cwd: tmp,
        io: ioKill.io,
        apiClient,
        pollIntervalMs: 25,
        killConfirmTimeoutMs: 4_000,
      });
      expect(killCode, `stdout=${ioKill.stdout} stderr=${ioKill.stderr}`).toBe(EXIT_CODES.SUCCESS);

      const recAfterKill = ports.getGoalRecord(goalId)!;
      expect(recAfterKill.goal["state"]).toBe("stopped");
      expect(recAfterKill.goal["stop_reason"]).toBe("kill_switch");
      expect(recAfterKill.goal["kill_requested"]).toBe(true);
      const killEv = recAfterKill.events.find((e) => e["type"] === "operator.kill");
      const stopEv = recAfterKill.events.find((e) => e["type"] === "goal.stopped");
      expect(killEv, "operator.kill event MUST be recorded").toBeDefined();
      expect(stopEv, "goal.stopped event MUST be recorded").toBeDefined();
      const killId = String((killEv!["payload"] as Record<string, unknown>)["kill_id"] ?? "");
      expect(killId).toMatch(/^kill-[0-9a-f]{32}$/);
      expect(stopEv!["causation_id"]).toBe(killEv!["id"]);
      expect((stopEv!["payload"] as Record<string, unknown>)["reason"]).toBe("kill_switch");

      const matchingAudit = ports.auditRecords.find(
        (a) => a.action === "kill_goal" && a.target === goalId && (a.detail as Record<string, unknown> | undefined)?.["kill_id"] === killId,
      );
      expect(matchingAudit, `expected matching kill_goal audit row for kill_id=${killId}`).toBeDefined();

      // Verify in-flight slow HTTP request drains cleanly across server.close()
      ports.setReadDelayMs(250);
      const inFlight = bound.fetchImpl(`${bound.baseUrl}/v1/goals/${goalId}`, {
        headers: { authorization: `Bearer ${VIEWER_TOK}` },
        redirect: "manual",
      });
      await new Promise((r) => setTimeout(r, 40));
      const closeP = bound.close();
      const slowRes = await inFlight;
      expect(slowRes.status).toBe(200);
      await closeP;
    } finally {
      await bound.close().catch(() => undefined);
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 C2: CLI config validation rejects unknown CIMEDIC_* env keys, unknown YAML keys, unknown flags, and non-test testOnly keys with exit 78, 0 HTTP calls, and 0 pending-kill writes", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r12-01-cli-keys-"));
    try {
      const dataDir = join(tmp, "data");
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });

      // 1. Direct resolveClientCliConfig checks
      const unknownEnvRes = resolveClientCliConfig(
        { CIMEDIC_API_URL: "http://127.0.0.1:8787", CIMEDIC_UNKNOWN_OPT: "1" },
        tmp,
      );
      expect(unknownEnvRes.ok).toBe(false);
      if (!unknownEnvRes.ok) expect(unknownEnvRes.error).toMatch(/unknown key CIMEDIC_UNKNOWN_OPT/i);

      const unknownYamlPath = join(tmp, "unknown-key.yaml");
      writeFileSync(unknownYamlPath, "api_url: http://127.0.0.1:8787\nmade_up_yaml_key: 42\n");
      const unknownYamlRes = resolveClientCliConfig({ CIMEDIC_CONFIG: unknownYamlPath }, tmp);
      expect(unknownYamlRes.ok).toBe(false);
      if (!unknownYamlRes.ok) expect(unknownYamlRes.error).toMatch(/unknown key made_up_yaml_key/i);

      const unknownFlagRes = resolveClientCliConfig({ CIMEDIC_FLAG_NONEXISTENT: "true" }, tmp);
      expect(unknownFlagRes.ok).toBe(false);
      if (!unknownFlagRes.ok) expect(unknownFlagRes.error).toMatch(/unknown flag/i);

      const testOnlyOutOfTest = resolveClientCliConfig({ CIMEDIC_TEST_FAULT: "delay_read_ms:10" }, tmp);
      expect(testOnlyOutOfTest.ok).toBe(false);
      if (!testOnlyOutOfTest.ok) expect(testOnlyOutOfTest.error).toMatch(/test-only key CIMEDIC_TEST_FAULT/i);

      // Valid config with missing script_path MUST still succeed without touching disk!
      const validScriptYaml = join(tmp, "valid-missing-script.yaml");
      writeFileSync(
        validScriptYaml,
        `api_url: http://127.0.0.1:8787\nllm_provider: scripted\nscript_path: ${join(tmp, "does-not-exist.json")}\n`,
      );
      const validRes = resolveClientCliConfig({ CIMEDIC_CONFIG: validScriptYaml }, tmp);
      expect(validRes.ok, JSON.stringify(validRes)).toBe(true);

      // 2. Direct runCli with unknown CIMEDIC_* env and unknown YAML key -> exit 78, 0 HTTP calls, 0 pending-kill files!
      let fetchCalls = 0;
      const countingClient = ApiClientFactory.create("http", {
        baseUrl: "http://127.0.0.1:8787",
        fetchImpl: async () => {
          fetchCalls += 1;
          throw new Error("must not call HTTP on invalid CLI config");
        },
      }).port;

      const io1 = makeIo();
      const code1 = await runCli(["kill", "--all"], {
        env: {
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_TOKEN_ADMIN: "tok-admin",
          CIMEDIC_UNKNOWN_ENV_KEY: "boom",
        },
        cwd: tmp,
        io: io1.io,
        apiClient: countingClient,
      });
      expect(code1).toBe(EXIT_CODES.CONFIG_ERROR);
      expect(io1.stderr).toMatch(/unknown key CIMEDIC_UNKNOWN_ENV_KEY/i);
      expect(fetchCalls).toBe(0);
      expect(existsSync(join(dataDir, "cli", "pending-kill"))).toBe(false);

      const io2 = makeIo();
      const code2 = await runCli(["kill", GOAL_ID], {
        env: {
          CIMEDIC_CONFIG: unknownYamlPath,
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_TOKEN_OPERATOR: "tok-op",
        },
        cwd: tmp,
        io: io2.io,
        apiClient: countingClient,
      });
      expect(code2).toBe(EXIT_CODES.CONFIG_ERROR);
      expect(io2.stderr).toMatch(/unknown key made_up_yaml_key/i);
      expect(fetchCalls).toBe(0);
      expect(existsSync(join(dataDir, "cli", "pending-kill"))).toBe(false);

      // 3. Real src/cli-main.ts subprocess with fetch spy -> unknown env & unknown YAML key exit 78, 0 HTTP, 0 files!
      const logPath = join(tmp, "http-calls.log");
      const hookPath = join(tmp, "fetch-spy.mjs");
      writeFileSync(
        hookPath,
        `import { appendFileSync } from "node:fs";\nglobalThis.fetch = async (url) => { appendFileSync(${JSON.stringify(logPath)}, String(url) + "\\n"); throw new Error("unexpected"); };\n`,
      );

      for (const extraEnv of [
        { CIMEDIC_BOGUS_CLI_KEY: "1" },
        { CIMEDIC_CONFIG: unknownYamlPath },
        { CIMEDIC_TEST_FAULT: "delay_read_ms:50" },
      ]) {
        const sub = spawnSync(
          process.execPath,
          ["--import", pathToFileURL(hookPath).href, join(REPO_ROOT, "src/cli-main.ts"), "kill", "--all"],
          {
            cwd: tmp,
            encoding: "utf8",
            timeout: 10_000,
            env: {
              PATH: process.env["PATH"] ?? "/usr/bin:/bin",
              CIMEDIC_DATA_DIR: dataDir,
              CIMEDIC_TOKEN_ADMIN: "tok-admin-short",
              ...extraEnv,
            },
          },
        );
        expect(sub.status, `extraEnv=${JSON.stringify(extraEnv)} stderr=${sub.stderr}`).toBe(EXIT_CODES.CONFIG_ERROR);
      }
      expect(existsSync(logPath), "0 HTTP requests allowed when CLI config has unknown/disallowed keys").toBe(false);
      const pendingDir = join(dataDir, "cli", "pending-kill");
      const pendingEntries = existsSync(pendingDir) ? readdirSync(pendingDir) : [];
      expect(pendingEntries).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);
});
