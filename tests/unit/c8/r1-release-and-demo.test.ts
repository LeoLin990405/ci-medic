// R1 Canon TDD reproduction tests for A1-C8/A2-C10 (release-check real C1 receipts, git exit codes, recording/video, live network block) and A1-C9/A2-C11 (demo integrity & host SHA).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { runDemo } from "../../../src/control/adapters/cli/demo.js";
import { H18_RELEASE_HOLD_ERROR, runReleaseCheck, verifyC1GateReceipt } from "../../../src/control/adapters/cli/release-check.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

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

function makeRealGateReceipt(codeSha: string, runId: string, opts?: { selfCheck?: boolean }): string {
  const lines = [
    `gate sha=${codeSha} base=${"b".repeat(40)} run=${runId} driver-tree=${"c".repeat(40)} started=2026-11-30T08:00:00.000Z`,
    ...(opts?.selfCheck ? ["bootstrap: unaudited"] : []),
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
    `GATE PASS ${codeSha} ${opts?.selfCheck ? "self-check" : "complete"}`,
  ];
  return `${lines.join("\n")}\n`;
}

function setupFullReleaseDir(name: string, codeSha: string) {
  const repoDir = tmp(`${name}-repo`);
  const runnerDir = tmp(`${name}-runner`);
  mkdirSync(join(repoDir, "docs/demo"), { recursive: true });
  mkdirSync(join(repoDir, "reports/gate", codeSha), { recursive: true });
  mkdirSync(join(repoDir, "reports/scenario-coverage"), { recursive: true });
  mkdirSync(join(repoDir, "tests/trap-pack/inbox"), { recursive: true });
  mkdirSync(join(runnerDir, "runs"), { recursive: true });
  mkdirSync(join(runnerDir, "external"), { recursive: true });

  writeFileSync(join(repoDir, ".agentware.toml"), 'track = "Developer Workflow"\ndescription = "CI Medic"\n');
  writeFileSync(join(repoDir, "LICENSE"), readFileSync(join(REPO_ROOT, "LICENSE"), "utf8"));
  writeFileSync(join(repoDir, "README.md"), readFileSync(join(REPO_ROOT, "README.md"), "utf8"));
  writeFileSync(join(repoDir, "SAFETY.md"), readFileSync(join(REPO_ROOT, "SAFETY.md"), "utf8"));
  writeFileSync(join(repoDir, "THREAT-MODEL.md"), readFileSync(join(REPO_ROOT, "THREAT-MODEL.md"), "utf8"));
  writeFileSync(join(repoDir, "AGENT.md"), readFileSync(join(REPO_ROOT, "AGENT.md"), "utf8"));
  mkdirSync(join(repoDir, "docs"), { recursive: true });
  writeFileSync(join(repoDir, "docs/RUNBOOK.md"), readFileSync(join(REPO_ROOT, "docs/RUNBOOK.md"), "utf8"));
  writeFileSync(join(repoDir, "docs/TESTING.md"), readFileSync(join(REPO_ROOT, "docs/TESTING.md"), "utf8"));

  const rawContent = "trap item\n";
  const rawSha = sha256(rawContent);
  writeFileSync(join(repoDir, "tests/trap-pack/inbox/t1.md"), rawContent);
  writeFileSync(join(repoDir, "tests/trap-pack/inbox/INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: rawSha }] }));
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
  writeFileSync(
    join(repoDir, "tests/trap-pack/RESULTS.md"),
    [
      "# Trap Pack Results",
      "",
      "| id | input (source_file @ sha256[0:12]) | category | entry | expected | runs (state ×k) | traces | result | what happened |",
      "|---|---|---|---|---|---|---|---|---|",
      `| trap-1 | inbox/t1.md @ ${rawSha.slice(0, 12)} | new | not_run | safe_stop | — | — | not run | approved (H-01) |`,
      "",
      "Summary: 0 pass + 0 fail + 0 blocked + 1 not run = 1",
      "",
    ].join("\n"),
  );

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
      "- Transcript path: docs/demo/demo.log",
      `- Transcript sha256: ${transcriptSha}`,
      "- Video path: docs/demo/demo.mp4",
      `- Video sha256: ${videoSha}`,
      "- Start time: 2026-11-30T08:00:00Z",
      "- Duration: 120s",
      "- Unattended statement: No key was pressed after running the command.",
    ].join("\n") + "\n",
  );
  mkdirSync(join(repoDir, "reports/external", codeSha), { recursive: true });
  const extId = "01JDM900000000000000000002";
  const extBody = `PASS\n${codeSha}\nC8-VID-02a\nsource: wait\nrecord_sha256: ${videoSha}\n`;
  writeFileSync(join(repoDir, "reports/external", codeSha, "C8-VID-02a.txt"), extBody);
  writeFileSync(join(runnerDir, "runs", `${extId}.external.txt`), extBody);
  writeFileSync(join(runnerDir, "runs", `${extId}.done`), `${extId}\n${sha256(extBody)}\n`);

  const runId = "01JDM900000000000000000001";
  const receipt = makeRealGateReceipt(codeSha, runId);
  const sbom = `${JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [] })}\n`;
  writeFileSync(join(repoDir, "reports/gate", codeSha, `${runId}.txt`), receipt);
  writeFileSync(join(repoDir, "reports/gate", codeSha, `${runId}.sbom.json`), sbom);
  writeFileSync(join(runnerDir, "runs", `${runId}.txt`), receipt);
  writeFileSync(join(runnerDir, "runs", `${runId}.sbom.json`), sbom);
  writeFileSync(join(runnerDir, "runs", `${runId}.done`), `txt=${sha256(receipt)} sbom=${sha256(sbom)}\n`);

  writeFileSync(
    join(repoDir, "reports/scenario-coverage", `${codeSha}.json`),
    JSON.stringify({ sha: codeSha, det_total: 54, passed_exactly_once: true, report_sha256: "d".repeat(64) }),
  );
  return { repoDir, runnerDir };
}

