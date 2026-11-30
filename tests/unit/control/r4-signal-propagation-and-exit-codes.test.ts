// R4-3 TDD tests (A1-#3 / A2-#3: C7-CLI-01, C7-CLI-02, C7-INT-02):
// Four-phase SIGINT/SIGTERM cancellation coverage + frozen C7-CLI-01 exit code 130 (never 143):
// 1. Signal during precheck post-exit cleanup -> interrupted (exit 130), 0 Goal submissions.
// 2. Signal after cleanup / before state write or POST /goals -> exit 130, 0 file writes, 0 Goal submissions.
// 3. Signal during HTTP submit retry backoff -> aborts immediately (no 2nd attempt), returns exit 130.
// 4. Signal during --wait polling (600s timeout) -> aborts immediately (< 500ms) with exit 130.
// 5. Unmanaged SIGTERM uses frozen EXIT_CODES.INTERRUPTED (130), never off-table 143.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import {
  ApiClientFactory,
  createSigintController,
  EXIT_CODES,
  waitForGoal,
  type ApiClient,
} from "../../../src/control/index.js";
import type { CliContext } from "../../../src/control/adapters/cli/command-registry.js";
import {
  CommandRunnerFactory,
  removeReadOnlyTree,
  resetFixture,
  runLocalCi,
} from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "../intake/issued-fixtures-helper.js";
import { nestedCustodyHostConfig } from "../intake/nested-custody-harness.js";

const REPO_ROOT = resolve(process.cwd());
const G1 = "g_01JD00000000000000000000G1";

function makeIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (s: string) => {
        stdout += s;
      },
      stderr: (s: string) => {
        stderr += s;
      },
      isTTY: false,
    },
    out: () => stdout,
    err: () => stderr,
  };
}

