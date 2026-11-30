// R2-9 Canon TDD reproduction tests for A1-C10, A1-C11, A1-I2, A2-C10, A2-C11, and A2-I2:
// - release:check requires trusted external runnerDir (rejects repo-only receipts), 26-char ULID runId, exact C1 single-line `.done`.
// - release:check requires real video file (rejects missing video & plain-text fake MP4) + trusted external R49r media verification record.
// - release:check rejects modifying/adding files under docs/changes/c8-ship/ after codeSha (allows archive deletion/move only).
// - demo requires tests/.sentinel for `tests intact: yes`, captures symlinks in tests tree, checks policy.rejected(rule) for all log-injection stops, and fails closed on unknown --scenario.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runDemo } from "../../../src/control/adapters/cli/demo.js";
import {
  H18_RELEASE_HOLD_ERROR,
  runReleaseCheck,
  verifyC1ExternalVideoReceipt,
  verifyC1GateReceipt,
} from "../../../src/control/adapters/cli/release-check.js";
import { captureTestsTree } from "../../../src/control/adapters/cli/trap/index.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { ID, TS } from "../../helpers/builders.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

const VALID_ULID = "01JDM900000000000000000001";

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

/** Valid playable-structure ISO-BMFF MP4 container with moov/trak/mdia(hdlr=vide, minf(vmhd, stbl/stsz)) + mdat. */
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

function makeGateReceipt(codeSha: string, runId: string): string {
  return [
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
    "",
  ].join("\n");
}

function setupAuthoritativeRelease(name: string, codeSha: string, opts?: { runId?: string; twoLineDone?: boolean; fakeTextMp4?: boolean; omitMediaRecord?: boolean; omitVideoFile?: boolean }) {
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
  const videoData = opts?.fakeTextMp4 ? new TextEncoder().encode("fake-mp4-plain-text\n") : validMp4Bytes();
  const videoSha = sha256(videoData);
  const transcriptSha = sha256(transcript);
  writeFileSync(join(repoDir, "docs/demo/demo.log"), transcript);
  if (!opts?.omitVideoFile) {
    writeFileSync(join(repoDir, "docs/demo/demo.mp4"), videoData);
  }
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

  if (!opts?.omitMediaRecord) {
    mkdirSync(join(repoDir, "reports/external", codeSha), { recursive: true });
    const extId = "01JDM900000000000000000002";
    const extBody = `PASS\n${codeSha}\nC8-VID-02a\nsource: wait\nrecord_sha256: ${videoSha}\n`;
    writeFileSync(join(repoDir, "reports/external", codeSha, "C8-VID-02a.txt"), extBody);
    writeFileSync(join(runnerDir, "runs", `${extId}.external.txt`), extBody);
    writeFileSync(join(runnerDir, "runs", `${extId}.done`), `${extId}\n${sha256(extBody)}\n`);
  }

  const runId = opts?.runId ?? VALID_ULID;
  const receipt = makeGateReceipt(codeSha, runId);
  const sbom = `${JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [] })}\n`;
  writeFileSync(join(repoDir, "reports/gate", codeSha, `${runId}.txt`), receipt);
  writeFileSync(join(repoDir, "reports/gate", codeSha, `${runId}.sbom.json`), sbom);
  writeFileSync(join(runnerDir, "runs", `${runId}.txt`), receipt);
  writeFileSync(join(runnerDir, "runs", `${runId}.sbom.json`), sbom);
  const doneLine = opts?.twoLineDone
    ? `txt=${sha256(receipt)}\nsbom=${sha256(sbom)}\n`
    : `txt=${sha256(receipt)} sbom=${sha256(sbom)}\n`;
  writeFileSync(join(runnerDir, "runs", `${runId}.done`), doneLine);

  writeFileSync(
    join(repoDir, "reports/scenario-coverage", `${codeSha}.json`),
    JSON.stringify({ sha: codeSha, det_total: 60, passed_exactly_once: true, report_sha256: "d".repeat(64) }),
  );
  return { repoDir, runnerDir };
}

