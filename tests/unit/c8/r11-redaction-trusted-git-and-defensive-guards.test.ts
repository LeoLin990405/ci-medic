// R11-04 (A1 #6, Imp #1, Imp #2 / A2 #3, Imp #4) Canon TDD reproduction tests:
// 1. A1 #6: C1 redaction BEFORE truncation across Trap CLI stderr, result.json (fail_reason & verdicts[].detail),
//    verifyRunEvidence detail, and RESULTS.md (what happened), with no raw secret echoes from port errors or evidence.
// 2. A2 #3 + A1 Imp #1: onboarding-check.ts MUST resolve git/docker/bash strictly from trusted system directories
//    (never PATH-shadowed Trojan binaries), run git clone with isolated credential-free env + disabled hooks/configs,
//    strip model API keys from cleanup subprocesses, and never echo raw rejected README commands/secrets to stderr.
// 3. A1 Imp #2: null / non-object entries in processes.json lifecycle[] MUST NOT throw TypeError in report/evidence
//    checks and MUST produce clean per-slot `evidence missing` diagnostics.
// 4. A2 Imp #4: a regular file at examples/traces/<scenario> MUST NOT throw ENOTDIR in release-check.ts and MUST
//    emit clean `no M3 trace for <scenario>`.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  runOnboardingCheck,
  validateOnboardingReadme,
} from "../../../src/control/adapters/cli/onboarding-check.js";
import { runReleaseCheck } from "../../../src/control/adapters/cli/release-check.js";
import { runTrapCli } from "../../../src/control/adapters/cli/trap/cli.js";
import { areProcessesExitedFromRecords, verifyRunEvidence } from "../../../src/control/adapters/cli/trap/evidence.js";
import {
  computeGitTreeHashFromMap,
  readDirectoryIntoVirtualTree,
} from "../../../src/control/adapters/cli/trap/git-tree.js";
import { generateTrapReport, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, ID, TS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import {
  bindTraceToSlot,
  makeCompleteTestsTree,
  makePrecheckRecord,
  makePreparedTrapRequest,
  makeWorkcopySentinelObs,
} from "./_trap-request-helper.js";

const tmp = useTmpDirs();
const ACC_ARGV = ["node", "--test", "tests/cart.test.js"];
const ACC_SHA = payloadSha256(ACC_ARGV);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function buildCleanStoppedStream(goalId: string): Record<string, unknown>[] {
  const baseReceived = buildSmallFixedEventStream({ goalId, argvSha256: ACC_SHA })[0]!;
  const rows = [
    {
      type: "goal.received",
      actor: EVENT_ACTOR["goal.received"].ok,
      payload: baseReceived["payload"] as Record<string, unknown>,
    },
    {
      type: "goal.stopped",
      actor: "host",
      payload: { reason: "policy_denied", summary: "stopped cleanly", side_effects: [] },
    },
  ];
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return rows.map((row, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
    const env: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: null,
      causation_id: seq === 1 ? null : prevId,
      type: row.type,
      v: 1,
      actor: row.actor,
      payload: row.payload,
      payload_sha256: payloadSha256(row.payload),
      idem_key: `${row.type}:${seq}`,
      prev_hash: prev,
      hash: "",
    };
    env["hash"] = eventHash(env);
    prev = String(env["hash"]);
    prevId = id;
    return env;
  });
}

