// R9-05 TDD regression tests (Auditor 1 C5, Auditor 1 Important #1, Auditor 2 Important #2):
// 1. CLI YAML `api_url` wiring per C1-CFG-01 precedence (`CIMEDIC_API_URL` > `CIMEDIC_CONFIG` YAML > default):
//    YAML-only `api_url` reaches the configured instance for `kill`, `kill --resume`, and `status` in BOTH
//    `runCli` and the real `src/cli-main.ts` composition root; env overrides YAML.
// 2. `kill` confirmation polling treats transient HTTP 503 as retryable within the 15s confirmation deadline
//    (C7-KILL-03): recovers when server returns terminal events, or reports member status + exits 11 on timeout.
// 3. Strict `cli-state.ts` custody rejects group-writable (`0o022`) ancestors, state dirs, and record files,
//    and detects TOCTOU parent/directory swaps between check and file read -> 0 credentialed HTTP requests.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { stoppedKillEvent } from "../../helpers/c1-kill-envelope.js";
import {
  ApiClientFactory,
  ApiHttpError,
  EXIT_CODES,
  inspectPendingKills,
  listPendingKills,
  runCli,
  savePendingKill,
} from "../../../src/control/index.js";

const REPO_ROOT = resolve(process.cwd());
const GOAL_ID = "g_01JD00000000000000000000R9";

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