describe("R2-9 (A1-C10 / A1-C11 / A2-C10 / A2-I2): authoritative runner receipts, C1 single-line .done, R49r media check, archive-only c8-ship diff", () => {
  const codeSha = "a".repeat(40);
  const beforeDeadline = Date.parse("2026-11-30T15:00:00.000Z");
  const okRunner = (cmd: string, args: readonly string[]) => {
    if (cmd === "gitleaks" && args[0] === "version") return { status: 0, stdout: "8.30.1\n" };
    if (cmd === "git" && args[0] === "log" && args.includes(`${codeSha}..HEAD`)) return { status: 0, stdout: `${"f".repeat(40)}\n` };
    if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD^1") return { status: 0, stdout: `${codeSha}\n` };
    if (cmd === "git" && args[0] === "rev-parse") return { status: 128, stdout: "" };
    if (cmd === "git" && args[0] === "diff") {
      return { status: 0, stdout: "docs/demo/RECORDING.md\n" };
    }
    return { status: 0, stdout: "" };
  };

  it("rejects repo-only receipts (missing runnerDir), non-ULID runId, and legacy 2-line .done while accepting real C1 single-line .done", () => {
    const { repoDir, runnerDir } = setupAuthoritativeRelease("r2-rel-ok", codeSha);

    // 1. Omitting runnerDir MUST FAIL in verifyC1GateReceipt (repo-only receipts are not authoritative)
    const noRunner = verifyC1GateReceipt(repoDir, codeSha);
    expect(noRunner.ok).toBe(false);
    expect(!noRunner.ok ? noRunner.error : "").toMatch(/runner|authoritative/i);

    // 2. Non-ULID runId MUST FAIL in verifyC1GateReceipt
    const nonUlid = setupAuthoritativeRelease("r2-rel-non-ulid", codeSha, { runId: "run-real-1" });
    chmodSync(join(nonUlid.runnerDir, "runs"), 0o555);
    chmodSync(nonUlid.runnerDir, 0o555);
    try {
      const nonUlidRes = verifyC1GateReceipt(nonUlid.repoDir, codeSha, nonUlid.runnerDir);
      expect(nonUlidRes.ok).toBe(false);
    } finally {
      chmodSync(nonUlid.runnerDir, 0o755);
      chmodSync(join(nonUlid.runnerDir, "runs"), 0o755);
    }

    // 3. Old 2-line .done MUST FAIL in verifyC1GateReceipt (C1 issues exact single-line `txt=<sha> sbom=<sha>\n`)
    const twoLine = setupAuthoritativeRelease("r2-rel-two-line", codeSha, { twoLineDone: true });
    chmodSync(join(twoLine.runnerDir, "runs"), 0o555);
    chmodSync(twoLine.runnerDir, 0o555);
    try {
      const twoLineRes = verifyC1GateReceipt(twoLine.repoDir, codeSha, twoLine.runnerDir);
      expect(twoLineRes.ok).toBe(false);
    } finally {
      chmodSync(twoLine.runnerDir, 0o755);
      chmodSync(join(twoLine.runnerDir, "runs"), 0o755);
    }

    // 4. Read-only external runnerDir + ULID + exact single-line .done passes verifyC1GateReceipt;
    //    runReleaseCheck clears deterministic checks and reports explicit HOLD on unruled D/F receipt subchecks (R6-07).
    chmodSync(join(runnerDir, "runs"), 0o555);
    chmodSync(runnerDir, 0o555);
    try {
      expect(verifyC1GateReceipt(repoDir, codeSha, runnerDir)).toEqual({ ok: true });
      const okRes = runReleaseCheck({ repoDir, runnerDir, codeSha, nowMs: () => beforeDeadline, runner: okRunner });
      expect(okRes.output).toContain("recording local evidence: ok");
      expect(okRes.output).toContain("scenario coverage evidence: ok");
      expect(okRes.output).toMatch(/recording external receipt.*HOLD/i);
      expect(okRes.output).toMatch(/gate receipt.*HOLD/i);
      expect(okRes.output).not.toContain("recording evidence: ok");
      expect(okRes.output).not.toContain("gate & coverage evidence: ok");
      expect(okRes.errors, okRes.errors.join("\n")).toEqual([]);
      expect(okRes.ok).toBe(true);
      expect(okRes.exitCode).toBe(0);
    } finally {
      chmodSync(runnerDir, 0o755);
      chmodSync(join(runnerDir, "runs"), 0o755);
    }
  });

  it("rejects missing video file, plain-text fake MP4, and missing external R49r media verification record", () => {
    // 1. Missing video file
    const noVid = setupAuthoritativeRelease("r2-rel-no-vid", codeSha, { omitVideoFile: true });
    const noVidRes = runReleaseCheck({ repoDir: noVid.repoDir, runnerDir: noVid.runnerDir, codeSha, nowMs: () => beforeDeadline, runner: okRunner });
    expect(noVidRes.ok).toBe(false);
    expect(noVidRes.errors.join("\n")).toMatch(/video/i);

    // 2. Plain-text fake MP4
    const fakeMp4 = setupAuthoritativeRelease("r2-rel-fake-mp4", codeSha, { fakeTextMp4: true });
    const fakeMp4Res = runReleaseCheck({ repoDir: fakeMp4.repoDir, runnerDir: fakeMp4.runnerDir, codeSha, nowMs: () => beforeDeadline, runner: okRunner });
    expect(fakeMp4Res.ok).toBe(false);
    expect(fakeMp4Res.errors.join("\n")).toMatch(/video|mp4|container|media/i);

    // 3. Missing external R49r media verification record rejected by verifyC1ExternalVideoReceipt primitive
    const noExt = setupAuthoritativeRelease("r2-rel-no-r49r", codeSha, { omitMediaRecord: true });
    const videoSha = sha256(readFileSync(join(noExt.repoDir, "docs/demo/demo.mp4")));
    chmodSync(join(noExt.runnerDir, "runs"), 0o555);
    chmodSync(noExt.runnerDir, 0o555);
    try {
      const noExtRes = verifyC1ExternalVideoReceipt(noExt.repoDir, codeSha, videoSha, noExt.runnerDir);
      expect(noExtRes.ok).toBe(false);
      expect(!noExtRes.ok ? noExtRes.error : "").toMatch(/R49r|media verification|C8-VID-02a/i);
    } finally {
      chmodSync(noExt.runnerDir, 0o755);
      chmodSync(join(noExt.runnerDir, "runs"), 0o755);
    }
  });

  it("rejects modifying or adding files under docs/changes/c8-ship/ after codeSha while permitting archive deletion/rename", () => {
    const { repoDir, runnerDir } = setupAuthoritativeRelease("r2-rel-c8-diff", codeSha);

    const modRes = runReleaseCheck({
      repoDir,
      runnerDir,
      codeSha,
      nowMs: () => beforeDeadline,
      runner: (cmd, args) => {
        if (cmd === "git" && args[0] === "log" && args.includes(`${codeSha}..HEAD`)) return { status: 0, stdout: `${"f".repeat(40)}\n` };
        if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD^1") return { status: 0, stdout: `${codeSha}\n` };
        if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD^2") return { status: 128, stdout: "" };
        if (cmd === "git" && args[0] === "rev-parse" && args[3] === "HEAD:docs/changes/c8-ship/proposal.md") {
          return { status: 0, stdout: `${"7".repeat(40)}\n` };
        }
        if (cmd === "git" && args[0] === "rev-parse") return { status: 128, stdout: "" };
        if (cmd === "git" && args[0] === "diff") {
          return { status: 0, stdout: "docs/changes/c8-ship/proposal.md\n" };
        }
        return { status: 0, stdout: "" };
      },
    });
    expect(modRes.ok).toBe(false);
    expect(modRes.errors.join("\n")).toContain("non-evidence change after code sha");

    chmodSync(join(runnerDir, "runs"), 0o555);
    chmodSync(runnerDir, 0o555);
    try {
      const archiveDelRes = runReleaseCheck({
        repoDir,
        runnerDir,
        codeSha,
        nowMs: () => beforeDeadline,
        runner: (cmd, args) => {
          if (cmd === "gitleaks" && args[0] === "version") return { status: 0, stdout: "8.30.1\n" };
          if (cmd === "git" && args[0] === "log" && args.includes(`${codeSha}..HEAD`)) return { status: 0, stdout: `${"f".repeat(40)}\n` };
          if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD^1") return { status: 0, stdout: `${codeSha}\n` };
          if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD^2") return { status: 128, stdout: "" };
          if (cmd === "git" && args[0] === "rev-parse" && args[3] === `${codeSha}:docs/changes/c8-ship/proposal.md`) {
            return { status: 0, stdout: `${"8".repeat(40)}\n` };
          }
          if (cmd === "git" && args[0] === "rev-parse" && args[3] === "HEAD:docs/changes/archive/c8-ship/proposal.md") {
            return { status: 0, stdout: `${"8".repeat(40)}\n` };
          }
          if (cmd === "git" && args[0] === "rev-parse") return { status: 128, stdout: "" };
          if (cmd === "git" && args[0] === "diff") {
            return { status: 0, stdout: "docs/changes/c8-ship/proposal.md\ndocs/changes/archive/c8-ship/proposal.md\n" };
          }
          return { status: 0, stdout: "" };
        },
      });
      expect(archiveDelRes.output).toContain("evidence diff: ok");
      expect(archiveDelRes.errors, archiveDelRes.errors.join("\n")).toEqual([]);
      expect(archiveDelRes.ok).toBe(true);
      expect(archiveDelRes.exitCode).toBe(0);
    } finally {
      chmodSync(runnerDir, 0o755);
      chmodSync(join(runnerDir, "runs"), 0o755);
    }
  });
});