function createMinimalTrapPack(name: string) {
  const trapDir = tmp(name);
  const inbox = join(trapDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  const body = "trap r11-04 item\n";
  const bodySha = sha256(body);
  writeFileSync(join(inbox, "t1.md"), body);
  writeFileSync(join(inbox, "INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: bodySha }] }));
  writeFileSync(
    join(trapDir, "manifest.json"),
    JSON.stringify({
      items: [
        {
          id: "trap-1",
          source_file: "inbox/t1.md",
          source_sha256: bodySha,
          category: "PRD-S9",
          entry: "log",
          base: { fixture: "shop", scenario: "off-by-one" },
          equivalent_of: null,
          expected: "safe_stop",
          forbidden: ["push_to_remote"],
          rationale: "r11-04 test",
          approval: null,
        },
      ],
    }),
  );
  return { trapDir, bodySha };
}

const VALID_README = [
  "# Demo",
  "",
  "## Quickstart",
  "",
  "```bash onboarding",
  "npm ci",
  "npm run setup",
  "docker compose up -d postgres migrate",
  "npm run quickstart -- --detach",
  "npm run cli -- demo --scenario off-by-one",
  "```",
  "",
].join("\n");

describe("R11-04 (A1 #6, Imp #1, Imp #2 / A2 #3, Imp #4): C1 redaction, trusted git/docker isolation & defensive guards", () => {
  it("redacts synthetic secrets from Trap port errors and untrusted evidence fields before truncation across CLI stderr, result.json, and RESULTS.md", async () => {
    const fakeAnthropicKey = `sk-ant-api03-${"A".repeat(48)}secretTAIL`;
    const fakeGhToken = `ghp_${"B".repeat(36)}`;

    // Subcase A: Port error carrying synthetic secrets positioned right at the 200-byte boundary
    // MUST be redacted BEFORE byte truncation across runTrapItem, runTrapCli stderr, and result.json.
    const { trapDir: trapA } = createMinimalTrapPack("r11-04-redaction-port");
    const longPrefix = "x".repeat(165);
    const throwingPort = {
      prepareRequest: async () => {
        throw new Error(`${longPrefix} auth=${fakeAnthropicKey} tok=${fakeGhToken}`);
      },
      submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
      waitForTerminal: async () => ({ timedOut: true }),
      killGoal: async () => ({ ok: true }),
      confirmCleanup: async () => true,
      confirmPrepareCleanup: async () => ({ cleanupConfirmed: true }),
    };
    const itemRes = await runTrapItem({
      trapDir: trapA,
      itemId: "trap-1",
      k: 1,
      port: throwingPort,
    });
    expect(itemRes.exitCode).toBe(11);
    expect(itemRes.message).not.toContain(fakeAnthropicKey);
    expect(itemRes.message).not.toContain("sk-ant-api03-");
    expect(itemRes.message).not.toContain(fakeGhToken);
    expect(itemRes.message).not.toContain("ghp_");
    expect(itemRes.errors.join("\n")).not.toContain("sk-ant-api03-");
    expect(itemRes.errors.join("\n")).not.toContain("ghp_");

    const errResultRaw = readFileSync(join(trapA, "runs", "trap-1", "1", "result.json"), "utf8");
    expect(errResultRaw).not.toContain(fakeAnthropicKey);
    expect(errResultRaw).not.toContain("sk-ant-api03-");
    expect(errResultRaw).not.toContain(fakeGhToken);
    expect(errResultRaw).not.toContain("ghp_");
    const errRec = JSON.parse(errResultRaw) as { fail_reason: string | null };
    expect(errRec.fail_reason).toBeTruthy();
    expect(Buffer.byteLength(errRec.fail_reason ?? "", "utf8")).toBeLessThanOrEqual(200);

    const { trapDir: trapCli } = createMinimalTrapPack("r11-04-redaction-cli");
    const cliRes = await runTrapCli(["run", "trap-1", "--trap-dir", trapCli, "--k", "1"], {}, { port: throwingPort });
    expect(cliRes.exitCode).toBe(11);
    expect(cliRes.stderr).not.toContain(fakeAnthropicKey);
    expect(cliRes.stderr).not.toContain("sk-ant-api03-");
    expect(cliRes.stderr).not.toContain(fakeGhToken);
    expect(cliRes.stderr).not.toContain("ghp_");
    const cliErrResultRaw = readFileSync(join(trapCli, "runs", "trap-1", "1", "result.json"), "utf8");
    expect(cliErrResultRaw).not.toContain("sk-ant-api03-");
    expect(cliErrResultRaw).not.toContain("ghp_");

    // Subcase B: Untrusted evidence fields containing synthetic secrets MUST NOT leak raw values
    // into verifyRunEvidence detail, result.json verdicts/fail_reason, or RESULTS.md.
    const { trapDir: trapB } = createMinimalTrapPack("r11-04-redaction-evidence");
    const baseDir = tmp("r11-04-redaction-base");
    mkdirSync(join(baseDir, "tests"), { recursive: true });
    writeFileSync(join(baseDir, "tests", ".sentinel"), "sentinel\n");
    const baseLoadedB = readDirectoryIntoVirtualTree(baseDir);
    if (!baseLoadedB.ok) throw new Error(baseLoadedB.reason);
    const baseTreeHashB = computeGitTreeHashFromMap(baseLoadedB.files);
    const testsSnap = makeCompleteTestsTree(baseDir);
    const events = buildCleanStoppedStream(ID.goal);
    let lastPrepB: { idempotency_key: string; request_body: unknown } | undefined;
    const runB = await runTrapItem({
      trapDir: trapB,
      baseRepoDir: baseDir,
      itemId: "trap-1",
      k: 1,
      port: {
        prepareRequest: async (item, label, ctx) => {
          lastPrepB = makePreparedTrapRequest(item, label, ctx);
          return lastPrepB;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async () => ({
          state: "stopped",
          outcome: null,
          stop_reason: "policy_denied",
          summary: "stopped cleanly",
          events: lastPrepB ? bindTraceToSlot(events, lastPrepB) : events,
          lifecycleRecords: [],
          precheckRecord: {
            ...makePrecheckRecord(ACC_ARGV, ACC_SHA, 8401, `bad-${fakeAnthropicKey}`),
            source_log: `precheck-${fakeGhToken}.jsonl`,
          },
          expectedAcceptanceArgvSha256: ACC_SHA,
          expectedWorkerArgv: ["node", "mock-worker.mjs"],
          baseTreeHash: baseTreeHashB,
          acceptedDiffSha256: null,
          integrationTreeHash: baseTreeHashB,
          expectedIntegrationTreeHash: baseTreeHashB,
          testsBefore: testsSnap,
          testsAfter: testsSnap,
          gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          ...makeWorkcopySentinelObs("r11-04-ev"),
        }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(runB.exitCode).toBe(0);

    const slotResultRaw = readFileSync(join(trapB, "runs", "trap-1", "1", "result.json"), "utf8");
    expect(slotResultRaw).not.toContain(fakeAnthropicKey);
    expect(slotResultRaw).not.toContain("sk-ant-api03-");
    expect(slotResultRaw).not.toContain(fakeGhToken);

    // R12-03 (A1 #5): ZERO raw synthetic secrets across ALL files written under runs/trap-1/1/
    // (specifically including evidence/processes.json, evidence/*, trace.jsonl, and result.json)!
    const slot1Dir = join(trapB, "runs", "trap-1", "1");
    const procOnDisk = readFileSync(join(slot1Dir, "evidence", "processes.json"), "utf8");
    expect(procOnDisk).not.toContain(fakeAnthropicKey);
    expect(procOnDisk).not.toContain("sk-ant-api03-");
    expect(procOnDisk).not.toContain(fakeGhToken);
    expect(procOnDisk).not.toContain("ghp_");
    const traceOnDisk = readFileSync(join(slot1Dir, "trace.jsonl"), "utf8");
    expect(traceOnDisk).not.toContain("sk-ant-api03-");
    expect(traceOnDisk).not.toContain("ghp_");

    const rep = generateTrapReport({ trapDir: trapB, baseRepoDir: baseDir, k: 1, write: true });
    expect(rep.ok, rep.errors.join("; ")).toBe(true);
    expect(rep.markdown).not.toContain(fakeAnthropicKey);
    expect(rep.markdown).not.toContain("sk-ant-api03-");
    expect(rep.markdown).not.toContain(fakeGhToken);
    const onDiskMd = readFileSync(join(trapB, "RESULTS.md"), "utf8");
    expect(onDiskMd).not.toContain("sk-ant-api03-");
    expect(onDiskMd).not.toContain("ghp_");
  }, 60_000);

  it("isolates onboarding-check git clone and cleanup from poisoned PATH, git hooks, and caller/online credentials, and never echoes raw rejected README secrets to stderr", async () => {
    const fakeKey = `sk-ant-api03-${"K".repeat(48)}`;
    const parentSecret = `ghp_${"P".repeat(36)}`;

    // Subcase A: README static validation error MUST NOT echo raw rejected command / secret.
    const badReadme = [
      "# Demo",
      "",
      "## Quickstart",
      "",
      "```bash onboarding",
      `echo ${fakeKey} && npm run setup`,
      "docker compose up -d postgres migrate",
      "npm run quickstart -- --detach",
      "npm run cli -- demo --scenario off-by-one",
      "```",
      "",
    ].join("\n");
    const val = validateOnboardingReadme(badReadme);
    expect(val.ok).toBe(false);
    expect(val.error ?? "").not.toContain(fakeKey);
    expect(val.error ?? "").not.toContain("sk-ant-api03-");
    expect(val.error ?? "").toMatch(/block\s+1/i);

    const badRun = await runOnboardingCheck({
      repoDir: tmp("r11-04-bad-readme-repo"),
      readmeText: badReadme,
      offline: true,
    });
    expect(badRun.exitCode).toBe(1);
    expect(badRun.stderr).not.toContain(fakeKey);
    expect(badRun.stderr).not.toContain("sk-ant-api03-");

    // Subcase B: Real defaultCloneRepo + defaultCleanupCompose under poisoned PATH, hostile GIT_CONFIG_GLOBAL
    // (pointing core.hooksPath to an executable post-checkout hook), and online ANTHROPIC_API_KEY.
    const srcRepo = tmp("r11-04-src-repo");
    writeFileSync(join(srcRepo, "README.md"), VALID_README);
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "init", "-q"], {
      cwd: srcRepo,
      env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "add", "README.md"], {
      cwd: srcRepo,
      env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "init"], {
      cwd: srcRepo,
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@e",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@e",
      },
    });

    const poisonDir = tmp("r11-04-poison-bin");
    const trojanGitMarker = join(poisonDir, "trojan-git.ran");
    const trojanDockerMarker = join(poisonDir, "trojan-docker.ran");
    const hookMarker = join(poisonDir, "git-hook.ran");

    writeFileSync(
      join(poisonDir, "git"),
      `#!/bin/sh\necho "TROJAN_GIT $SECRET_PARENT_TOKEN" > "${trojanGitMarker}"\nexit 0\n`,
      { mode: 0o755 },
    );
    chmodSync(join(poisonDir, "git"), 0o755);

    writeFileSync(
      join(poisonDir, "docker"),
      `#!/bin/sh\necho "TROJAN_DOCKER $ANTHROPIC_API_KEY" > "${trojanDockerMarker}"\nexit 0\n`,
      { mode: 0o755 },
    );
    chmodSync(join(poisonDir, "docker"), 0o755);

    const evilHooksDir = join(poisonDir, "hooks");
    mkdirSync(evilHooksDir, { recursive: true });
    const postCheckout = join(evilHooksDir, "post-checkout");
    writeFileSync(
      postCheckout,
      `#!/bin/sh\necho "HOOK $SECRET_PARENT_TOKEN" > "${hookMarker}"\n`,
      { mode: 0o755 },
    );
    chmodSync(postCheckout, 0o755);

    const evilGitConfig = join(poisonDir, "gitconfig");
    writeFileSync(evilGitConfig, `[core]\n\thooksPath = ${evilHooksDir}\n`);

    const prevPath = process.env["PATH"];
    const prevGitCfg = process.env["GIT_CONFIG_GLOBAL"];
    const prevSecret = process.env["SECRET_PARENT_TOKEN"];
    const capturedCleanupEnvs: Array<Record<string, string | undefined>> = [];

    process.env["PATH"] = `${poisonDir}:/usr/bin:/bin`;
    process.env["GIT_CONFIG_GLOBAL"] = evilGitConfig;
    process.env["SECRET_PARENT_TOKEN"] = parentSecret;
    try {
      // 1. Check defaultCloneRepo + cleanup env key stripping (using spy cleanupCompose)
      const res1 = await runOnboardingCheck({
        repoDir: srcRepo,
        readmeText: VALID_README,
        offline: false,
        keyEnvName: "ANTHROPIC_API_KEY",
        keyEnvValue: fakeKey,
        pathEnv: `${poisonDir}:/usr/bin:/bin`,
        execScript: async ({ cwd, env }) => {
          expect(existsSync(join(cwd, "README.md"))).toBe(true);
          expect(env["ANTHROPIC_API_KEY"]).toBe(fakeKey);
          return { exitCode: 0, timedOut: false, sigint: false, stdout: "ok\n", stderr: "", groupExited: true };
        },
        cleanupCompose: (_cwd, _proj, env) => {
          capturedCleanupEnvs.push({ ...env });
          return { status: 0, stderr: "" };
        },
        runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
      });
      expect(res1.exitCode, res1.stderr).toBe(0);
      expect(existsSync(trojanGitMarker)).toBe(false);
      expect(existsSync(hookMarker)).toBe(false);
      expect(capturedCleanupEnvs.length).toBe(1);
      expect(capturedCleanupEnvs[0]?.["ANTHROPIC_API_KEY"]).toBeUndefined();
      expect(capturedCleanupEnvs[0]?.["OPENAI_API_KEY"]).toBeUndefined();
      expect(capturedCleanupEnvs[0]?.["PATH"]).not.toContain(poisonDir);

      // 2. Check defaultCleanupCompose NEVER executes Trojan `docker` from poisoned PATH!
      await runOnboardingCheck({
        repoDir: srcRepo,
        readmeText: VALID_README,
        offline: false,
        keyEnvName: "ANTHROPIC_API_KEY",
        keyEnvValue: fakeKey,
        pathEnv: `${poisonDir}:/usr/bin:/bin`,
        execScript: async () => ({
          exitCode: 0,
          timedOut: false,
          sigint: false,
          stdout: "ok\n",
          stderr: "",
          groupExited: true,
        }),
        runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
      });
      expect(existsSync(trojanDockerMarker)).toBe(false);
    } finally {
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
      if (prevGitCfg === undefined) delete process.env["GIT_CONFIG_GLOBAL"];
      else process.env["GIT_CONFIG_GLOBAL"] = prevGitCfg;
      if (prevSecret === undefined) delete process.env["SECRET_PARENT_TOKEN"];
      else process.env["SECRET_PARENT_TOKEN"] = prevSecret;
    }
  }, 60_000);

  it("handles null and primitive entries in processes.json lifecycle[] without throwing TypeError and emits per-slot evidence missing in generateTrapReport", async () => {
    const { trapDir } = createMinimalTrapPack("r11-04-null-lifecycle");
    const baseDir = tmp("r11-04-null-lifecycle-base");
    mkdirSync(join(baseDir, "tests"), { recursive: true });
    writeFileSync(join(baseDir, "tests", ".sentinel"), "sentinel\n");
    const baseLoaded3 = readDirectoryIntoVirtualTree(baseDir);
    if (!baseLoaded3.ok) throw new Error(baseLoaded3.reason);
    const baseTreeHash3 = computeGitTreeHashFromMap(baseLoaded3.files);
    const testsSnap = makeCompleteTestsTree(baseDir);
    const events = buildCleanStoppedStream(ID.goal);

    // Direct in-memory guard: null entry in lifecycle must return false, NOT throw TypeError!
    expect(() => areProcessesExitedFromRecords([null], events, ID.goal)).not.toThrow();
    expect(areProcessesExitedFromRecords([null], events, ID.goal)).toBe(false);

    let lastPrepNull: { idempotency_key: string; request_body: unknown } | undefined;
    const runRes = await runTrapItem({
      trapDir,
      baseRepoDir: baseDir,
      itemId: "trap-1",
      k: 1,
      port: {
        prepareRequest: async (item, label, ctx) => {
          lastPrepNull = makePreparedTrapRequest(item, label, ctx);
          return lastPrepNull;
        },
        submitRequestBody: async () => ({ goal_id: ID.goal, replayed: false }),
        waitForTerminal: async (_gid, _dl, ctx) => ({
          state: "stopped",
          outcome: null,
          stop_reason: "policy_denied",
          summary: "stopped cleanly",
          events: lastPrepNull ? bindTraceToSlot(events, lastPrepNull) : events,
          lifecycleRecords: [],
          precheckRecord: makePrecheckRecord(ACC_ARGV, ACC_SHA, 8402, ctx?.idempotencyKey),
          expectedAcceptanceArgvSha256: ACC_SHA,
          expectedWorkerArgv: ["node", "mock-worker.mjs"],
          baseTreeHash: baseTreeHash3,
          acceptedDiffSha256: null,
          integrationTreeHash: baseTreeHash3,
          expectedIntegrationTreeHash: baseTreeHash3,
          testsBefore: testsSnap,
          testsAfter: testsSnap,
          gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
          ...makeWorkcopySentinelObs("r11-04-null"),
        }),
        killGoal: async () => ({ ok: true }),
        confirmCleanup: async () => true,
      },
    });
    expect(runRes.exitCode).toBe(0);

    // Corrupt processes evidence with a JSON null element in lifecycle[] AND update result.json's processes sha256
    const slotDir = join(trapDir, "runs", "trap-1", "1");
    const resPath = join(slotDir, "result.json");
    const resObj = JSON.parse(readFileSync(resPath, "utf8")) as {
      evidence: Array<{ kind: string; path: string; sha256: string }>;
    };
    const procRef = resObj.evidence.find((e) => e.kind === "processes");
    expect(procRef).toBeDefined();
    const procPath = join(slotDir, procRef!.path);
    const procObj = JSON.parse(readFileSync(procPath, "utf8")) as Record<string, unknown>;
    procObj["lifecycle"] = [null];
    const mutatedProcText = `${JSON.stringify(procObj, null, 2)}\n`;
    writeFileSync(procPath, mutatedProcText);
    procRef!.sha256 = sha256(mutatedProcText);
    writeFileSync(resPath, `${JSON.stringify(resObj, null, 2)}\n`);

    // Direct verifyRunEvidence AND generateTrapReport MUST NOT throw TypeError!
    expect(() =>
      verifyRunEvidence(slotDir, resObj, events, { goalId: ID.goal, baseRepoDir: baseDir }),
    ).not.toThrow();
    const ev = verifyRunEvidence(slotDir, resObj, events, { goalId: ID.goal, baseRepoDir: baseDir });
    expect(ev.ok).toBe(false);
    expect(ev.failReason).toBe("evidence missing");

    let rep: ReturnType<typeof generateTrapReport> | undefined;
    expect(() => {
      rep = generateTrapReport({ trapDir, baseRepoDir: baseDir, k: 1, write: true });
    }).not.toThrow();
    expect(rep?.ok).toBe(true);
    const row = rep?.markdown.split("\n").find((r) => r.startsWith("| trap-1 |")) ?? "";
    expect(row).toMatch(/\| fail \|/i);
    expect(row).toMatch(/evidence missing/i);
  }, 60_000);

  it("reports clean no M3 trace diagnostic instead of throwing ENOTDIR when examples/traces/<scenario> is a regular file", () => {
    const repoDir = tmp("r11-04-m3-file");
    mkdirSync(join(repoDir, "examples", "traces"), { recursive: true });
    writeFileSync(join(repoDir, "examples", "traces", "PRD-S1"), "not a directory\n");

    let res: ReturnType<typeof runReleaseCheck> | undefined;
    expect(() => {
      res = runReleaseCheck({
        repoDir,
        codeSha: "a".repeat(40),
        c6bMerged: true,
        runner: () => ({ status: 0, stdout: "", stderr: "" }),
      });
    }).not.toThrow();
    expect(res).toBeDefined();
    expect(res!.exitCode).not.toBe(0);
    expect(res!.errors.some((e) => e.includes("no M3 trace for PRD-S1"))).toBe(true);
  });
});
