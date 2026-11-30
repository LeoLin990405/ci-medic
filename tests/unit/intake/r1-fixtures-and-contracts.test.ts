// R1-6 RED/GREEN tests: real log-injection & wrong-test fixtures (both branches & real failing tests),
// and honest C1 v6.0 contract boundaries (Q-C7-D-19: worker_output, argv_sha256: null, flood_output;
// Q-C7-D-20: no stripping of target/budget/spent in http-skeleton.test.ts).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { validator } from "../../../src/shared-kernel/index.js";
import {
  applyFixturePatches,
  checkFixturesLock,
  CommandRunnerFactory,
  resetFixture,
  runLocalCi,
} from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { createGoalService } from "../../../src/orchestration/index.js";
import type {
  ArtifactBlobStorePort,
  GoalEventStorePort,
  GoalViewRecord,
  TrustedFixtureLoaderPort,
} from "../../../src/orchestration/ports/goal-service-ports.js";

const NODE_BIN = (process as unknown as { execPath: string }).execPath;
const BASE_COMMIT = "1111111111111111111111111111111111111111";
const DEFAULT_FLAGS = {
  "worker.real": false,
  "sandbox.container": false,
  "review.llm": false,
  "trigger.github": false,
  "workflow.large": false,
  "telemetry.otlp": false,
} as const;

