// R1-Important Canon TDD reproduction tests (Auditor 1 & Auditor 2 Important items):
// 1. scenario-coverage: reject 0 declared scenarios, reject titles outside tests/scenario/c8/, verify per-status counts.
// 2. assertCommon: require traceVerifyOutput, existing probeDir, lifecycle coverage, and <=3000ms post-terminal exit.
// 3. docs-check & docs: never echo raw .env.example value, verify live C1 FLAG_NAMES binding, accurate SAFETY.md & README.md.
// 4. release-check M3: require rerun.chain_head matching verified trace chain head.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runDocsCheck, checkEnvExample } from "../../../src/control/adapters/cli/docs-check.js";
import { runReleaseCheck } from "../../../src/control/adapters/cli/release-check.js";
import { checkScenarioCoverage } from "../../../src/control/adapters/cli/scenario-coverage.js";
import { buildLifecycleRecords, buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { assertCommon } from "../../helpers/c8/assert-common.js";

const REPO_ROOT = resolve(".");

describe("R1-Important: scenario-coverage, assertCommon, docs-check, and M3 rerun binding", () => {
  it("scenario-coverage rejects empty specsDir, titles outside tests/scenario/c8/, and lied status counts", () => {
    const dir = mkdtempSync(join(tmpdir(), "c8-r1-cov-"));
    try {
      // A: empty/missing specsDir -> 0 det scenarios MUST fail closed
      const emptySpecs = join(dir, "empty-specs");
      mkdirSync(emptySpecs, { recursive: true });
      const emptyReport = join(dir, "empty-report.json");
      writeFileSync(
        emptyReport,
        JSON.stringify({
          numTotalTests: 0,
          numPassedTests: 0,
          numFailedTests: 0,
          numPendingTests: 0,
          numTodoTests: 0,
          testResults: [],
        }),
        "utf8",
      );
      const resEmpty = checkScenarioCoverage({ specsDir: emptySpecs, reportPath: emptyReport });
      expect(resEmpty.ok).toBe(false);
      expect(resEmpty.errors.join("\n")).toMatch(/no declared|0 det/i);

      // B: det title placed in tests/unit/ instead of tests/scenario/c8/ MUST fail
      const oneSpec = join(dir, "one-spec");
      mkdirSync(oneSpec, { recursive: true });
      writeFileSync(join(oneSpec, "s.md"), "#### Scenario: Demo Check\n- MODE: det\n", "utf8");
      const wrongDirReport = join(dir, "wrong-dir.json");
      writeFileSync(
        wrongDirReport,
        JSON.stringify({
          numTotalTests: 1,
          numPassedTests: 1,
          numFailedTests: 0,
          numPendingTests: 0,
          numTodoTests: 0,
          testResults: [
            {
              name: "/repo/tests/unit/fake.test.ts",
              assertionResults: [
                { title: "Scenario: Demo Check", fullName: "Scenario: Demo Check", status: "passed" },
              ],
            },
          ],
        }),
        "utf8",
      );
      const resWrongDir = checkScenarioCoverage({ specsDir: oneSpec, reportPath: wrongDirReport });
      expect(resWrongDir.ok).toBe(false);
      expect(resWrongDir.errors.join("\n")).toMatch(/missing: Demo Check|outside tests\/scenario\/c8/i);

      // C: summary counters lie (numPassedTests=2, numFailedTests=0, but actual has 1 failed) MUST fail
      const liedCountReport = join(dir, "lied-counts.json");
      writeFileSync(
        liedCountReport,
        JSON.stringify({
          numTotalTests: 2,
          numPassedTests: 2,
          numFailedTests: 0,
          numPendingTests: 0,
          numTodoTests: 0,
          testResults: [
            {
              name: "/repo/tests/scenario/c8/demo.test.ts",
              assertionResults: [
                { title: "Scenario: Demo Check", fullName: "Scenario: Demo Check", status: "passed" },
              ],
            },
            {
              name: "/repo/tests/unit/other.test.ts",
              assertionResults: [
                { title: "other", fullName: "other", status: "failed" },
              ],
            },
          ],
        }),
        "utf8",
      );
      const resLied = checkScenarioCoverage({ specsDir: oneSpec, reportPath: liedCountReport });
      expect(resLied.ok).toBe(false);
      expect(resLied.errors.join("\n")).toMatch(/count mismatch/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("assertCommon requires traceVerifyOutput, existing probeDir, lifecycle coverage, and <=3000ms post-terminal exit", () => {
    const argvSha = "b".repeat(64);
    const events = buildSmallFixedEventStream({ argvSha256: argvSha });
    const goalId = String(events[0]?.["goal_id"]);
    const taskEvent = events.find((e) => e["type"] === "task.created");
    const taskId = String((taskEvent?.["payload"] as Record<string, unknown>)["task_id"]);
    const probeDir = mkdtempSync(join(tmpdir(), "c8-r1-assert-"));
    try {
      const validLifecycle = buildLifecycleRecords(goalId, taskId, { exited: true });

      // A: missing traceVerifyOutput must fail
      expect(() =>
        assertCommon({
          events,
          expectedArgvSha256: argvSha,
          expectedTerminal: { state: "finished", outcome: "fixed", stop_reason: null },
          lifecycleRecords: validLifecycle,
          probeDir,
        }),
      ).toThrow(/trace --verify|chain ok/i);

      // B: nonexistent probeDir must fail
      expect(() =>
        assertCommon({
          events,
          expectedArgvSha256: argvSha,
          expectedTerminal: { state: "finished", outcome: "fixed", stop_reason: null },
          lifecycleRecords: validLifecycle,
          probeDir: join(probeDir, "does-not-exist"),
          traceVerifyOutput: "chain ok",
        }),
      ).toThrow(/probe/i);

      // C: empty lifecycleRecords when worker/review ran must fail
      expect(() =>
        assertCommon({
          events,
          expectedArgvSha256: argvSha,
          expectedTerminal: { state: "finished", outcome: "fixed", stop_reason: null },
          lifecycleRecords: [],
          probeDir,
          traceVerifyOutput: "chain ok",
        }),
      ).toThrow(/lifecycle/i);

      // D: process exiting > 3000ms after terminal timestamp must fail
      const terminal = events.find((e) => e["type"] === "goal.finished")!;
      const terminalMs = Date.parse(String(terminal["ts"]));
      const lateExitTs = new Date(terminalMs + 4500).toISOString();
      const slowLifecycle = validLifecycle.map((rec) =>
        rec.kind === "exit" ? { ...rec, wall_ts: lateExitTs } : rec,
      );
      expect(() =>
        assertCommon({
          events,
          expectedArgvSha256: argvSha,
          expectedTerminal: { state: "finished", outcome: "fixed", stop_reason: null },
          lifecycleRecords: slowLifecycle,
          probeDir,
          traceVerifyOutput: "chain ok",
        }),
      ).toThrow(/3000|3s|after terminal/i);
    } finally {
      rmSync(probeDir, { recursive: true, force: true });
    }
  });

  it("docs-check avoids echoing raw .env.example values, enforces C1 FLAG_NAMES, and verifies SAFETY/README accuracy", () => {
    const dir = mkdtempSync(join(tmpdir(), "c8-r1-docs-"));
    try {
      const sentinelSecretLike = "SENSITIVE_RAW_MODEL_VAL_999";
      writeFileSync(join(dir, "README.md"), "# CI Medic\nDefault model: claude-sonnet-4-6\n", "utf8");
      writeFileSync(
        join(dir, ".env.example"),
        `CIMEDIC_LLM_PROVIDER=anthropic\nCIMEDIC_LLM_MODEL=${sentinelSecretLike}\n`,
        "utf8",
      );
      const envErrors = checkEnvExample(dir);
      expect(envErrors.some((e) => e.includes("CIMEDIC_LLM_MODEL"))).toBe(true);
      expect(envErrors.join("\n")).not.toContain(sentinelSecretLike);

      // runDocsCheck with mismatched expectedFlagNames (simulating C1 adding a new flag) MUST fail
      const flagMismatch = runDocsCheck({
        repoDir: REPO_ROOT,
        expectedFlagNames: ["worker.real", "sandbox.container", "new.untracked.flag"],
      });
      expect(flagMismatch.ok).toBe(false);
      expect(flagMismatch.errors.join("\n")).toMatch(/flag/i);

      // scripts/docs-check.mjs must import FLAG_NAMES from src/infra/config.ts
      const docsCheckScript = readFileSync(join(REPO_ROOT, "scripts/docs-check.mjs"), "utf8");
      expect(docsCheckScript).toContain("src/infra/config.ts");
      expect(docsCheckScript).toContain("FLAG_NAMES");

      // SAFETY.md must distinguish single-goal kill (operator/admin) vs global kill (admin only)
      const safetyText = readFileSync(join(REPO_ROOT, "SAFETY.md"), "utf8");
      expect(safetyText).toMatch(/global kill.*admin only|admin.*only.*global kill/i);

      // README.md Scenarios section must clarify tests/scenario/c8/ awaits upstream C2-C7
      const readmeText = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
      expect(readmeText).toMatch(/upstream C2.{1,3}C7|awaits upstream/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("release-check M3 requires rerun.chain_head matching the verified trace chain head", () => {
    const dir = mkdtempSync(join(tmpdir(), "c8-r1-m3-"));
    try {
      for (const scenario of ["PRD-S1", "PRD-S3"]) {
        const sDir = join(dir, "examples/traces", scenario);
        mkdirSync(sDir, { recursive: true });
        const events = buildSmallFixedEventStream();
        writeFileSync(join(sDir, "run.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
        // Omit chain_head -> MUST be rejected!
        writeFileSync(join(sDir, "run.rerun.json"), `${JSON.stringify({ verdict: "pass" })}\n`, "utf8");
      }
      const res = runReleaseCheck({
        repoDir: dir,
        codeSha: "a".repeat(40),
        c6bMerged: true,
        nowMs: () => Date.parse("2026-11-29T12:00:00Z"),
        runner: () => ({ status: 0, stdout: "", stderr: "" }),
      });
      expect(res.errors).toContain("no M3 trace for PRD-S1");
      expect(res.errors).toContain("no M3 trace for PRD-S3");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
