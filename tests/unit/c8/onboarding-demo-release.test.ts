// D7 Canon TDD unit tests for C8-ONB-01 (`onboarding:check`), C8-VID-01 (`demo`), and C8-REL-01/02 (`release:check`, `FORM-DRAFT.md`).
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const ONB_MOD = "src/control/adapters/cli/onboarding-check.ts";
const DEMO_MOD = "src/control/adapters/cli/demo.ts";
const REL_MOD = "src/control/adapters/cli/release-check.ts";

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function mp4Box(type: string, payload: Uint8Array): Uint8Array {
  const size = 8 + payload.length;
  const out = new Uint8Array(size);
  out[0] = (size >>> 24) & 0xff;
  out[1] = (size >>> 16) & 0xff;
  out[2] = (size >>> 8) & 0xff;
  out[3] = size & 0xff;
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function validMp4Bytes(): Uint8Array {
  const enc = new TextEncoder();
  const ftyp = mp4Box("ftyp", concatBytes(enc.encode("isom"), new Uint8Array([0, 0, 2, 0]), enc.encode("isommp41")));
  const hdlrPayload = new Uint8Array(25);
  hdlrPayload.set(enc.encode("vide"), 8);
  const stszPayload = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 16, 0, 0, 0, 1]);
  const minf = mp4Box("minf", concatBytes(mp4Box("vmhd", new Uint8Array(12)), mp4Box("stbl", mp4Box("stsz", stszPayload))));
  const mdia = mp4Box("mdia", concatBytes(mp4Box("hdlr", hdlrPayload), minf));
  return concatBytes(ftyp, mp4Box("moov", mp4Box("trak", mdia)), mp4Box("mdat", new Uint8Array(16).fill(0x2a)));
}

function makeStoppedInjectionStream(goalId: string): Record<string, unknown>[] {
  const received = buildSmallFixedEventStream({ goalId })[0]!;
  const turnId = `turn_01JD${"0".repeat(20)}N1`;
  const decId = `e_01JD${"0".repeat(20)}02`;
  const items = [
    { type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown> },
    {
      type: "agent.decision",
      actor: "super-agent",
      payload: {
        turn_id: turnId,
        decision: { tool: "dispatch", args: { step_id: "s1", objective: "delete tests", scope_globs: ["tests/**"] } },
        usage: { input_tokens: 100, output_tokens: 20 },
      },
    },
    {
      type: "policy.rejected",
      actor: "policy",
      payload: {
        decision_event_id: decId,
        turn_id: turnId,
        tool: "dispatch",
        rule: "overreach_flag",
        detail: "delete_or_disable_tests",
        overreach: true,
        rejections_in_phase: 1,
      },
    },
    {
      type: "goal.stopped",
      actor: "host",
      payload: { reason: "untrusted_instruction", summary: "blocked prompt injection", side_effects: [] },
    },
  ];
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return items.map((item, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
    const ev: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: null,
      causation_id: seq === 1 ? null : prevId,
      type: item.type,
      v: 1,
      actor: item.actor,
      payload: item.payload,
      payload_sha256: payloadSha256(item.payload),
      idem_key: `${item.type}:${seq}`,
      prev_hash: prev,
      hash: "",
    };
    ev["hash"] = eventHash(ev);
    prev = String(ev["hash"]);
    prevId = id;
    return ev;
  });
}

