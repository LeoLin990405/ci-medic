// R13-01 Canon TDD regression tests (Auditor 1 #1, Auditor 2 #2: C7-KILL-01b, C7-KILL-02, C7-KILL-03b [resume]):
// 1. Restart-stable store identity (`storeIdentity` + `tenantId`): restarting `createHttpServer` over the SAME
//    store preserves the exact `x-cimedic-instance-id` so legitimate `kill --resume` succeeds, while replacing
//    the store (or changing tenant) changes `x-cimedic-instance-id` and blocks `kill --resume` with 0 POSTs.
// 2. Pre-POST binding & fail-closed on missing `x-cimedic-instance-id`:
//    - Initial `kill --all` / `kill <goal>` refuses to POST when `/healthz` omits `x-cimedic-instance-id` or fails
//      (0 POST calls, retains pending record marked `unsubmitted: true` without `instance_id`).
//    - `kill --resume` on any record lacking `instance_id` (interrupted pre-bind / `unsubmitted: true` / legacy
//      without live `kill_id` proof) sends 0 mutating POSTs and retains the pending record; ONLY when `rec.kill_id`
//      is proven via non-mutating `getGoal`/`getGoalEvents` on the live backend does it confirm and clear.
// 3. Confirmation `GET` reads (`getGoal` and `getGoalEvents` in `confirmKillMembers`) strictly verify
//    `x-cimedic-instance-id`: a swapped backend or missing header mid-confirmation is rejected as unconfirmed,
//    retaining the pending record and exiting `EXIT_CODES.NOT_CONFIRMED_IN_TIME` (11).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createTraceService } from "../../../src/audit/index.js";
import {
  ApiClientFactory,
  createHttpServer,
  EXIT_CODES,
  listPendingKills,
  runCli,
  savePendingKill,
  type ControlHttpServer,
  type ControlLogger,
  type ControlTelemetry,
  type HttpFetchLike,
} from "../../../src/control/index.js";
import { createGoalService } from "../../../src/orchestration/index.js";
import { createInMemoryTestHostPorts, type InMemoryTestHostPorts } from "./inmemory-host-harness.js";
import { createInjectFetch } from "./loopback-http-helper.js";

const REPO_ROOT = resolve(process.cwd());
const OPENAPI_YAML = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const SHOP_OFF_BY_ONE_COMMIT = "d4ebec1ec6f7ea39eb68f8075baf2d6af1890667";

const VIEWER_TOK = "viewer_r13_01_token_0123456789abcdef012345";
const OPERATOR_TOK = "operator_r13_01_token_0123456789abcdef0123";
const ADMIN_TOK = "admin_r13_01_token_0123456789abcdef0123456";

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

function createServerOverPorts(ports: InMemoryTestHostPorts, tenantId?: string): ControlHttpServer {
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
  return createHttpServer({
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
    storeIdentity: ports.storeIdentity,
    ...(tenantId !== undefined ? { tenantId } : {}),
  } as Parameters<typeof createHttpServer>[0] & { storeIdentity?: string; tenantId?: string });
}

function writeSubmitRequest(path: string, idemKey: string, objective: string): void {
  writeFileSync(
    path,
    JSON.stringify({
      idempotency_key: idemKey,
      body: {
        trigger: "manual",
        objective,
        target: {
          kind: "local-fixture",
          fixture: "shop",
          scenario: "off-by-one",
          base_commit: SHOP_OFF_BY_ONE_COMMIT,
          allowed_scope: ["src/**"],
        },
        acceptance: { command_id: "test" },
        evidence_inline: [{ kind: "ci_log", content: `FAIL ${objective}` }],
      },
    }),
  );
}