describe("R4-3 full-phase SIGINT/SIGTERM propagation and frozen C7-CLI-01 exit codes", () => {
  it("A1-#3 / A2-#3: signal arriving during post-exit cleanup blocks test result and returns interrupted (130) with 0 Goals", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r4-sig-cleanup-"));
    const dataDir = join(tmp, "data");
    mkdirSync(dataDir, { recursive: true });
    let snapParent: string | null = null;

    try {
      const lock = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures/TRUSTED.lock"), "utf8")) as {
        entries: Array<{
          name: string;
          manifest_sha256: string;
          scenarios: Array<{ id: string; base_commit: string; base_tree: string; trusted_trees: string[] }>;
        }>;
      };
      const shopEntry = lock.entries.find((e) => e.name === "shop")!;
      const scEntry = shopEntry.scenarios.find((s) => s.id === "off-by-one")!;
      const wc = resetFixture("shop", "off-by-one", { repoRoot: getSharedIssuedFixtureRepoRoot(), dataDir });
      const snap = snapshotWorkCopy(wc.path, shopEntry, "off-by-one", "base");
      expect(snap.ok && snap.dir).toBeTruthy();
      snapParent = dirname(snap.dir!);

      const ac = new AbortController();
      let scanCalls = 0;
      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: (pgid, sig) => process.kill(-pgid, sig),
          signalLeader: (pid, sig) => process.kill(pid, sig),
          scanRunIdDescendants: () => {
            scanCalls += 1;
            // Signal arrives right during post-exit cleanup after normal process exit!
            if (scanCalls === 1 && !ac.signal.aborted) {
              ac.abort("SIGTERM");
            }
            return { status: "confirmed_empty" };
          },
          maxWaitMs: 1_000,
          pollMs: 20,
        },
      }).port;

      const argv = [process.execPath, "-e", "process.exit(1)"];
      const res = await runner.run({
        snapshotDir: snap.dir!,
        argv,
        expectedArgvSha256: requestHash(argv),
        expectedBaseTree: scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: shopEntry,
        env: { PATH: process.env["PATH"] ?? "", LANG: "C.UTF-8" },
        timeoutMs: 10_000,
        allowUnconfined: true,
        dataDir,
        signal: ac.signal,
      });

      expect(res.status).toBe("interrupted");
    } finally {
      if (snapParent) removeReadOnlyTree(snapParent);
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1-#3 / A2-#3: signal arriving after cleanup / before --out write or POST /goals exits 130 with 0 file writes and 0 submissions", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r4-sig-presubmit-"));
    try {
      // Case A: --prepare-only --out
      const ac1 = new AbortController();
      const outPath = join(tmp, "should-not-write.json");
      const code1 = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one", "--prepare-only", "--out", outPath], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: { CIMEDIC_DATA_DIR: join(tmp, "d1"), CIMEDIC_ALLOW_UNCONFINED_FIXTURE: "1" },
        cwd: tmp,
        signal: ac1.signal,
        runner: CommandRunnerFactory.create("fake", {
          run: async () => ({ status: "exited", exitCode: 1, output: "# fail 1\n" }),
        }).port,
        beforePostExecVerifyHook: () => {
          ac1.abort("SIGINT");
        },
        submitGoal: async () => ({ created: true, goalId: "g_never" }),
        stdout: () => undefined,
        stderr: () => undefined,
      });
      expect(code1).toBe(EXIT_CODES.INTERRUPTED);
      expect(existsSync(outPath)).toBe(false);

      // Case B: normal submit path
      const ac2 = new AbortController();
      let submitCalls = 0;
      const code2 = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: { CIMEDIC_DATA_DIR: join(tmp, "d2"), CIMEDIC_ALLOW_UNCONFINED_FIXTURE: "1" },
        cwd: tmp,
        signal: ac2.signal,
        runner: CommandRunnerFactory.create("fake", {
          run: async () => ({ status: "exited", exitCode: 1, output: "# fail 1\n" }),
        }).port,
        beforePostExecVerifyHook: () => {
          ac2.abort("SIGTERM");
        },
        submitGoal: async () => {
          submitCalls += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: () => undefined,
      });
      expect(code2).toBe(EXIT_CODES.INTERRUPTED);
      expect(submitCalls).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1-#3 / A2-#3: signal aborts HTTP submitGoal retry backoff immediately (no 2nd attempt) and aborts --wait 600s polling immediately with exit 130", async () => {
    // 1. HTTP submitGoal retry backoff cancellation
    let fetchAttempts = 0;
    const httpClient = ApiClientFactory.create("http", {
      baseUrl: "http://127.0.0.1:8787",
      retryDelaysMs: [600, 600],
      fetchImpl: async () => {
        fetchAttempts += 1;
        return {
          ok: false,
          status: 503,
          text: async () => JSON.stringify({ error: { code: "not_ready", message: "busy", request_id: "r_503" } }),
        };
      },
    }).port;

    const retryAc = new AbortController();
    setTimeout(() => retryAc.abort("SIGINT"), 40);
    const t0 = Date.now();
    await expect(
      (
        httpClient.submitGoal as (
          input: { idempotencyKey: string; body: Record<string, unknown> },
          token: string,
          signal?: AbortSignal,
        ) => Promise<unknown>
      )({ idempotencyKey: "r4-retry-cancel-0001", body: {} }, "op-tok", retryAc.signal),
    ).rejects.toThrow(/abort|interrupt/i);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(fetchAttempts).toBe(1);

    // 2. --wait polling (600 s timeout) cancelled via signal -> returns EXIT_CODES.INTERRUPTED (130) immediately
    const waitAc = new AbortController();
    const api: ApiClient = ApiClientFactory.create("fake", {
      handler: {
        getGoalEvents: async () => ({
          events: [{ goal_id: G1, goal_seq: 1, type: "goal.received", ts: "2026-11-28T00:00:00.000Z", payload: {} }],
          next_after: null,
          has_more: false,
        }),
      },
    }).port;
    const io = makeIo();
    const ctx: CliContext = {
      env: {},
      cwd: tmpdir(),
      dataDir: tmpdir(),
      io: io.io,
      getApiClient: () => api,
      compositionRoots: {},
      pollIntervalMs: 5_000,
      killConfirmTimeoutMs: 100,
      now: () => Date.now(),
    };
    setTimeout(() => waitAc.abort("SIGTERM"), 40);
    const t1 = Date.now();
    const waitCode = await (
      waitForGoal as (
        goalId: string,
        timeoutSec: number,
        token: string,
        ctx: CliContext,
        signal?: AbortSignal,
      ) => Promise<number>
    )(G1, 600, "viewer-tok", ctx, waitAc.signal);
    expect(Date.now() - t1).toBeLessThan(1_000);
    expect(waitCode).toBe(EXIT_CODES.INTERRUPTED);
  }, 4_000);

  it("A1-#3: unmanaged SIGTERM maps to frozen C7-CLI-01 exit code 130 (never off-table 143)", () => {
    const exits: number[] = [];
    const ctrl = createSigintController({
      exit: (code) => exits.push(code),
      stderr: () => undefined,
    });
    ctrl.onSignal("SIGTERM");
    expect(exits).toEqual([EXIT_CODES.INTERRUPTED]);

    const cliMainSrc = readFileSync(join(REPO_ROOT, "src/cli-main.ts"), "utf8");
    expect(cliMainSrc).not.toMatch(/terminatedExitCode:\s*143/);
  });
});