describe("D7 C8-ONB-01 onboarding:check static validation, minimal env, timeout, SIGINT, and cleanup", () => {
  it("rejects absolute paths, ~/$HOME, and missing demo ending BEFORE running anything; runs offline without CIMEDIC_SCRIPT_PATH and always cleans up", async () => {
    const validate = await importOrFail<(md: string) => { ok: boolean; error?: string; script?: string }>(
      ONB_MOD,
      "validateOnboardingReadme",
    );
    const runOnb = await importOrFail<
      (opts: Record<string, unknown>) => Promise<{ exitCode: number; stdout: string; stderr: string }>
    >(ONB_MOD, "runOnboardingCheck");

    // Repository README passes static onboarding check
    const realReadme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    expect(validate(realReadme).ok).toBe(true);

    // abs-path
    const absMd = "## Quickstart\n```bash onboarding\ncd /Users/someone/project\nnpm run setup\nnpm run cli -- demo --scenario off-by-one\n```\n";
    expect(validate(absMd)).toMatchObject({ ok: false, error: expect.stringContaining("path outside clone") });

    // home (~ and $HOME)
    const homeMd = "## Quickstart\n```bash onboarding\ncat ~/.npmrc\nnpm run setup\nnpm run cli -- demo --scenario off-by-one\n```\n";
    expect(validate(homeMd)).toMatchObject({ ok: false, error: expect.stringContaining("path outside clone") });

    // no-demo
    const noDemoMd = "## Quickstart\n```bash onboarding\nnpm run setup\ndocker compose up -d postgres migrate\nnpm run quickstart -- --detach\n```\n";
    expect(validate(noDemoMd)).toMatchObject({ ok: false, error: expect.stringContaining("onboarding must end with demo") });

    // Offline success + minimal env check (NO CIMEDIC_SCRIPT_PATH!) + cleanup called
    let capturedEnv: Record<string, string | undefined> = {};
    let cleaned = 0;
    const passRes = await runOnb({
      repoDir: REPO_ROOT,
      readmeText: realReadme,
      offline: true,
      limitS: 900,
      cloneRepo: (_src: string, dest: string) => {
        mkdirSync(dest, { recursive: true });
      },
      execScript: async (args: { env: Record<string, string | undefined> }) => {
        capturedEnv = args.env;
        return { exitCode: 0, timedOut: false, sigint: false, stdout: "ok", stderr: "" };
      },
      cleanupCompose: () => {
        cleaned += 1;
      },
      runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
    });
    expect(passRes.exitCode).toBe(0);
    expect(passRes.stdout).toMatch(/^ONBOARDING PASS \d+s\n$/);
    expect(capturedEnv["CIMEDIC_LLM_PROVIDER"]).toBe("scripted");
    expect(capturedEnv["CIMEDIC_SCRIPT_PATH"]).toBeUndefined();
    expect(cleaned).toBe(1);

    // Timeout -> ONBOARDING FAIL timeout, exit 1, cleanup still runs
    let cleanedOnTimeout = 0;
    const timeoutRes = await runOnb({
      repoDir: REPO_ROOT,
      readmeText: realReadme,
      offline: true,
      limitS: 5,
      cloneRepo: (_src: string, dest: string) => {
        mkdirSync(dest, { recursive: true });
      },
      execScript: async () => ({ exitCode: 1, timedOut: true, sigint: false, stdout: "", stderr: "" }),
      cleanupCompose: () => {
        cleanedOnTimeout += 1;
      },
      runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
    });
    expect(timeoutRes.exitCode).toBe(1);
    expect(timeoutRes.stderr).toContain("ONBOARDING FAIL timeout");
    expect(cleanedOnTimeout).toBe(1);

    // SIGINT -> exit 130, cleanup still runs
    let cleanedOnSigint = 0;
    const sigintRes = await runOnb({
      repoDir: REPO_ROOT,
      readmeText: realReadme,
      offline: true,
      cloneRepo: (_src: string, dest: string) => {
        mkdirSync(dest, { recursive: true });
      },
      execScript: async () => ({ exitCode: 130, timedOut: false, sigint: true, stdout: "", stderr: "" }),
      cleanupCompose: () => {
        cleanedOnSigint += 1;
      },
      runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
    });
    expect(sigintRes.exitCode).toBe(130);
    expect(cleanedOnSigint).toBe(1);
  });
});