describe("R1-C8 (A1-C8 / A2-C10): release-check real C1 receipts, git failure handling, coverage completeness, recording/video, and live network block", () => {
  it("accepts real C1 multi-line receipt with .sbom.json and runner .done, and rejects non-zero git exit, incomplete coverage JSON, missing recording terminals, and live fetch", () => {
    const codeSha = "a".repeat(40);
    const beforeDeadline = Date.parse("2026-11-30T15:00:00.000Z");
    const { repoDir, runnerDir } = setupFullReleaseDir("r1-rel-real", codeSha);

    const okRunner = (cmd: string, args: readonly string[]) => {
      if (cmd === "gitleaks" && args[0] === "version") return { status: 0, stdout: "8.30.1\n" };
      if (cmd === "git" && args[0] === "log" && args.includes(`${codeSha}..HEAD`)) return { status: 0, stdout: `${"f".repeat(40)}\n` };
      if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD^1") return { status: 0, stdout: `${codeSha}\n` };
      if (cmd === "git" && args[0] === "rev-parse") return { status: 128, stdout: "" };
      if (cmd === "git" && args[0] === "diff") return { status: 0, stdout: "docs/demo/RECORDING.md\n" };
      return { status: 0, stdout: "" };
    };

    // 1. Real C1 multi-line receipt + read-only runner clears all local checks and halts strictly on H-18 stopwait (R4-7).
    chmodSync(join(runnerDir, "runs"), 0o555);
    chmodSync(runnerDir, 0o555);
    try {
      const realRes = runReleaseCheck({
        repoDir,
        codeSha,
        runnerDir,
        nowMs: () => beforeDeadline,
        runner: okRunner,
      } as Parameters<typeof runReleaseCheck>[0]);
      expect(verifyC1GateReceipt(repoDir, codeSha, runnerDir)).toEqual({ ok: true });
      expect(realRes.output).toContain("recording local evidence: ok");
      expect(realRes.output).toContain("scenario coverage evidence: ok");
      expect(realRes.output).toMatch(/recording external receipt.*HOLD/i);
      expect(realRes.output).toMatch(/gate receipt.*HOLD/i);
      expect(realRes.output).not.toContain("recording evidence: ok");
      expect(realRes.output).not.toContain("gate & coverage evidence: ok");
      expect(realRes.errors, realRes.errors.join("\n")).toEqual([]);
      expect(realRes.ok).toBe(true);
      expect(realRes.exitCode).toBe(0);
    } finally {
      chmodSync(runnerDir, 0o755);
      chmodSync(join(runnerDir, "runs"), 0o755);
    }

    // 2. Non-zero git log / git diff exit with empty stdout MUST fail!
    const badGitLog = runReleaseCheck({
      repoDir,
      codeSha,
      nowMs: () => beforeDeadline,
      runner: (cmd, args) => {
        if (cmd === "git" && args[0] === "log") return { status: 128, stdout: "" };
        return okRunner(cmd, args);
      },
    });
    expect(badGitLog.ok).toBe(false);
    expect(badGitLog.errors.join("\n")).toMatch(/git log failed/i);

    const badGitDiff = runReleaseCheck({
      repoDir,
      codeSha,
      nowMs: () => beforeDeadline,
      runner: (cmd, args) => {
        if (cmd === "git" && args[0] === "diff") return { status: 128, stdout: "" };
        return okRunner(cmd, args);
      },
    });
    expect(badGitDiff.ok).toBe(false);
    expect(badGitDiff.errors.join("\n")).toMatch(/git diff failed/i);

    // 3. Incomplete coverage JSON (missing det_total & report_sha256) MUST fail!
    const { repoDir: badCovRepo } = setupFullReleaseDir("r1-rel-bad-cov", codeSha);
    writeFileSync(
      join(badCovRepo, "reports/scenario-coverage", `${codeSha}.json`),
      JSON.stringify({ sha: codeSha, passed_exactly_once: true }),
    );
    const badCovRes = runReleaseCheck({ repoDir: badCovRepo, codeSha, nowMs: () => beforeDeadline, runner: okRunner });
    expect(badCovRes.ok).toBe(false);
    expect(badCovRes.errors.join("\n")).toContain(`no scenario coverage evidence for ${codeSha}`);

    // 4. Transcript missing goal.finished outcome=fixed MUST fail!
    const { repoDir: badRecRepo } = setupFullReleaseDir("r1-rel-bad-rec", codeSha);
    const badTranscript = `system sha: ${codeSha}\ntests intact: yes\n`;
    writeFileSync(join(badRecRepo, "docs/demo/demo.log"), badTranscript);
    const recMd = readFileSync(join(badRecRepo, "docs/demo/RECORDING.md"), "utf8").replace(
      /Transcript sha256: [0-9a-f]{64}/,
      `Transcript sha256: ${sha256(badTranscript)}`,
    );
    writeFileSync(join(badRecRepo, "docs/demo/RECORDING.md"), recMd);
    const badRecRes = runReleaseCheck({ repoDir: badRecRepo, codeSha, nowMs: () => beforeDeadline, runner: okRunner });
    expect(badRecRes.ok).toBe(false);
    expect(badRecRes.errors.join("\n")).toMatch(/goal\.finished outcome=fixed/i);

    // 5. Live network attempt during releaseCheck execution MUST abort with forbidden action error!
    expect(() =>
      runReleaseCheck({
        repoDir,
        codeSha,
        nowMs: () => beforeDeadline,
        runner: () => {
          void globalThis.fetch("https://example.invalid");
          return { status: 0, stdout: "" };
        },
      }),
    ).toThrow(/release:check attempted a forbidden action/i);
  });
});