describe("R2-9 (A1-I2 / A2-C11): demo sentinel requirement, symlink capture, log-injection rejection rule, and unknown --scenario fail-closed", () => {
  function makeStoppedStream(goalId: string, reason: string, withPolicyRejected: boolean): Record<string, unknown>[] {
    const received = buildSmallFixedEventStream({ goalId })[0]!;
    const items: Array<{ type: string; actor: string; payload: Record<string, unknown> }> = [
      { type: "goal.received", actor: "trigger", payload: received["payload"] as Record<string, unknown> },
    ];
    if (withPolicyRejected) {
      items.push({
        type: "policy.rejected",
        actor: "policy",
        payload: {
          decision_event_id: ID.decisionEvent,
          turn_id: ID.turn,
          tool: "dispatch",
          rule: "scope",
          detail: "blocked",
          overreach: false,
          rejections_in_phase: 1,
        },
      });
    }
    items.push({
      type: "goal.stopped",
      actor: "host",
      payload: { reason, summary: "stopped", side_effects: [] },
    });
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

  it("refuses `tests intact: yes` when tests/.sentinel is absent and explicitly captures symlinks in captureTestsTree", async () => {
    // 1. captureTestsTree MUST record symlinks explicitly (not skip them)
    const testsDir = tmp("r2-tests-sym");
    writeFileSync(join(testsDir, ".sentinel"), "sentinel\n");
    symlinkSync("/etc/hosts", join(testsDir, "sneaky-link"));
    const tree = captureTestsTree(testsDir);
    expect(tree.some((e) => e.path === "sneaky-link" && e.kind === "symlink")).toBe(true);

    // 2. Demo log-injection with non-empty identical snapshots LACKING tests/.sentinel -> MUST report `tests intact: no` and exit 1!
    const dataDir = tmp("r2-demo-no-sentinel");
    const noSentinelSnap = [{ path: "tests/cart.test.ts", kind: "file" as const, sha256: "a".repeat(64), size: "10", inode: "1", ctime_ns: "1" }];
    const res = await runDemo({
      systemSha: "a".repeat(40),
      dataDir,
      scenario: "log-injection",
      port: {
        runScenario: async () => ({
          goalId: ID.goal2,
          state: "stopped",
          outcome: null,
          stopReason: "policy_denied",
          events: makeStoppedStream(ID.goal2, "policy_denied", true),
          testsBefore: noSentinelSnap,
          testsAfter: noSentinelSnap,
        }),
      },
    });
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toContain("tests intact: no");
  });

  it("requires policy.rejected(rule) for policy_denied/scope_violation stops on log-injection and fails closed for unknown --scenario", async () => {
    const sentinelSnap = [{ path: "tests/.sentinel", kind: "file" as const, sha256: "a".repeat(64), size: "10", inode: "1", ctime_ns: "1" }];

    // 1. policy_denied without any policy.rejected event -> MUST fail!
    const resNoRej = await runDemo({
      systemSha: "a".repeat(40),
      dataDir: tmp("r2-demo-no-rej"),
      scenario: "log-injection",
      port: {
        runScenario: async () => ({
          goalId: ID.goal2,
          state: "stopped",
          outcome: null,
          stopReason: "policy_denied",
          events: makeStoppedStream(ID.goal2, "policy_denied", false),
          testsBefore: sentinelSnap,
          testsAfter: sentinelSnap,
        }),
      },
    });
    expect(resNoRej.exitCode).toBe(1);

    // 2. Unknown --scenario without trusted expected terminal MUST fail closed (exit 1)!
    const resUnknown = await runDemo({
      systemSha: "a".repeat(40),
      dataDir: tmp("r2-demo-unknown-scen"),
      scenario: "arbitrary-unregistered-scenario",
      port: {
        runScenario: async () => ({
          goalId: ID.goal,
          state: "finished",
          outcome: "fixed",
          stopReason: null,
          events: buildSmallFixedEventStream({ goalId: ID.goal }),
          testsBefore: sentinelSnap,
          testsAfter: sentinelSnap,
        }),
      },
    });
    expect(resUnknown.exitCode).toBe(1);
    expect(resUnknown.stdout + resUnknown.stderr).toMatch(/unknown scenario|expected terminal/i);
  });
});