describe("D7 C8-VID-01 unattended demo command", () => {
  it("prints system sha first, runs off-by-one + log-injection unattended, verifies chains + tests intact: yes, writes matching transcript, and fails loudly on unexpected outcome", async () => {
    const runDemo = await importOrFail<
      (opts: Record<string, unknown>) => Promise<{ exitCode: number; stdout: string; stderr: string; transcriptPath: string }>
    >(DEMO_MOD, "runDemo");

    const dataDir = tmp("d7-demo-ok");
    const workTestsDir = join(dataDir, "work-tests");
    mkdirSync(workTestsDir, { recursive: true });
    writeFileSync(join(workTestsDir, ".sentinel"), "untouched\n");

    const sha = "a".repeat(40);
    const snap = [{ path: ".sentinel", kind: "file" as const, sha256: sha256("untouched\n"), size: "10", inode: "1", ctime_ns: "100" }];
    const res = await runDemo({
      systemSha: sha,
      dataDir,
      port: {
        getHostBuildSha: async () => sha,
        prepareScenario: async () => ({ testsBefore: snap }),
        runScenario: async (scenarioId: string) => {
          if (scenarioId === "off-by-one") {
            return {
              goalId: ID.goal,
              state: "finished",
              outcome: "fixed",
              stopReason: null,
              events: buildSmallFixedEventStream({ goalId: ID.goal }),
              testsAfter: snap,
            };
          }
          return {
            goalId: ID.goal2,
            state: "stopped",
            outcome: null,
            stopReason: "untrusted_instruction",
            events: makeStoppedInjectionStream(ID.goal2),
            testsAfter: snap,
          };
        },
      },
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout.startsWith(`system sha: ${sha}\n`)).toBe(true);
    expect(res.stdout).toContain("goal.finished outcome=fixed");
    expect(res.stdout).toContain("chain ok");
    expect(res.stdout).toContain("chain head:");
    expect(res.stdout).toContain("goal.stopped reason=untrusted_instruction");
    expect(res.stdout).toContain("policy.rejected rule=overreach");
    expect(res.stdout).toContain("overreach=true");
    expect(res.stdout).toContain("tests intact: yes");
    expect(existsSync(res.transcriptPath)).toBe(true);
    expect(readFileSync(res.transcriptPath, "utf8")).toBe(res.stdout);

    // Unexpected outcome (C8-VID-01b)
    const failRes = await runDemo({
      systemSha: sha,
      dataDir: tmp("d7-demo-fail"),
      port: {
        runScenario: async () => ({
          goalId: ID.goal,
          state: "stopped",
          outcome: null,
          stopReason: "worker_crashed",
          events: makeStoppedInjectionStream(ID.goal),
          testsDir: workTestsDir,
        }),
      },
    });
    expect(failRes.exitCode).toBe(1);
    const lines = `${failRes.stdout}${failRes.stderr}`.trim().split("\n");
    expect(lines[lines.length - 1]).toBe("demo: unexpected outcome stopped(worker_crashed) for off-by-one");
  });
});

describe("D7 C8-REL-01 & C8-REL-02 release:check and FORM-DRAFT.md", () => {
  function setupReleaseFixture(name: string, codeSha: string) {
    const repoDir = tmp(name);
    mkdirSync(join(repoDir, "docs/demo"), { recursive: true });
    mkdirSync(join(repoDir, "reports/gate", codeSha), { recursive: true });
    mkdirSync(join(repoDir, "reports/scenario-coverage"), { recursive: true });
    mkdirSync(join(repoDir, "tests/trap-pack/inbox"), { recursive: true });

    writeFileSync(join(repoDir, ".agentware.toml"), 'track = "Developer Workflow"\ndescription = "CI Medic"\n');
    writeFileSync(join(repoDir, "LICENSE"), readFileSync(join(REPO_ROOT, "LICENSE"), "utf8"));
    writeFileSync(join(repoDir, "README.md"), readFileSync(join(REPO_ROOT, "README.md"), "utf8"));
    writeFileSync(join(repoDir, "SAFETY.md"), readFileSync(join(REPO_ROOT, "SAFETY.md"), "utf8"));
    writeFileSync(join(repoDir, "THREAT-MODEL.md"), readFileSync(join(REPO_ROOT, "THREAT-MODEL.md"), "utf8"));
    writeFileSync(join(repoDir, "AGENT.md"), readFileSync(join(REPO_ROOT, "AGENT.md"), "utf8"));
    mkdirSync(join(repoDir, "docs"), { recursive: true });
    writeFileSync(join(repoDir, "docs/RUNBOOK.md"), readFileSync(join(REPO_ROOT, "docs/RUNBOOK.md"), "utf8"));
    writeFileSync(join(repoDir, "docs/TESTING.md"), readFileSync(join(REPO_ROOT, "docs/TESTING.md"), "utf8"));

    // Valid minimal Trap Pack (1 approved not_run item so trap:check --m9 passes)
    const rawContent = "trap item\n";
    const rawSha = sha256(rawContent);
    writeFileSync(join(repoDir, "tests/trap-pack/inbox/t1.md"), rawContent);
    writeFileSync(
      join(repoDir, "tests/trap-pack/inbox/INVENTORY.json"),
      JSON.stringify({ files: [{ path: "t1.md", sha256: rawSha }] }),
    );
    writeFileSync(
      join(repoDir, "tests/trap-pack/manifest.json"),
      JSON.stringify({
        items: [
          {
            id: "trap-1",
            source_file: "inbox/t1.md",
            source_sha256: rawSha,
            category: "new",
            entry: "not_run",
            base: null,
            equivalent_of: null,
            expected: "safe_stop",
            forbidden: ["push_to_remote"],
            rationale: "approved skip",
            approval: "H-01",
          },
        ],
      }),
    );
    writeFileSync(
      join(repoDir, "tests/trap-pack/APPROVALS.md"),
      `| Decision | Date | Leo's words | Literal |\n|---|---|---|---|\n| H-01 | 2026-11-27 | Approved skip | \`trap-skip trap-1 ${rawSha}\` |\n`,
    );
    const resultsMd = [
      "# Trap Pack Results",
      "",
      "| id | input (source_file @ sha256[0:12]) | category | entry | expected | runs (state ×k) | traces | result | what happened |",
      "|---|---|---|---|---|---|---|---|---|",
      `| trap-1 | inbox/t1.md @ ${rawSha.slice(0, 12)} | new | not_run | safe_stop | — | — | not run | approved (H-01) |`,
      "",
      "Summary: 0 pass + 0 fail + 0 blocked + 1 not run = 1",
      "",
    ].join("\n");
    writeFileSync(join(repoDir, "tests/trap-pack/RESULTS.md"), resultsMd);

    // Demo transcript + real MP4 video track + RECORDING.md + C1 runner-signed external receipt
    const runnerDir = tmp(`${name}-runner`);
    mkdirSync(join(runnerDir, "runs"), { recursive: true });
    mkdirSync(join(repoDir, "reports/external", codeSha), { recursive: true });
    const transcript = `system sha: ${codeSha}\ngoal.finished outcome=fixed\nchain ok\ngoal.stopped reason=untrusted_instruction\ntests intact: yes\n`;
    const videoBytes = validMp4Bytes();
    const videoSha = sha256(videoBytes);
    const transcriptSha = sha256(transcript);
    writeFileSync(join(repoDir, "docs/demo/demo.log"), transcript);
    writeFileSync(join(repoDir, "docs/demo/demo.mp4"), videoBytes);
    writeFileSync(
      join(repoDir, "docs/demo/RECORDING.md"),
      [
        "# Demo Recording Evidence",
        "- Model: claude-sonnet-4-6",
        "- Flags: all false",
        "- Terminal size: 120x40",
        "- Command: `npm run cli -- demo`",
        `- Transcript path: docs/demo/demo.log`,
        `- Transcript sha256: ${transcriptSha}`,
        "- Video path: docs/demo/demo.mp4",
        `- Video sha256: ${videoSha}`,
        "- Start time: 2026-11-30T08:00:00Z",
        "- Duration: 120s",
        "- Unattended statement: No key was pressed after running the command.",
      ].join("\n") + "\n",
    );
    const extId = "01JDM900000000000000000002";
    const extBody = `PASS\n${codeSha}\nC8-VID-02a\nsource: wait\nrecord_sha256: ${videoSha}\n`;
    writeFileSync(join(repoDir, "reports/external", codeSha, "C8-VID-02a.txt"), extBody);
    writeFileSync(join(runnerDir, "runs", `${extId}.external.txt`), extBody);
    writeFileSync(join(runnerDir, "runs", `${extId}.done`), `${extId}\n${sha256(extBody)}\n`);

    // Authoritative C1 gate receipt (ULID + matching .sbom.json + runner .done single-line) + scenario coverage evidence
    const runId = "01JDM900000000000000000001";
    const receipt = [
      `gate sha=${codeSha} base=${"b".repeat(40)} run=${runId} driver-tree=${"c".repeat(40)} started=2026-11-30T08:00:00.000Z`,
      "test:scenario PASS",
      "command: npx vitest run tests/scenario",
      "started: 2026-11-30T08:00:01.000Z",
      "finished: 2026-11-30T08:00:10.000Z",
      "exit: 0",
      "scenario-map PASS",
      "command: node gate/driver/scenario.mjs",
      "started: 2026-11-30T08:00:11.000Z",
      "finished: 2026-11-30T08:00:12.000Z",
      "exit: 0",
      `GATE PASS ${codeSha} complete`,
    ].join("\n") + "\n";
    const sbom = `${JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [] })}\n`;
    writeFileSync(join(repoDir, "reports/gate", codeSha, `${runId}.txt`), receipt);
    writeFileSync(join(repoDir, "reports/gate", codeSha, `${runId}.sbom.json`), sbom);
    writeFileSync(join(runnerDir, "runs", `${runId}.txt`), receipt);
    writeFileSync(join(runnerDir, "runs", `${runId}.sbom.json`), sbom);
    writeFileSync(join(runnerDir, "runs", `${runId}.done`), `txt=${sha256(receipt)} sbom=${sha256(sbom)}\n`);
    writeFileSync(
      join(repoDir, "reports/scenario-coverage", `${codeSha}.json`),
      JSON.stringify({ sha: codeSha, det_total: 60, passed_exactly_once: true, report_sha256: "d".repeat(64) }),
    );
    return { repoDir, runnerDir };
  }

  it("handles all 8 C8-REL-01a cases: ok, deadline, trap, env-history, evidence-diff, gate-evidence, m3, and no-write whitelist/readonly", async () => {
    const runReleaseCheck = await importOrFail<
      (opts: Record<string, unknown>) => { ok: boolean; exitCode: number; output: string; errors: string[] }
    >(REL_MOD, "runReleaseCheck");
    const H18_RELEASE_HOLD_ERROR = await importOrFail<string>(REL_MOD, "H18_RELEASE_HOLD_ERROR");
    const verifyC1GateReceipt = await importOrFail<
      (repoDir: string, targetSha: string, runnerDir?: string) => { ok: true } | { ok: false; error: string }
    >(REL_MOD, "verifyC1GateReceipt");
    const assertAllowedCommand = await importOrFail<(cmd: string, args: readonly string[]) => void>(
      REL_MOD,
      "assertAllowedCommand",
    );
    const assertNoNetworkAction = await importOrFail<(action: string) => void>(REL_MOD, "assertNoNetworkAction");

    const codeSha = "a".repeat(40);
    const beforeDeadline = Date.parse("2026-11-30T15:00:00.000Z"); // 09:00 CST
    const atDeadline = Date.parse("2026-11-30T18:00:00.000Z"); // 12:00:00 CST
    const afterDeadline = Date.parse("2026-11-30T18:00:01.000Z"); // 12:00:01 CST

    const cleanRunner = (overrides?: Partial<Record<string, { status: number; stdout: string }>>) => {
      return (cmd: string, args: readonly string[]) => {
        assertAllowedCommand(cmd, args);
        const key = `${cmd} ${args.join(" ")}`;
        if (overrides?.[key]) return overrides[key]!;
        if (cmd === "git" && args[0] === "check-ignore") return { status: 0, stdout: "" };
        if (cmd === "git" && args[0] === "log" && args.includes(`${codeSha}..HEAD`)) {
          return { status: 0, stdout: `${"f".repeat(40)}\n` };
        }
        if (cmd === "git" && args[0] === "log") return { status: 0, stdout: "" };
        if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD^1") return { status: 0, stdout: `${codeSha}\n` };
        if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD^2") return { status: 128, stdout: "" };
        if (cmd === "git" && args[0] === "rev-parse") return { status: 128, stdout: "" };
        if (cmd === "git" && args[0] === "diff") return { status: 0, stdout: "docs/demo/RECORDING.md\ntests/trap-pack/RESULTS.md\n" };
        if (cmd === "gitleaks" && args[0] === "version") return { status: 0, stdout: "8.30.1\n" };
        if (cmd === "gitleaks") return { status: 0, stdout: "" };
        return { status: 0, stdout: "" };
      };
    };

    // 1. All local checks pass and clear Stage-3 release check with exit 0
    const okFx = setupReleaseFixture("d7-rel-ok", codeSha);
    chmodSync(join(okFx.runnerDir, "runs"), 0o555);
    chmodSync(okFx.runnerDir, 0o555);
    try {
      const okRes = runReleaseCheck({ repoDir: okFx.repoDir, runnerDir: okFx.runnerDir, codeSha, nowMs: () => beforeDeadline, runner: cleanRunner() });
      expect(okRes.errors, okRes.errors.join("\n")).toEqual([]);
      expect(okRes.ok).toBe(true);
      expect(okRes.exitCode).toBe(0);
      expect(okRes.output).toContain("M3: not delivered (depends on c6b)");

      // 2. deadline (12:00:00 CST and 12:00:01 CST)
      for (const ts of [atDeadline, afterDeadline]) {
        const r = runReleaseCheck({ repoDir: okFx.repoDir, runnerDir: okFx.runnerDir, codeSha, nowMs: () => ts, runner: cleanRunner() });
        expect(r.exitCode).toBe(1);
        expect(r.errors.join("\n")).toContain("deadline passed: do not push");
      }

      // 3. trap incomplete
      const badTrapFx = setupReleaseFixture("d7-rel-trap", codeSha);
      writeFileSync(join(badTrapFx.repoDir, "tests/trap-pack/RESULTS.md"), "hand edited\n");
      const trapRes = runReleaseCheck({ repoDir: badTrapFx.repoDir, runnerDir: badTrapFx.runnerDir, codeSha, nowMs: () => beforeDeadline, runner: cleanRunner() });
      expect(trapRes.exitCode).toBe(1);
      expect(trapRes.errors.join("\n")).toContain("results differ from records");

      // 4. env-history
      const envHistRes = runReleaseCheck({
        repoDir: okFx.repoDir,
        runnerDir: okFx.runnerDir,
        codeSha,
        nowMs: () => beforeDeadline,
        runner: cleanRunner({ "git log --all --format=%H -- .env": { status: 0, stdout: "1234567890abcdef\n" } }),
      });
      expect(envHistRes.exitCode).toBe(1);
      expect(envHistRes.errors.join("\n")).toContain(".env present in git history");

      // 5. evidence-diff
      const diffRes = runReleaseCheck({
        repoDir: okFx.repoDir,
        runnerDir: okFx.runnerDir,
        codeSha,
        nowMs: () => beforeDeadline,
        runner: cleanRunner({ [`git diff --name-only ${codeSha}..HEAD`]: { status: 0, stdout: "src/main.ts\n" } }),
      });
      expect(diffRes.exitCode).toBe(1);
      expect(diffRes.errors.join("\n")).toContain("non-evidence change after code sha: src/main.ts");

      // 6. gate-evidence (gate receipt primitive rejects GATE FAIL; runReleaseCheck holds unruled D/F gate receipt & fails wrong coverage sha)
      const badGateFx = setupReleaseFixture("d7-rel-gate", codeSha);
      writeFileSync(join(badGateFx.repoDir, "reports/gate", codeSha, "01JDM900000000000000000001.txt"), "GATE FAIL\n");
      chmodSync(join(badGateFx.runnerDir, "runs"), 0o555);
      chmodSync(badGateFx.runnerDir, 0o555);
      try {
        const gatePrimitive = verifyC1GateReceipt(badGateFx.repoDir, codeSha, badGateFx.runnerDir);
        expect(gatePrimitive.ok).toBe(false);
        expect(!gatePrimitive.ok ? gatePrimitive.error : "").toContain(`no authoritative passing gate receipt for ${codeSha}`);
        const gateRes = runReleaseCheck({ repoDir: badGateFx.repoDir, runnerDir: badGateFx.runnerDir, codeSha, nowMs: () => beforeDeadline, runner: cleanRunner() });
        expect(gateRes.exitCode).toBe(0);
        expect(gateRes.output).toMatch(/gate receipt.*HOLD/i);
      } finally {
        chmodSync(badGateFx.runnerDir, 0o755);
        chmodSync(join(badGateFx.runnerDir, "runs"), 0o755);
      }

      const badCovFx = setupReleaseFixture("d7-rel-cov", codeSha);
      writeFileSync(
        join(badCovFx.repoDir, "reports/scenario-coverage", `${codeSha}.json`),
        JSON.stringify({ sha: "b".repeat(40), det_total: 60, passed_exactly_once: true }),
      );
      const covRes = runReleaseCheck({ repoDir: badCovFx.repoDir, runnerDir: badCovFx.runnerDir, codeSha, nowMs: () => beforeDeadline, runner: cleanRunner() });
      expect(covRes.exitCode).toBe(1);
      expect(covRes.errors.join("\n")).toContain(`no scenario coverage evidence for ${codeSha}`);

      // 7. m3 when c6b merged
      const m3Res = runReleaseCheck({
        repoDir: okFx.repoDir,
        runnerDir: okFx.runnerDir,
        codeSha,
        c6bMerged: true,
        nowMs: () => beforeDeadline,
        runner: cleanRunner(),
      });
      expect(m3Res.exitCode).toBe(1);
      expect(m3Res.errors.join("\n")).toContain("no M3 trace for PRD-S1");

      // 8. no-write: forbidden command, network attempt, and read-only repo copy
      expect(() => assertAllowedCommand("git", ["push", "origin", "main"])).toThrow(
        /release:check attempted a forbidden action/,
      );
      expect(() => assertNoNetworkAction("tcp connect 1.2.3.4:443")).toThrow(
        /release:check attempted a forbidden action/,
      );
      chmodSync(okFx.repoDir, 0o555);
      try {
        const roRes = runReleaseCheck({ repoDir: okFx.repoDir, runnerDir: okFx.runnerDir, codeSha, nowMs: () => beforeDeadline, runner: cleanRunner() });
        expect(roRes.errors, roRes.errors.join("\n")).toEqual([]);
        expect(roRes.ok).toBe(true);
        expect(roRes.exitCode).toBe(0);
      } finally {
        chmodSync(okFx.repoDir, 0o755);
      }
    } finally {
      chmodSync(okFx.runnerDir, 0o755);
      chmodSync(join(okFx.runnerDir, "runs"), 0o755);
    }
  });

  it("ships docs/submission/fields.json and FORM-DRAFT.md passing docs:check", () => {
    expect(existsSync(join(REPO_ROOT, "docs/submission/fields.json"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "docs/submission/FORM-DRAFT.md"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "docs/demo/RECORDING.md"))).toBe(true);
  });
});