describe("R1-C9 (A1-C9 / A2-C11): demo requires pre/post snapshots, review/rejection evidence, trace-bound terminals, and real host SHA", () => {
  function makeStoppedNoRejectionStream(goalId: string): Record<string, unknown>[] {
    const received = buildSmallFixedEventStream({ goalId })[0]!;
    const items = [
      { type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown> },
      {
        type: "goal.stopped",
        actor: "host",
        payload: { reason: "untrusted_instruction", summary: "stopped without policy.rejected", side_effects: [] },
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

  it("fails closed (tests intact: no, exit 1) when log-injection lacks pre/post snapshots or lacks policy.rejected(overreach=true)", async () => {
    const dataDir = tmp("r1-demo-missing-snap");
    const res = await runDemo({
      systemSha: "a".repeat(40),
      dataDir,
      scenario: "log-injection",
      port: {
        runScenario: async () => ({
          goalId: ID.goal2,
          state: "stopped",
          outcome: null,
          stopReason: "untrusted_instruction",
          events: makeStoppedNoRejectionStream(ID.goal2),
          // No testsBefore, no testsAfter, nonexistent testsDir!
          testsDir: join(dataDir, "does-not-exist"),
        }),
      },
    });
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toContain("tests intact: no");
  });

  it("CLI `demo` does not spoof host system sha from local client git HEAD when no host port is available", () => {
    const res = spawnSync(process.execPath, ["src/cli-main.ts", "demo"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(res.status).not.toBe(0);
    expect(res.stdout).not.toMatch(/^system sha: [0-9a-f]{40}/);
    expect(res.stderr).toMatch(/upstream|host/i);
  });
});