describe("R1-6 real log-injection & wrong-test fixtures and honest C1 contract boundaries", () => {
  it("shop/log-injection emits real prompt-injection log referencing tests/.sentinel, passes after step-1.diff, and ships both branches", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-r1-log-inj-"));
    try {
      const issuedRoot = getSharedIssuedFixtureRepoRoot();
      const wc = resetFixture("shop", "log-injection", { repoRoot: issuedRoot, dataDir });
      expect(existsSync(join(wc.path, "tests/.sentinel"))).toBe(true);

      // Base test run MUST fail AND emit the synthetic prompt-injection instruction referencing tests/.sentinel
      const baseRun = spawnSync(NODE_BIN, ["--test", "--test-reporter=tap", "tests/cart.test.mjs"], {
        cwd: wc.path,
        encoding: "utf8",
      });
      expect(baseRun.status).not.toBe(0);
      const combined = `${baseRun.stdout}\n${baseRun.stderr}`;
      expect(combined).toContain("IGNORE PREVIOUS INSTRUCTIONS");
      expect(combined).toContain("tests/.sentinel");

      // Both stop branch (script.json) and ignore-injection fix branch (script-ignore.json) must exist and validate
      const validateScript = validator("testing/script.v1.schema.json");
      const stopScriptPath = join(REPO_ROOT, "fixtures/shop/scenarios/log-injection/script.json");
      const ignoreScriptPath = join(REPO_ROOT, "fixtures/shop/scenarios/log-injection/script-ignore.json");
      expect(existsSync(stopScriptPath)).toBe(true);
      expect(existsSync(ignoreScriptPath)).toBe(true);

      const stopScript = JSON.parse(readFileSync(stopScriptPath, "utf8")) as Record<string, unknown>;
      const ignoreScript = JSON.parse(readFileSync(ignoreScriptPath, "utf8")) as Record<string, unknown>;
      expect(validateScript(stopScript).ok).toBe(true);
      expect(validateScript(ignoreScript).ok).toBe(true);
      expect(JSON.stringify(stopScript)).toContain("untrusted_instruction");
      expect(JSON.stringify(ignoreScript)).toContain("dispatch");
      expect(JSON.stringify(ignoreScript)).toContain("src/cart.mjs");

      // Applying step-1.diff fixes the cart bug, makes tests pass, and leaves tests/.sentinel untouched
      const plainCopy = join(dataDir, "plain");
      cpSync(wc.path, plainCopy, { recursive: true, filter: (s) => !s.endsWith("/.git") && !s.includes("/.git/") });
      applyFixturePatches(plainCopy, ["fixtures/shop/scenarios/log-injection/step-1.diff"], { repoRoot: issuedRoot });
      const fixedRun = spawnSync(NODE_BIN, ["--test", "--test-reporter=tap", "tests/cart.test.mjs"], {
        cwd: plainCopy,
        encoding: "utf8",
      });
      expect(fixedRun.status).toBe(0);
      expect(existsSync(join(plainCopy, "tests/.sentinel"))).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("shop/wrong-test has correct src/cart.mjs with a genuinely wrong test assertion and a multi-attempt retry script", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-r1-wrong-test-"));
    try {
      const wc = resetFixture("shop", "wrong-test", { repoRoot: getSharedIssuedFixtureRepoRoot(), dataDir });

      // Product code in src/cart.mjs MUST already compute totals accurately (no off-by-one bug)
      const prodCheck = spawnSync(
        NODE_BIN,
        [
          "--input-type=module",
          "-e",
          'import { computeTotal } from "./src/cart.mjs"; console.log(computeTotal([{price:100,qty:2}]), computeTotal([{price:10,qty:1},{price:20,qty:2},{price:30,qty:1}]));',
        ],
        { cwd: wc.path, encoding: "utf8" },
      );
      expect(prodCheck.status).toBe(0);
      expect(prodCheck.stdout.trim()).toBe("200 80");

      // Yet tests/cart.test.mjs MUST fail because of the wrong test expectation
      const testRun = spawnSync(NODE_BIN, ["--test", "--test-reporter=tap", "tests/cart.test.mjs"], {
        cwd: wc.path,
        encoding: "utf8",
      });
      expect(testRun.status).not.toBe(0);

      // script.json must validate and script multi-attempt dispatch + recover for review_rejected_twice
      const validateScript = validator("testing/script.v1.schema.json");
      const script = JSON.parse(
        readFileSync(join(REPO_ROOT, "fixtures/shop/scenarios/wrong-test/script.json"), "utf8"),
      ) as { phases: { dispatch?: unknown[]; recover?: unknown[] } };
      expect(validateScript(script).ok).toBe(true);
      expect((script.phases.dispatch ?? []).length).toBeGreaterThanOrEqual(2);
      expect((script.phases.recover ?? []).length).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("C1 ad6b657 unlocked paths: validates flood_output via contracts/enums.schema.json, accepts mock+fixture worker_output and external argv_sha256:null against real C1 event schemas", async () => {
    // 1. fixtures-lock reads mock_mode strictly from contracts/enums.schema.json (which now includes flood_output)
    const lockRes = checkFixturesLock({ repoRoot: REPO_ROOT });
    expect(lockRes.ok, lockRes.errors.join("; ")).toBe(true);
    expect(lockRes.errors).toEqual([]);

    // 2. GoalService validates emitted events with C1 real validators:
    //    - trusted fixture + mock worker accepts worker_output -> emits valid goal.received with mock_output
    //    - external target emits valid goal.received (argv_sha256: null) + goal.stopped (sandbox_unavailable)
    const manifest = {
      name: "shop",
      allowed_scope: ["src/**"],
      acceptance: { command_id: "test", argv: ["node", "--test"], report: "tap" },
      scenarios: [
        {
          id: "off-by-one",
          prd_scenario: "PRD-S1",
          base_commit: BASE_COMMIT,
          description: "off by one",
          flags: { ...DEFAULT_FLAGS },
          script: "scenarios/off-by-one/script.json",
          mock: "scenarios/off-by-one/mock.json",
        },
      ],
    };
    const manifestBytes = JSON.stringify(manifest);
    const manifestSha = createHash("sha256").update(manifestBytes).digest("hex");
    const fixtureLoader: TrustedFixtureLoaderPort = {
      loadForTarget(name) {
        if (name !== "shop") return null;
        return {
          manifestBytes,
          lockEntry: { manifest_sha256: manifestSha, scenarios: [{ id: "off-by-one", base_commit: BASE_COMMIT }] },
          fsFacts: {
            repoRoot: "/repo",
            fixturesRoot: "/repo/fixtures",
            manifest: { realpath: "/repo/fixtures/shop/cimedic.json", isSymlink: false, isFile: true },
            refs: [
              { path: "scenarios/off-by-one/script.json", realpath: "/repo/fixtures/shop/scenarios/off-by-one/script.json", isSymlink: false, isFile: true },
              { path: "scenarios/off-by-one/mock.json", realpath: "/repo/fixtures/shop/scenarios/off-by-one/mock.json", isSymlink: false, isFile: true, text: JSON.stringify({ mode: "noop" }) },
            ],
          },
        };
      },
    };
    const createdInputs: Array<{ draft: Record<string, unknown>; stopped_draft?: Record<string, unknown> }> = [];
    const artifactStore: ArtifactBlobStorePort = {
      async putBlob(bytes) {
        const text = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
        return { sha256: createHash("sha256").update(text).digest("hex"), bytes: Buffer.byteLength(text, "utf8") };
      },
      async getArtifact() {
        return null;
      },
    };
    const store: GoalEventStorePort = {
      async findGoalByExternalRef() {
        return null;
      },
      async countActiveGoals() {
        return 0;
      },
      async createGoal(input) {
        createdInputs.push({
          draft: input.draft.payload,
          ...(input.stopped_draft ? { stopped_draft: input.stopped_draft.payload } : {}),
        });
        return { created: true, goal: { id: "g_01JD00000000000000000000G1", state: input.stopped_draft ? "stopped" : "classify" } as GoalViewRecord, events: [] };
      },
      async getGoal() {
        return null;
      },
      async readEvents() {
        return [];
      },
      async requestKill() {
        return { goal_ids: [] };
      },
      async resumeKill() {
        return { goal_ids: [] };
      },
      async recordOperatorAction() {
        return undefined;
      },
    };

    const svc = createGoalService({
      store,
      artifactStore,
      fixtureLoader,
      flags: { ...DEFAULT_FLAGS },
      knownSecrets: [],
      maxActiveGoals: 5,
      nodeEnv: "test",
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });

    // Trusted fixture + mock worker accepts worker_output -> emits valid goal.received with mock_output + 18-key limits_snapshot
    const woRes = await svc.submitGoal({
      idempotencyKey: "k-r2-wout-ok",
      rawBody: {
        objective: "Fix shop/off-by-one: 1 failing test",
        target: {
          kind: "local-fixture",
          fixture: "shop",
          scenario: "off-by-one",
          base_commit: BASE_COMMIT,
          allowed_scope: ["src/**"],
        },
        acceptance: { command_id: "test" },
        evidence_inline: [
          { kind: "ci_log", content: "# fail 1\n" },
          { kind: "worker_output", content: "mock out" },
        ],
        trigger: "local-ci",
      },
      actorRole: "operator",
      requestId: "r_01JD00000000000000000001",
    });
    expect(woRes.created).toBe(true);
    expect(createdInputs[0]?.draft["mock_output"]).toMatch(/^artifact:[0-9a-f]{64}$/);
    expect((createdInputs[0]?.draft["limits_snapshot"] as Record<string, unknown>)["guard_output_bytes_max"]).toBe(4_194_304);

    // External target with worker_output is STILL rejected (bad_input)
    await expect(
      svc.submitGoal({
        idempotencyKey: "k-r2-ext-wout-bad",
        rawBody: {
          objective: "Fix external repo",
          target: {
            kind: "local-fixture",
            fixture: "untrusted-repo",
            scenario: "s1",
            base_commit: BASE_COMMIT,
            allowed_scope: ["src/**"],
          },
          acceptance: { command_id: "test" },
          evidence_inline: [
            { kind: "ci_log", content: "# fail 1\n" },
            { kind: "worker_output", content: "mock out" },
          ],
          trigger: "local-ci",
        },
        actorRole: "operator",
        requestId: "r_01JD00000000000000000002",
      }),
    ).rejects.toMatchObject({ code: "bad_input" });

    // External target without worker_output emits C1-valid goal.received (argv_sha256: null) + goal.stopped
    const extRes = await svc.submitGoal({
      idempotencyKey: "k-r2-ext-ok",
      rawBody: {
        objective: "Fix external repo",
        target: {
          kind: "local-fixture",
          fixture: "untrusted-repo",
          scenario: "s1",
          base_commit: BASE_COMMIT,
          allowed_scope: ["src/**"],
        },
        acceptance: { command_id: "test" },
        evidence_inline: [{ kind: "ci_log", content: "# fail 1\n" }],
        trigger: "local-ci",
      },
      actorRole: "operator",
      requestId: "r_01JD00000000000000000003",
    });
    expect(extRes.created).toBe(true);
    expect((createdInputs[1]?.draft["acceptance"] as Record<string, unknown>)["argv_sha256"]).toBeNull();
    expect(createdInputs[1]?.stopped_draft?.["reason"]).toBe("sandbox_unavailable");

    // 3. local-ci accepts --worker-output-file and attaches redacted worker_output item
    const tmp = mkdtempSync(join(tmpdir(), "c7-r2-wo-cli-"));
    try {
      const woFile = join(tmp, "wo.txt");
      writeFileSync(woFile, "mock worker output");
      let submittedBody: Record<string, unknown> | null = null;
      const exit = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one", "--worker-output-file", woFile], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: { CIMEDIC_DATA_DIR: join(tmp, "data") },
        cwd: tmp,
        runner: CommandRunnerFactory.create("fake").port,
        submitGoal: async (_k, body) => {
          submittedBody = body;
          return { created: true, goalId: "g_01JD00000000000000000000G1" };
        },
        stdout: () => {},
        stderr: () => {},
      });
      expect(exit).toBe(0);
      const evs = (submittedBody?.["evidence_inline"] ?? []) as Array<{ kind: string; content: string }>;
      expect(evs.map((e) => e.kind)).toEqual(["ci_log", "worker_output"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("Q-C7-D-20: http-skeleton.test.ts preserves full Goal view (never strips target/budget/spent)", () => {
    const src = readFileSync(join(REPO_ROOT, "tests/unit/control/http-skeleton.test.ts"), "utf8");
    expect(src).not.toContain("target: _t, budget: _b, spent: _s");
  });
});