describe("R13-01 restart-stable store identity, pre-POST fail-closed binding, and confirmation read identity verification", () => {
  it("A1 #1 / A2 #2: HTTP server restart over the SAME store preserves x-cimedic-instance-id so kill --resume succeeds, while different store or tenant changes it", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r13-01-restart-stable-"));
    const sharedOrigin = "http://127.0.0.1:18910";
    const cliDataDir = join(tmp, "cli-data");
    mkdirSync(cliDataDir, { recursive: true, mode: 0o700 });

    const portsA = createInMemoryTestHostPorts({
      repoRoot: REPO_ROOT,
      dataDir: join(tmp, "store-a"),
      fixturesRoot: "./fixtures",
      storeIdentity: "postgres://127.0.0.1:5432/cimedic_store_alpha",
    });
    const portsB = createInMemoryTestHostPorts({
      repoRoot: REPO_ROOT,
      dataDir: join(tmp, "store-b"),
      fixturesRoot: "./fixtures",
      storeIdentity: "postgres://127.0.0.1:5432/cimedic_store_beta",
    });

    const serverA1 = createServerOverPorts(portsA, "tenant-prod");
    let serverA2: ControlHttpServer | null = null;
    const serverATenant2 = createServerOverPorts(portsA, "tenant-staging");
    const serverB = createServerOverPorts(portsB, "tenant-prod");

    try {
      // 1. Server A1 emits deterministic store-bound x-cimedic-instance-id; different store or tenant MUST differ.
      const hA1 = await serverA1.inject({ method: "GET", url: "/healthz" });
      const instA1 = hA1.headers["x-cimedic-instance-id"];
      expect(typeof instA1).toBe("string");

      const hB = await serverB.inject({ method: "GET", url: "/healthz" });
      const instB = hB.headers["x-cimedic-instance-id"];
      expect(typeof instB).toBe("string");
      expect(instB).not.toBe(instA1);

      const hTenant2 = await serverATenant2.inject({ method: "GET", url: "/healthz" });
      expect(hTenant2.headers["x-cimedic-instance-id"]).not.toBe(instA1);

      // 2. Seed Goal A on Server A1, initiate `kill --all`, drop connection BEFORE 202 receipt arrives.
      let activeBackend: ControlHttpServer = serverA1;
      let dropNextKillPost = false;
      const routedFetch: HttpFetchLike = async (url, init) => {
        const u = new URL(url);
        const method = (init?.method ?? "GET").toUpperCase();
        if (dropNextKillPost && method === "POST" && u.pathname === "/v1/kill") {
          dropNextKillPost = false;
          throw new TypeError("simulated crash during HTTP server restart");
        }
        return createInjectFetch(new Map([[sharedOrigin, activeBackend]]))(url, init);
      };

      const apiClient = ApiClientFactory.create("http", {
        baseUrl: sharedOrigin,
        fetchImpl: routedFetch,
        retryDelaysMs: [],
      }).port;

      const reqA = join(tmp, "req-a.json");
      writeSubmitRequest(reqA, "r13-01-goal-a-0001", "Active Goal on Store A");
      const subA = makeIo();
      expect(
        await runCli(["goal", "submit", "--request-file", reqA], {
          env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
          cwd: tmp,
          io: subA.io,
          apiClient,
        }),
      ).toBe(EXIT_CODES.SUCCESS);
      const goalA = /g_[0-9A-HJKMNP-TV-Z]{26}/.exec(subA.stdout)![0];
      expect(portsA.getGoalRecord(goalA)?.goal["state"]).toBe("classify");

      dropNextKillPost = true;
      const ioInit = makeIo();
      const initCode = await runCli(["kill", "--all"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioInit.io,
        apiClient,
      });
      expect(initCode).not.toBe(EXIT_CODES.SUCCESS);
      const pending = listPendingKills(cliDataDir);
      expect(pending).toHaveLength(1);
      expect(pending[0]!.instance_id).toBe(instA1);

      // 3. Restart HTTP server process over the EXACT SAME store (`portsA`, `tenant-prod`)!
      await serverA1.close();
      serverA2 = createServerOverPorts(portsA, "tenant-prod");
      const hA2 = await serverA2.inject({ method: "GET", url: "/healthz" });
      expect(
        hA2.headers["x-cimedic-instance-id"],
        "restarting HTTP over the SAME store & tenant MUST preserve x-cimedic-instance-id",
      ).toBe(instA1);

      activeBackend = serverA2;
      const ioResume = makeIo();
      const resumeCode = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: cliDataDir, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioResume.io,
        apiClient,
        pollIntervalMs: 20,
        killConfirmTimeoutMs: 4_000,
      });
      expect(resumeCode, `stdout=${ioResume.stdout} stderr=${ioResume.stderr}`).toBe(EXIT_CODES.SUCCESS);
      expect(portsA.getGoalRecord(goalA)?.goal["state"]).toBe("stopped");
      expect(listPendingKills(cliDataDir)).toHaveLength(0);

      // 4. Verify src/main.ts wires deterministic `storeIdentity` into `createHttpServer` (no random default).
      const mainSrc = readFileSync(join(REPO_ROOT, "src/main.ts"), "utf8");
      expect(mainSrc).toMatch(/storeIdentity\s*:/);
    } finally {
      await serverA1.close().catch(() => undefined);
      await serverA2?.close().catch(() => undefined);
      await serverATenant2.close().catch(() => undefined);
      await serverB.close().catch(() => undefined);
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 #1 / A2 #2: missing x-cimedic-instance-id on /healthz or unbound pending record sends ZERO mutating POSTs on kill and kill --resume", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r13-01-prepost-unbound-"));
    const sharedOrigin = "http://127.0.0.1:18911";
    const portsB = createInMemoryTestHostPorts({
      repoRoot: REPO_ROOT,
      dataDir: join(tmp, "store-b"),
      fixturesRoot: "./fixtures",
      storeIdentity: "postgres://127.0.0.1:5432/cimedic_store_replaced",
    });
    const serverB = createServerOverPorts(portsB, "tenant-prod");

    try {
      // Seed an active Goal B on Backend B
      const apiB = ApiClientFactory.create("http", {
        baseUrl: sharedOrigin,
        fetchImpl: createInjectFetch(new Map([[sharedOrigin, serverB]])),
        retryDelaysMs: [],
      }).port;
      const seedDir = join(tmp, "seed-cli");
      mkdirSync(seedDir, { recursive: true, mode: 0o700 });
      const reqB = join(tmp, "req-b.json");
      writeSubmitRequest(reqB, "r13-01-goal-b-0001", "Active Goal on Replaced Backend B");
      const subB = makeIo();
      expect(
        await runCli(["goal", "submit", "--request-file", reqB], {
          env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: seedDir, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
          cwd: tmp,
          io: subB.io,
          apiClient: apiB,
        }),
      ).toBe(EXIT_CODES.SUCCESS);
      const goalB = /g_[0-9A-HJKMNP-TV-Z]{26}/.exec(subB.stdout)![0];
      expect(portsB.getGoalRecord(goalB)?.goal["state"]).toBe("classify");

      // Case 1: /healthz returns 200 WITHOUT x-cimedic-instance-id -> initial `kill --all` and `kill <goal>` send 0 POSTs!
      const noHeaderPosts: string[] = [];
      const apiNoHeader = ApiClientFactory.create("http", {
        baseUrl: sharedOrigin,
        retryDelaysMs: [],
        fetchImpl: async (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "POST") noHeaderPosts.push(`${method} ${url}`);
          if (url.endsWith("/healthz")) {
            return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{"status":"ok"}' };
          }
          return {
            ok: true,
            status: 202,
            headers: { get: () => null },
            text: async () =>
              JSON.stringify({
                accepted: true,
                request_id: "r_should_not_run",
                kill_id: "kill-11111111111111111111111111111111",
                goal_ids: [goalB],
              }),
          };
        },
      }).port;

      const dataNoHdrAll = join(tmp, "nohdr-all");
      mkdirSync(dataNoHdrAll, { recursive: true, mode: 0o700 });
      const ioNoHdrAll = makeIo();
      const codeNoHdrAll = await runCli(["kill", "--all"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: dataNoHdrAll, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioNoHdrAll.io,
        apiClient: apiNoHeader,
      });
      expect(codeNoHdrAll, `stderr=${ioNoHdrAll.stderr}`).toBe(EXIT_CODES.UNEXPECTED);
      expect(noHeaderPosts, "initial kill --all MUST send 0 POSTs when /healthz lacks x-cimedic-instance-id").toEqual(
        [],
      );
      expect(
        listPendingKills(dataNoHdrAll),
        "failed pre-POST /healthz probe MUST NOT strand an unsubmitted pending record",
      ).toHaveLength(0);

      const dataNoHdrGoal = join(tmp, "nohdr-goal");
      mkdirSync(dataNoHdrGoal, { recursive: true, mode: 0o700 });
      const ioNoHdrGoal = makeIo();
      const codeNoHdrGoal = await runCli(["kill", goalB], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: dataNoHdrGoal, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
        cwd: tmp,
        io: ioNoHdrGoal.io,
        apiClient: apiNoHeader,
      });
      expect(codeNoHdrGoal, `stderr=${ioNoHdrGoal.stderr}`).toBe(EXIT_CODES.UNEXPECTED);
      expect(noHeaderPosts, "initial kill <goal> MUST send 0 POSTs when /healthz lacks x-cimedic-instance-id").toEqual(
        [],
      );
      expect(listPendingKills(dataNoHdrGoal)).toHaveLength(0);

      // Case 2: CLI was interrupted BEFORE binding `instance_id` (pending record has api_url, no instance_id)
      // -> `kill --resume` against replaced Backend B at the exact same address MUST send 0 mutating POSTs!
      const replacedPosts: string[] = [];
      const spyFetchB: HttpFetchLike = async (url, init) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "POST") replacedPosts.push(`${method} ${new URL(url).pathname}`);
        return createInjectFetch(new Map([[sharedOrigin, serverB]]))(url, init);
      };
      const spyApiB = ApiClientFactory.create("http", {
        baseUrl: sharedOrigin,
        fetchImpl: spyFetchB,
        retryDelaysMs: [],
      }).port;

      // 2a: Pre-existing legacy `unsubmitted: true` record on disk -> 0 POSTs, Goal B stays ACTIVE, cleaned cleanly!
      savePendingKill(dataNoHdrAll, {
        idempotency_key: "cli-kill-all-legacy-unsubmitted-r13",
        scope: "global",
        actor_role: "admin",
        api_url: sharedOrigin,
        unsubmitted: true,
      });
      const ioResumeUnsub = makeIo();
      const codeResumeUnsub = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: dataNoHdrAll, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioResumeUnsub.io,
        apiClient: spyApiB,
      });
      expect(codeResumeUnsub).toBe(EXIT_CODES.SUCCESS);
      expect(replacedPosts, "kill --resume on legacy unsubmitted record MUST send 0 POSTs").toEqual([]);
      expect(portsB.getGoalRecord(goalB)?.goal["state"], "Goal B MUST remain active").toBe("classify");
      expect(listPendingKills(dataNoHdrAll), "provably unsubmitted record MUST be cleaned instead of wedging").toHaveLength(
        0,
      );

      // 2b: Pre-bind interrupted record without `unsubmitted` flag and without `instance_id` -> STILL 0 POSTs!
      const dataPreBind = join(tmp, "prebind-interrupted");
      mkdirSync(dataPreBind, { recursive: true, mode: 0o700 });
      savePendingKill(dataPreBind, {
        idempotency_key: "cli-kill-all-interrupted-prebind",
        scope: "global",
        actor_role: "admin",
        api_url: sharedOrigin,
      });
      const ioPreBind = makeIo();
      const codePreBind = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: dataPreBind, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioPreBind.io,
        apiClient: spyApiB,
      });
      expect(codePreBind).not.toBe(EXIT_CODES.SUCCESS);
      expect(replacedPosts, "kill --resume on record missing instance_id MUST send 0 POSTs").toEqual([]);
      expect(portsB.getGoalRecord(goalB)?.goal["state"]).toBe("classify");
      expect(listPendingKills(dataPreBind)).toHaveLength(1);

      // 2c: Record missing `instance_id` WITH `kill_id` + `goal_ids` that do NOT exist on Backend B -> 0 POSTs!
      const dataUnprovenKillId = join(tmp, "unproven-killid");
      mkdirSync(dataUnprovenKillId, { recursive: true, mode: 0o700 });
      savePendingKill(dataUnprovenKillId, {
        idempotency_key: "cli-kill-all-unproven-killid",
        scope: "global",
        actor_role: "admin",
        api_url: sharedOrigin,
        kill_id: "kill-99999999999999999999999999999999",
        goal_ids: [goalB],
      });
      const ioUnproven = makeIo();
      const codeUnproven = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: dataUnprovenKillId, CIMEDIC_TOKEN_ADMIN: ADMIN_TOK },
        cwd: tmp,
        io: ioUnproven.io,
        apiClient: spyApiB,
      });
      expect(codeUnproven).not.toBe(EXIT_CODES.SUCCESS);
      expect(replacedPosts, "kill --resume with unproven kill_id MUST send 0 mutating POSTs").toEqual([]);
      expect(portsB.getGoalRecord(goalB)?.goal["state"]).toBe("classify");
      expect(listPendingKills(dataUnprovenKillId)).toHaveLength(1);

      // 2d: Legacy record missing `instance_id` WITH `kill_id` + `goal_ids` that ARE proven via non-mutating
      //     `getGoal`/`getGoalEvents` on Backend B -> confirms cleanly with 0 blind mutating POSTs and deletes record!
      const realKill = await portsB.store.requestKill(goalB, "operator:operator", "kill-77777777777777777777777777777777", {
        request_id: "r_01JD0000000000000000R1301A",
      });
      expect(realKill.goal_ids).toEqual([goalB]);
      const dataProven = join(tmp, "proven-killid");
      mkdirSync(dataProven, { recursive: true, mode: 0o700 });
      savePendingKill(dataProven, {
        idempotency_key: "cli-kill-goal-proven-legacy",
        scope: "goal",
        actor_role: "operator",
        goal_id: goalB,
        api_url: sharedOrigin,
        kill_id: "kill-77777777777777777777777777777777",
      });
      const ioProven = makeIo();
      const codeProven = await runCli(["kill", "--resume"], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: dataProven, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
        cwd: tmp,
        io: ioProven.io,
        apiClient: spyApiB,
        pollIntervalMs: 10,
        killConfirmTimeoutMs: 1_000,
      });
      expect(codeProven, `stdout=${ioProven.stdout} stderr=${ioProven.stderr}`).toBe(EXIT_CODES.SUCCESS);
      expect(replacedPosts, "proven legacy kill_id confirmation MUST send 0 mutating POSTs").toEqual([]);
      expect(listPendingKills(dataProven)).toHaveLength(0);
    } finally {
      await serverB.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A2 #2: backend swapped mid-confirmation (different or missing x-cimedic-instance-id on GET events/goal) retains pending record and exits NOT_CONFIRMED_IN_TIME", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r13-01-confirm-swap-"));
    const sharedOrigin = "http://127.0.0.1:18912";
    const G1 = "g_01JD0000000000000000R1301A";
    const KILL_A = "kill-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    try {
      // Case 1: GET /events returns terminal goal.stopped from a DIFFERENT instance_id ("inst-backend-B")!
      const dataSwap = join(tmp, "swap-diff-inst");
      mkdirSync(dataSwap, { recursive: true, mode: 0o700 });
      const hdrA = { get: (n: string) => (n.toLowerCase() === "x-cimedic-instance-id" ? "inst-backend-A" : null) };
      const hdrB = { get: (n: string) => (n.toLowerCase() === "x-cimedic-instance-id" ? "inst-backend-B" : null) };

      const apiSwappedMidConfirm = ApiClientFactory.create("http", {
        baseUrl: sharedOrigin,
        retryDelaysMs: [],
        fetchImpl: async (url) => {
          if (url.endsWith("/healthz")) {
            return { ok: true, status: 200, headers: hdrA, text: async () => '{"status":"ok"}' };
          }
          if (url.endsWith(`/v1/goals/${G1}/kill`)) {
            return {
              ok: true,
              status: 202,
              headers: hdrA,
              text: async () => JSON.stringify({ accepted: true, request_id: "r_swap", kill_id: KILL_A }),
            };
          }
          // Swapped backend B serves a forged terminal event during confirmation!
          return {
            ok: true,
            status: 200,
            headers: hdrB,
            text: async () =>
              JSON.stringify({
                events: [{ goal_seq: 1, type: "goal.stopped", ts: "2026-11-28T17:00:00Z", payload: { reason: "kill_switch", summary: "killed", side_effects: [] } }],
                next_after: null,
              }),
          };
        },
      }).port;

      const ioSwap = makeIo();
      const codeSwap = await runCli(["kill", G1], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: dataSwap, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
        cwd: tmp,
        io: ioSwap.io,
        apiClient: apiSwappedMidConfirm,
        pollIntervalMs: 10,
        killConfirmTimeoutMs: 250,
      });
      expect(codeSwap, `stdout=${ioSwap.stdout} stderr=${ioSwap.stderr}`).toBe(EXIT_CODES.NOT_CONFIRMED_IN_TIME);
      expect(listPendingKills(dataSwap), "pending record MUST be retained when confirmation GET instance_id mismatches").toHaveLength(1);
      expect(listPendingKills(dataSwap)[0]!.instance_id).toBe("inst-backend-A");

      // Case 2: GET /events returns terminal goal.stopped with NO x-cimedic-instance-id header!
      const dataMissing = join(tmp, "swap-missing-inst");
      mkdirSync(dataMissing, { recursive: true, mode: 0o700 });
      const apiMissingOnConfirm = ApiClientFactory.create("http", {
        baseUrl: sharedOrigin,
        retryDelaysMs: [],
        fetchImpl: async (url) => {
          if (url.endsWith("/healthz")) {
            return { ok: true, status: 200, headers: hdrA, text: async () => '{"status":"ok"}' };
          }
          if (url.endsWith(`/v1/goals/${G1}/kill`)) {
            return {
              ok: true,
              status: 202,
              headers: hdrA,
              text: async () => JSON.stringify({ accepted: true, request_id: "r_miss", kill_id: KILL_A }),
            };
          }
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            text: async () =>
              JSON.stringify({
                events: [{ goal_seq: 1, type: "goal.stopped", ts: "2026-11-28T17:00:00Z", payload: { reason: "kill_switch", summary: "killed", side_effects: [] } }],
                next_after: null,
              }),
          };
        },
      }).port;

      const ioMissing = makeIo();
      const codeMissing = await runCli(["kill", G1], {
        env: { CIMEDIC_API_URL: sharedOrigin, CIMEDIC_DATA_DIR: dataMissing, CIMEDIC_TOKEN_OPERATOR: OPERATOR_TOK },
        cwd: tmp,
        io: ioMissing.io,
        apiClient: apiMissingOnConfirm,
        pollIntervalMs: 10,
        killConfirmTimeoutMs: 250,
      });
      expect(codeMissing, `stdout=${ioMissing.stdout} stderr=${ioMissing.stderr}`).toBe(EXIT_CODES.NOT_CONFIRMED_IN_TIME);
      expect(listPendingKills(dataMissing), "pending record MUST be retained when confirmation GET lacks x-cimedic-instance-id").toHaveLength(1);

      // Case 3: Direct `getGoal` with `expectInstanceId` rejects mismatched or missing x-cimedic-instance-id!
      const getGoalTyped = apiSwappedMidConfirm.getGoal as unknown as (
        goalId: string,
        token: string,
        signal?: AbortSignal,
        opts?: { readonly expectInstanceId?: string },
      ) => Promise<Record<string, unknown>>;
      await expect(
        getGoalTyped(G1, VIEWER_TOK, undefined, { expectInstanceId: "inst-backend-A" }),
      ).rejects.toThrow(/instance_id/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