describe("R9-05 CLI YAML api_url wiring, 15s 503 kill confirmation retry, and strict cli-state custody", () => {
  it("A1 C5: YAML-only api_url reaches configured instance for kill, kill --resume, and status (and CIMEDIC_API_URL overrides YAML) in runCli and src/cli-main.ts", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r9-05-yaml-apiurl-"));
    const dataDir = join(tmp, "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const yamlPath = join(tmp, "cimedic.yaml");
    writeFileSync(yamlPath, `api_url: "http://127.0.0.1:19876"\ndata_dir: ${JSON.stringify(dataDir)}\n`);

    const requestedUrls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      const instId = url.includes("19877") ? "inst-r905-19877" : "inst-r905-19876";
      const headers = {
        get: (name: string) => (name.toLowerCase() === "x-cimedic-instance-id" ? instId : null),
      };
      if (url.endsWith("/healthz")) {
        return { ok: true, status: 200, headers, text: async () => JSON.stringify({ status: "ok" }) };
      }
      if (url.endsWith(`/v1/goals/${GOAL_ID}/kill`)) {
        return {
          ok: true,
          status: 202,
          headers,
          text: async () => JSON.stringify({ accepted: true, request_id: "r_r905_1", kill_id: "kill-0123456789abcdef0123456789abcdef" }),
        };
      }
      if (url.includes(`/v1/goals/${GOAL_ID}/events`)) {
        return {
          ok: true,
          status: 200,
          headers,
          text: async () =>
            JSON.stringify({
              events: [stoppedKillEvent(GOAL_ID)],
              next_after: null,
              has_more: false,
            }),
        };
      }
      if (url.endsWith(`/v1/goals/${GOAL_ID}`)) {
        return {
          ok: true,
          status: 200,
          headers,
          text: async () =>
            JSON.stringify({
              id: GOAL_ID,
              state: "stopped",
              objective: "test",
              last_seq: 1,
            }),
        };
      }
      return {
        ok: false,
        status: 404,
        headers,
        text: async () => JSON.stringify({ error: { code: "not_found", message: "not found" } }),
      };
    }) as unknown as typeof fetch;

    try {
      // 1. YAML-only `api_url` for `goal show`
      const io1 = makeIo();
      const codeStatus = await runCli(["goal", "show", GOAL_ID], {
        env: {
          CIMEDIC_CONFIG: yamlPath,
          CIMEDIC_TOKEN_VIEWER: "tok-viewer",
        },
        cwd: tmp,
        io: io1.io,
      });
      expect(codeStatus, `stderr=${io1.stderr}`).toBe(EXIT_CODES.SUCCESS);
      expect(requestedUrls.some((u) => u.startsWith("http://127.0.0.1:19876/v1/goals/"))).toBe(true);
      expect(requestedUrls.some((u) => u.includes("127.0.0.1:8787"))).toBe(false);

      // 2. YAML-only `api_url` for `kill`
      requestedUrls.length = 0;
      const io2 = makeIo();
      const codeKill = await runCli(["kill", GOAL_ID], {
        env: {
          CIMEDIC_CONFIG: yamlPath,
          CIMEDIC_TOKEN_OPERATOR: "tok-op",
        },
        cwd: tmp,
        io: io2.io,
        pollIntervalMs: 10,
        killConfirmTimeoutMs: 500,
      });
      expect(codeKill, `stderr=${io2.stderr}`).toBe(EXIT_CODES.SUCCESS);
      expect(requestedUrls.some((u) => u === `http://127.0.0.1:19876/v1/goals/${GOAL_ID}/kill`)).toBe(true);
      expect(requestedUrls.some((u) => u.includes("127.0.0.1:8787"))).toBe(false);

      // 3. `CIMEDIC_API_URL` env overrides YAML per C1-CFG-01 for `kill --resume`
      requestedUrls.length = 0;
      savePendingKill(dataDir, {
        idempotency_key: "cli-kill-r905-env-override",
        scope: "goal",
        actor_role: "operator",
        goal_id: GOAL_ID,
        api_url: "http://127.0.0.1:19877",
        instance_id: "inst-r905-19877",
      });
      const io3 = makeIo();
      const codeResumeEnv = await runCli(["kill", "--resume"], {
        env: {
          CIMEDIC_CONFIG: yamlPath,
          CIMEDIC_API_URL: "http://127.0.0.1:19877",
          CIMEDIC_TOKEN_OPERATOR: "tok-op",
        },
        cwd: tmp,
        io: io3.io,
        pollIntervalMs: 10,
        killConfirmTimeoutMs: 500,
      });
      expect(codeResumeEnv, `stderr=${io3.stderr}`).toBe(EXIT_CODES.SUCCESS);
      expect(requestedUrls.some((u) => u === `http://127.0.0.1:19877/v1/goals/${GOAL_ID}/kill`)).toBe(true);
      expect(requestedUrls.some((u) => u.includes("19876"))).toBe(false);

      // 4. Real `src/cli-main.ts` composition root with YAML-only `api_url` on `kill --resume`
      const yamlMainPath = join(tmp, "cimedic-main.yaml");
      const dataDirMain = join(tmp, "data-main");
      mkdirSync(dataDirMain, { recursive: true, mode: 0o700 });
      writeFileSync(yamlMainPath, `api_url: "http://127.0.0.1:19878"\ndata_dir: ${JSON.stringify(dataDirMain)}\n`);
      savePendingKill(dataDirMain, {
        idempotency_key: "cli-kill-r905-main-yaml",
        scope: "goal",
        actor_role: "operator",
        goal_id: GOAL_ID,
        api_url: "http://127.0.0.1:19878",
        instance_id: "inst-r905-19878",
      });
      const fetchLogPath = join(tmp, "cli-main-fetch.log");
      const fetchHookPath = join(tmp, "mock-fetch-hook.mjs");
      writeFileSync(
        fetchHookPath,
        [
          'import { appendFileSync } from "node:fs";',
          `const logPath = ${JSON.stringify(fetchLogPath)};`,
          `const gid = ${JSON.stringify(GOAL_ID)};`,
          `const stoppedEvent = ${JSON.stringify(stoppedKillEvent(GOAL_ID))};`,
          'const hdrs = { get: (n) => (n.toLowerCase() === "x-cimedic-instance-id" ? "inst-r905-19878" : null) };',
          "globalThis.fetch = async (input) => {",
          "  const url = String(input);",
          '  appendFileSync(logPath, url + "\\n");',
          '  if (url.endsWith("/healthz")) {',
          '    return { ok: true, status: 200, headers: hdrs, text: async () => JSON.stringify({ status: "ok" }) };',
          "  }",
          "  if (url.endsWith(`/v1/goals/${gid}/kill`)) {",
          '    return { ok: true, status: 202, headers: hdrs, text: async () => JSON.stringify({ accepted: true, request_id: "r_r905_2", kill_id: "kill-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }) };',
          "  }",
          "  if (url.includes(`/v1/goals/${gid}/events`)) {",
          "    return { ok: true, status: 200, headers: hdrs, text: async () => JSON.stringify({ events: [stoppedEvent], next_after: null, has_more: false }) };",
          "  }",
          "  if (url.endsWith(`/v1/goals/${gid}`)) {",
          '    return { ok: true, status: 200, headers: hdrs, text: async () => JSON.stringify({ id: gid, state: "stopped", last_seq: 1 }) };',
          "  }",
          '  return { ok: false, status: 404, headers: hdrs, text: async () => JSON.stringify({ error: { code: "not_found", message: "nf" } }) };',
          "};",
        ].join("\n"),
      );
      const childRes = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(fetchHookPath).href, join(REPO_ROOT, "src/cli-main.ts"), "kill", "--resume"],
        {
          cwd: tmp,
          encoding: "utf8",
          env: {
            PATH: process.env["PATH"] ?? "/usr/bin:/bin",
            CIMEDIC_CONFIG: yamlMainPath,
            CIMEDIC_TOKEN_OPERATOR: "tok-operator-r9-05-valid-123456",
          },
          timeout: 15_000,
        },
      );
      expect(childRes.status, `stdout=${childRes.stdout} stderr=${childRes.stderr}`).toBe(0);
      expect(existsSync(fetchLogPath)).toBe(true);
      const mainUrls = readFileSync(fetchLogPath, "utf8").trim().split("\n");
      expect(mainUrls.some((u) => u === `http://127.0.0.1:19878/v1/goals/${GOAL_ID}/kill`)).toBe(true);
      expect(mainUrls.some((u) => u.includes("127.0.0.1:8787"))).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("A1 Imp #1 / C7-KILL-03: kill confirmation polling retries transient 503 within deadline and exits 11 with member report if 503 persists", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r9-05-kill-503-"));
    try {
      // 1. Two transient 503 responses followed by terminal event -> recovers & exits 0, clearing pending-kill
      const dataDir1 = join(tmp, "d1");
      mkdirSync(dataDir1, { recursive: true, mode: 0o700 });
      let eventCalls1 = 0;
      const fakeApi1 = ApiClientFactory.create("fake", {
        handler: {
          killGoal: async () => ({ accepted: true, request_id: "r_r905_3", kill_id: "kill-11111111111111111111111111111111" }),
          getGoal: async () => ({ id: GOAL_ID, state: "stopped", last_seq: 1 }),
          getGoalEvents: async () => {
            eventCalls1 += 1;
            if (eventCalls1 <= 2) {
              throw new ApiHttpError(503, "not_ready", "temporarily unavailable", "req_503");
            }
            return {
              events: [stoppedKillEvent(GOAL_ID)],
              next_after: null,
              has_more: false,
            };
          },
        },
      }).port;

      const io1 = makeIo();
      const code1 = await runCli(["kill", GOAL_ID], {
        env: { CIMEDIC_DATA_DIR: dataDir1, CIMEDIC_TOKEN_OPERATOR: "tok-op" },
        cwd: tmp,
        io: io1.io,
        apiClient: fakeApi1,
        pollIntervalMs: 10,
        killConfirmTimeoutMs: 1_000,
      });
      expect(code1, `stdout=${io1.stdout} stderr=${io1.stderr}`).toBe(EXIT_CODES.SUCCESS);
      expect(eventCalls1).toBe(3);
      expect(listPendingKills(dataDir1)).toEqual([]);

      // 2. Persistent 503 until confirmation deadline -> retries multiple times, prints member report,
      //    preserves pending-kill record, and returns EXIT_CODES.NOT_CONFIRMED_IN_TIME (11)!
      const dataDir2 = join(tmp, "d2");
      mkdirSync(dataDir2, { recursive: true, mode: 0o700 });
      let eventCalls2 = 0;
      const fakeApi2 = ApiClientFactory.create("fake", {
        handler: {
          killGoal: async () => ({ accepted: true, request_id: "r_r905_4", kill_id: "kill-22222222222222222222222222222222" }),
          getGoalEvents: async () => {
            eventCalls2 += 1;
            throw new ApiHttpError(503, "not_ready", "still draining", "req_503_persist");
          },
        },
      }).port;

      const io2 = makeIo();
      const code2 = await runCli(["kill", GOAL_ID], {
        env: { CIMEDIC_DATA_DIR: dataDir2, CIMEDIC_TOKEN_OPERATOR: "tok-op" },
        cwd: tmp,
        io: io2.io,
        apiClient: fakeApi2,
        pollIntervalMs: 15,
        killConfirmTimeoutMs: 90,
      });
      expect(code2, `stdout=${io2.stdout} stderr=${io2.stderr}`).toBe(EXIT_CODES.NOT_CONFIRMED_IN_TIME);
      expect(eventCalls2, "must keep polling across transient 503 until deadline").toBeGreaterThanOrEqual(2);
      expect(io2.stdout).toContain(GOAL_ID);
      expect(listPendingKills(dataDir2)).toHaveLength(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A2 Imp #2: cli-state rejects group-writable (0o022) parent/state dirs & files and catches TOCTOU parent swap with 0 credentialed requests", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r9-05-custody-"));
    try {
      // 1. Group-writable parent ancestor above dataDir (0o770) -> 0 credentialed HTTP requests!
      const sharedParent = join(tmp, "shared-group-parent");
      const dataUnderShared = join(sharedParent, "data");
      mkdirSync(join(dataUnderShared, "cli", "pending-kill"), { recursive: true, mode: 0o700 });
      writeFileSync(
        join(dataUnderShared, "cli", "pending-kill", "cli-kill-shared-parent.json"),
        JSON.stringify({
          idempotency_key: "cli-kill-shared-parent",
          scope: "goal",
          actor_role: "operator",
          goal_id: GOAL_ID,
        }),
        { mode: 0o600 },
      );
      chmodSync(sharedParent, 0o770);

      let httpCalls = 0;
      const spyApi = ApiClientFactory.create("fake", {
        handler: {
          killGoal: async () => {
            httpCalls += 1;
            return { accepted: true, request_id: "r_r905_5", kill_id: "kill-33333333333333333333333333333333" };
          },
          killAll: async () => {
            httpCalls += 1;
            return { accepted: true, request_id: "r_r905_6", kill_id: "kill-33333333333333333333333333333333", goal_ids: [] };
          },
        },
      }).port;

      const ioParent = makeIo();
      const codeParent = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_DATA_DIR: dataUnderShared, CIMEDIC_TOKEN_OPERATOR: "tok-op" },
        cwd: tmp,
        io: ioParent.io,
        apiClient: spyApi,
        pollIntervalMs: 10,
        killConfirmTimeoutMs: 50,
      });
      expect(codeParent).not.toBe(EXIT_CODES.SUCCESS);
      expect(httpCalls, "group-writable shared parent must yield 0 credentialed requests").toBe(0);
      chmodSync(sharedParent, 0o700);

      // 2. Group-writable pending-kill dir (0o770) -> 0 credentialed requests!
      const dataGwDir = join(tmp, "data-gw-dir");
      const pkDir = join(dataGwDir, "cli", "pending-kill");
      mkdirSync(pkDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(pkDir, "cli-kill-gw-dir.json"),
        JSON.stringify({
          idempotency_key: "cli-kill-gw-dir",
          scope: "goal",
          actor_role: "operator",
          goal_id: GOAL_ID,
        }),
        { mode: 0o600 },
      );
      chmodSync(pkDir, 0o770);
      const ioGwDir = makeIo();
      const codeGwDir = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_DATA_DIR: dataGwDir, CIMEDIC_TOKEN_OPERATOR: "tok-op" },
        cwd: tmp,
        io: ioGwDir.io,
        apiClient: spyApi,
        pollIntervalMs: 10,
        killConfirmTimeoutMs: 50,
      });
      expect(codeGwDir).not.toBe(EXIT_CODES.SUCCESS);
      expect(httpCalls, "group-writable pending-kill dir must yield 0 credentialed requests").toBe(0);
      chmodSync(pkDir, 0o700);

      // 3. Group-writable record file (0o660) -> rejected as corrupt/unsafe_mode, 0 credentialed requests!
      const dataGwFile = join(tmp, "data-gw-file");
      const pkFileDir = join(dataGwFile, "cli", "pending-kill");
      mkdirSync(pkFileDir, { recursive: true, mode: 0o700 });
      const recFile = join(pkFileDir, "cli-kill-gw-file.json");
      writeFileSync(
        recFile,
        JSON.stringify({
          idempotency_key: "cli-kill-gw-file",
          scope: "goal",
          actor_role: "operator",
          goal_id: GOAL_ID,
        }),
        { mode: 0o600 },
      );
      chmodSync(recFile, 0o660);
      const ioGwFile = makeIo();
      const codeGwFile = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_DATA_DIR: dataGwFile, CIMEDIC_TOKEN_OPERATOR: "tok-op" },
        cwd: tmp,
        io: ioGwFile.io,
        apiClient: spyApi,
        pollIntervalMs: 10,
        killConfirmTimeoutMs: 50,
      });
      expect(codeGwFile).not.toBe(EXIT_CODES.SUCCESS);
      expect(httpCalls, "group-writable record file must yield 0 credentialed requests").toBe(0);

      // 4. TOCTOU directory swap right between validation and reading pending-kill record ->
      //    inspectPendingKills detects changed (dev, ino) / swapped dir, returns dirError & 0 records!
      const dataOrig = join(tmp, "data-toctou");
      const dataSwapped = join(tmp, "data-toctou-evil");
      const dataBackup = join(tmp, "data-toctou-moved");
      mkdirSync(join(dataOrig, "cli", "pending-kill"), { recursive: true, mode: 0o700 });
      mkdirSync(join(dataSwapped, "cli", "pending-kill"), { recursive: true, mode: 0o700 });
      writeFileSync(
        join(dataOrig, "cli", "pending-kill", "cli-kill-toctou.json"),
        JSON.stringify({
          idempotency_key: "cli-kill-toctou",
          scope: "goal",
          actor_role: "operator",
          goal_id: GOAL_ID,
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(dataSwapped, "cli", "pending-kill", "cli-kill-toctou.json"),
        JSON.stringify({
          idempotency_key: "cli-kill-toctou",
          scope: "global",
          actor_role: "admin",
        }),
        { mode: 0o600 },
      );
      const inspected = (
        inspectPendingKills as unknown as (
          dir: string,
          opts?: { readonly beforeFileReadForTest?: () => void },
        ) => ReturnType<typeof inspectPendingKills>
      )(dataOrig, {
        beforeFileReadForTest: () => {
          renameSync(dataOrig, dataBackup);
          renameSync(dataSwapped, dataOrig);
        },
      });
      expect(inspected.dirError, "TOCTOU parent directory swap must fail closed with dirError").toBeDefined();
      expect(inspected.records, "TOCTOU swapped directory must return 0 records").toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
