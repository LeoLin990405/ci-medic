// R3-9 (A1-C9 / A1-C10 / A2-C8 / A2-C10) & R3-10 (A1-Imp2) Canon TDD reproduction tests:
// - Remove `--media-record` self-signed JSON bypass; reject 24-byte ftyp-only MP4 stub; require real video track markers
//   AND authoritative C1 runner-signed external receipt (`reports/external/<D>/C8-VID-02a.txt` + `<runner>/runs/<id>.external.txt` + `.done`).
// - Tighten `assertAllowedCommand` to ONLY the 6 spec-approved commands with locked read-only args (remove `git diff --name-status`,
//   reject `gitleaks --report-path/--config`, `git -c`, remote URLs).
// - Enforce single non-merge evidence commit `D -> F` (`git log --format=%H D..HEAD` === 1 commit, `HEAD^1 === D`, `HEAD^2` absent)
//   and reject moving `docs/changes/c8-ship/*` to arbitrary evidence directories (only deletion or exact blob under `docs/changes/archive/`).
// - Verify `Dockerfile` copies `migrations/` and `fixtures/` (preserving `TRUSTED.lock`) while keeping all C8-IMG-01a invariants.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertAllowedCommand,
  ForbiddenReleaseActionError,
  H18_RELEASE_HOLD_ERROR,
  runReleaseCheck,
  verifyC1ExternalVideoReceipt,
} from "../../../src/control/adapters/cli/release-check.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

const VALID_ULID = "01JDM900000000000000000001";
const EXT_RUN_ID = "01JDM900000000000000000002";

/** 24-byte ftyp-only stub (NO moov/trak/vide video stream — MUST be rejected!). */
function ftypOnlyStubMp4(): Uint8Array {
  return new Uint8Array([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d,
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d,
    0x6d, 0x70, 0x34, 0x31,
  ]);
}

/** Build a minimal well-formed ISO-BMFF MP4 box hierarchy with ftyp + moov(trak(mdia(hdlr=vide, minf(vmhd)))). */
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

function validVideoTrackMp4(): Uint8Array {
  const enc = new TextEncoder();
  const ftyp = mp4Box("ftyp", concatBytes(enc.encode("isom"), new Uint8Array([0, 0, 2, 0]), enc.encode("isommp41")));
  // hdlr box payload: version/flags(4) + pre_defined(4) + handler_type("vide")(4) + reserved(12) + name(1)
  const hdlrPayload = new Uint8Array(25);
  hdlrPayload.set(enc.encode("vide"), 8);
  const hdlr = mp4Box("hdlr", hdlrPayload);
  const vmhd = mp4Box("vmhd", new Uint8Array(12));
  const stszPayload = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 16, 0, 0, 0, 1]);
  const stbl = mp4Box("stbl", mp4Box("stsz", stszPayload));
  const minf = mp4Box("minf", concatBytes(vmhd, stbl));
  const mdia = mp4Box("mdia", concatBytes(hdlr, minf));
  const trak = mp4Box("trak", mdia);
  const moov = mp4Box("moov", trak);
  const mdat = mp4Box("mdat", new Uint8Array(16).fill(0x2a));
  return concatBytes(ftyp, moov, mdat);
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

function setupReleaseFixture(
  name: string,
  codeSha: string,
  opts?: {
    videoBytes?: Uint8Array;
    writeC1ExternalReceipt?: boolean;
    writeLegacySelfSignedJson?: boolean;
    tamperExternalDone?: boolean;
  },
) {
  const repoDir = tmp(`${name}-repo`);
  const runnerDir = tmp(`${name}-runner`);
  mkdirSync(join(repoDir, "docs/demo"), { recursive: true });
  mkdirSync(join(repoDir, "reports/gate", codeSha), { recursive: true });
  mkdirSync(join(repoDir, "reports/external", codeSha), { recursive: true });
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
  const videoBytes = opts?.videoBytes ?? validVideoTrackMp4();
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

  if (opts?.writeLegacySelfSignedJson) {
    writeFileSync(
      join(runnerDir, "external", `C8-VID-02a-${codeSha}.json`),
      JSON.stringify({
        scenario: "C8-VID-02a",
        sha: codeSha,
        video_sha256: videoSha,
        transcript_sha256: transcriptSha,
        duration_s: 120,
        has_video_stream: true,
        verdict: "pass",
      }),
    );
  }

  if (opts?.writeC1ExternalReceipt) {
    const extBody = `PASS\n${codeSha}\nC8-VID-02a\nsource: wait\nrecord_sha256: ${videoSha}\n`;
    writeFileSync(join(repoDir, "reports/external", codeSha, "C8-VID-02a.txt"), extBody);
    writeFileSync(join(runnerDir, "runs", `${EXT_RUN_ID}.external.txt`), extBody);
    const doneHash = opts.tamperExternalDone ? "0".repeat(64) : sha256(extBody);
    writeFileSync(join(runnerDir, "runs", `${EXT_RUN_ID}.done`), `${EXT_RUN_ID}\n${doneHash}\n`);
  }

  const receipt = makeGateReceipt(codeSha, VALID_ULID);
  const sbom = `${JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [] })}\n`;
  writeFileSync(join(repoDir, "reports/gate", codeSha, `${VALID_ULID}.txt`), receipt);
  writeFileSync(join(repoDir, "reports/gate", codeSha, `${VALID_ULID}.sbom.json`), sbom);
  writeFileSync(join(runnerDir, "runs", `${VALID_ULID}.txt`), receipt);
  writeFileSync(join(runnerDir, "runs", `${VALID_ULID}.sbom.json`), sbom);
  writeFileSync(join(runnerDir, "runs", `${VALID_ULID}.done`), `txt=${sha256(receipt)} sbom=${sha256(sbom)}\n`);

  writeFileSync(
    join(repoDir, "reports/scenario-coverage", `${codeSha}.json`),
    JSON.stringify({ sha: codeSha, det_total: 60, passed_exactly_once: true, report_sha256: "d".repeat(64) }),
  );
  return { repoDir, runnerDir };
}

function makeSingleCommitRunner(
  codeSha: string,
  diffPaths: string[],
  opts?: {
    commitsAfterD?: string[];
    headParent1?: string;
    headParent2?: string | null;
    blobs?: Record<string, string | null>;
  },
) {
  const fSha = "f".repeat(40);
  const commits = opts?.commitsAfterD ?? [fSha];
  const p1 = opts?.headParent1 ?? codeSha;
  const p2 = opts?.headParent2 ?? null;
  const blobs = opts?.blobs ?? {};
  return (cmd: string, args: readonly string[]) => {
    if (cmd === "gitleaks" && args[0] === "version") return { status: 0, stdout: "8.30.1\n" };
    if (cmd === "git" && args[0] === "log" && args.includes(`${codeSha}..HEAD`)) {
      return { status: 0, stdout: commits.length > 0 ? `${commits.join("\n")}\n` : "" };
    }
    if (cmd === "git" && args[0] === "rev-parse") {
      if (args[1] === "HEAD^1") return { status: 0, stdout: `${p1}\n` };
      if (args[1] === "HEAD^2") {
        return p2 ? { status: 0, stdout: `${p2}\n` } : { status: 128, stdout: "", stderr: "fatal: needed a single revision" };
      }
      if (args[1] === "--verify" && args[2] === "--quiet" && args[3]) {
        const key = args[3];
        const hit = blobs[key];
        if (typeof hit === "string") return { status: 0, stdout: `${hit}\n` };
        return { status: 128, stdout: "" };
      }
    }
    if (cmd === "git" && args[0] === "diff") {
      return { status: 0, stdout: diffPaths.length > 0 ? `${diffPaths.join("\n")}\n` : "" };
    }
    return { status: 0, stdout: "" };
  };
}

describe("R3-9 (A1-C9 / A2-C8): remove --media-record self-signed JSON bypass, reject 24-byte ftyp stub, verify C1 external.mjs receipt", () => {
  const codeSha = "a".repeat(40);
  const beforeDeadline = Date.parse("2026-11-30T15:00:00.000Z");

  it("rejects self-signed external JSON, rejects 24-byte ftyp-only MP4 stub, and requires C1 runner-signed external receipt + .done", () => {
    const runner = makeSingleCommitRunner(codeSha, ["docs/demo/RECORDING.md"]);

    // 1. Legacy self-signed external JSON (no C1 external receipt) MUST FAIL in verifyC1ExternalVideoReceipt!
    const legacy = setupReleaseFixture("r3-9-legacy-json", codeSha, {
      videoBytes: validVideoTrackMp4(),
      writeLegacySelfSignedJson: true,
      writeC1ExternalReceipt: false,
    });
    const legacySha = sha256(validVideoTrackMp4());
    chmodSync(join(legacy.runnerDir, "runs"), 0o555);
    chmodSync(legacy.runnerDir, 0o555);
    try {
      const resLegacy = verifyC1ExternalVideoReceipt(legacy.repoDir, codeSha, legacySha, legacy.runnerDir);
      expect(resLegacy.ok).toBe(false);
      expect(!resLegacy.ok ? resLegacy.error : "").toMatch(/R49r|external|C8-VID-02a/i);
    } finally {
      chmodSync(legacy.runnerDir, 0o755);
      chmodSync(join(legacy.runnerDir, "runs"), 0o755);
    }

    // 2. 24-byte ftyp-only stub MP4 MUST FAIL deterministic container check in runReleaseCheck!
    const stub = setupReleaseFixture("r3-9-ftyp-stub", codeSha, {
      videoBytes: ftypOnlyStubMp4(),
      writeC1ExternalReceipt: true,
    });
    const resStub = runReleaseCheck({ repoDir: stub.repoDir, runnerDir: stub.runnerDir, codeSha, nowMs: () => beforeDeadline, runner });
    expect(resStub.ok).toBe(false);
    expect(resStub.errors.join("\n")).toMatch(/video|track|stream|container/i);

    // 3. Tampered runner `<id>.done` for external receipt MUST FAIL in verifyC1ExternalVideoReceipt!
    const badDone = setupReleaseFixture("r3-9-bad-ext-done", codeSha, {
      videoBytes: validVideoTrackMp4(),
      writeC1ExternalReceipt: true,
      tamperExternalDone: true,
    });
    chmodSync(join(badDone.runnerDir, "runs"), 0o555);
    chmodSync(badDone.runnerDir, 0o555);
    try {
      const resBadDone = verifyC1ExternalVideoReceipt(badDone.repoDir, codeSha, legacySha, badDone.runnerDir);
      expect(resBadDone.ok).toBe(false);
    } finally {
      chmodSync(badDone.runnerDir, 0o755);
      chmodSync(join(badDone.runnerDir, "runs"), 0o755);
    }

    // 4. Playable-structure MP4 + read-only runner dir + C1 external receipt passes verifyC1ExternalVideoReceipt;
    //    runReleaseCheck clears deterministic checks and reports explicit HOLD on unruled D/F receipt subchecks (R6-07).
    const okFx = setupReleaseFixture("r3-9-c1-ext-ok", codeSha, {
      videoBytes: validVideoTrackMp4(),
      writeC1ExternalReceipt: true,
    });
    chmodSync(join(okFx.runnerDir, "runs"), 0o555);
    chmodSync(okFx.runnerDir, 0o555);
    try {
      expect(verifyC1ExternalVideoReceipt(okFx.repoDir, codeSha, legacySha, okFx.runnerDir)).toEqual({ ok: true });
      const resOk = runReleaseCheck({ repoDir: okFx.repoDir, runnerDir: okFx.runnerDir, codeSha, nowMs: () => beforeDeadline, runner });
      expect(resOk.output).toContain("recording local evidence: ok");
      expect(resOk.output).toContain("scenario coverage evidence: ok");
      expect(resOk.output).toMatch(/recording external receipt.*HOLD/i);
      expect(resOk.output).toMatch(/gate receipt.*HOLD/i);
      expect(resOk.output).not.toContain("recording evidence: ok");
      expect(resOk.output).not.toContain("gate & coverage evidence: ok");
      expect(resOk.errors, resOk.errors.join("\n")).toEqual([]);
      expect(resOk.ok).toBe(true);
      expect(resOk.exitCode).toBe(0);
    } finally {
      chmodSync(okFx.runnerDir, 0o755);
      chmodSync(join(okFx.runnerDir, "runs"), 0o755);
    }

    // 5. scripts/release-check.mjs must no longer accept or document `--media-record` bypass!
    const cliWrapper = readFileSync(join(REPO_ROOT, "scripts/release-check.mjs"), "utf8");
    expect(cliWrapper).not.toContain("--media-record");
  });
});

describe("R3-9 (A1-C10 / A2-C10): strict 6-command read-only whitelist, single non-merge D->F commit, and archive-only c8-ship verification", () => {
  const codeSha = "a".repeat(40);
  const beforeDeadline = Date.parse("2026-11-30T15:00:00.000Z");

  it("rejects git diff --name-status, gitleaks write/config flags, git -c, and remote URLs in assertAllowedCommand", () => {
    expect(() => assertAllowedCommand("git", ["diff", "--name-status", `${codeSha}..HEAD`])).toThrow(ForbiddenReleaseActionError);
    expect(() => assertAllowedCommand("gitleaks", ["detect", "--report-path", "/tmp/out.json"])).toThrow(ForbiddenReleaseActionError);
    expect(() => assertAllowedCommand("gitleaks", ["detect", "--config", "/tmp/evil.toml"])).toThrow(ForbiddenReleaseActionError);
    expect(() => assertAllowedCommand("git", ["-c", "core.fsmonitor=evil", "log"])).toThrow(ForbiddenReleaseActionError);
    expect(() => assertAllowedCommand("git", ["log", "https://example.com/repo.git"])).toThrow(ForbiddenReleaseActionError);

    // Locked spec-approved read-only invocations MUST be allowed:
    expect(() => assertAllowedCommand("git", ["diff", "--name-only", `${codeSha}..HEAD`])).not.toThrow();
    expect(() => assertAllowedCommand("git", ["log", "--format=%H", `${codeSha}..HEAD`])).not.toThrow();
    expect(() => assertAllowedCommand("git", ["log", "--all", "--format=%H", "--", ".env"])).not.toThrow();
    expect(() => assertAllowedCommand("git", ["check-ignore", "-q", ".env"])).not.toThrow();
    expect(() => assertAllowedCommand("git", ["rev-parse", "HEAD^1"])).not.toThrow();
    expect(() => assertAllowedCommand("gitleaks", ["detect", "--no-banner"])).not.toThrow();
  });

  it("rejects multi-commit D..HEAD, merge commit F, and moving docs/changes/c8-ship/* to a non-archive evidence dir", () => {
    const fx = setupReleaseFixture("r3-9-d-to-f", codeSha, {
      videoBytes: validVideoTrackMp4(),
      writeC1ExternalReceipt: true,
    });

    // 1. Two commits after D -> MUST FAIL!
    const multiRes = runReleaseCheck({
      repoDir: fx.repoDir,
      runnerDir: fx.runnerDir,
      codeSha,
      nowMs: () => beforeDeadline,
      runner: makeSingleCommitRunner(codeSha, ["docs/demo/RECORDING.md"], {
        commitsAfterD: ["1".repeat(40), "2".repeat(40)],
      }),
    });
    expect(multiRes.ok).toBe(false);
    expect(multiRes.errors.join("\n")).toMatch(/single.*evidence commit|commit/i);

    // 2. Merge commit (HEAD^2 exists) -> MUST FAIL!
    const mergeRes = runReleaseCheck({
      repoDir: fx.repoDir,
      runnerDir: fx.runnerDir,
      codeSha,
      nowMs: () => beforeDeadline,
      runner: makeSingleCommitRunner(codeSha, ["docs/demo/RECORDING.md"], {
        headParent2: "9".repeat(40),
      }),
    });
    expect(mergeRes.ok).toBe(false);
    expect(mergeRes.errors.join("\n")).toMatch(/merge/i);

    // 3. Moving docs/changes/c8-ship/proposal.md into reports/proposal.md (NOT docs/changes/archive/!) -> MUST FAIL!
    const blobOid = "5".repeat(40);
    const badMoveRes = runReleaseCheck({
      repoDir: fx.repoDir,
      runnerDir: fx.runnerDir,
      codeSha,
      nowMs: () => beforeDeadline,
      runner: makeSingleCommitRunner(
        codeSha,
        ["docs/changes/c8-ship/proposal.md", "reports/proposal.md"],
        {
          blobs: {
            [`${codeSha}:docs/changes/c8-ship/proposal.md`]: blobOid,
            "HEAD:docs/changes/c8-ship/proposal.md": null,
            "HEAD:reports/proposal.md": blobOid,
          },
        },
      ),
    });
    expect(badMoveRes.ok).toBe(false);
    expect(badMoveRes.errors.join("\n")).toMatch(/archive|non-evidence/i);

    // 4. Exact archive move docs/changes/c8-ship/proposal.md -> docs/changes/archive/c8-ship/proposal.md passes archive check (only H-18 stopwait remains).
    chmodSync(join(fx.runnerDir, "runs"), 0o555);
    chmodSync(fx.runnerDir, 0o555);
    try {
      const goodArchiveRes = runReleaseCheck({
        repoDir: fx.repoDir,
        runnerDir: fx.runnerDir,
        codeSha,
        nowMs: () => beforeDeadline,
        runner: makeSingleCommitRunner(
          codeSha,
          ["docs/changes/c8-ship/proposal.md", "docs/changes/archive/c8-ship/proposal.md"],
          {
            blobs: {
              [`${codeSha}:docs/changes/c8-ship/proposal.md`]: blobOid,
              "HEAD:docs/changes/c8-ship/proposal.md": null,
              "HEAD:docs/changes/archive/c8-ship/proposal.md": blobOid,
            },
          },
        ),
      });
      expect(goodArchiveRes.output).toContain("evidence diff: ok");
      expect(goodArchiveRes.errors, goodArchiveRes.errors.join("\n")).toEqual([]);
      expect(goodArchiveRes.ok).toBe(true);
      expect(goodArchiveRes.exitCode).toBe(0);
    } finally {
      chmodSync(fx.runnerDir, 0o755);
      chmodSync(join(fx.runnerDir, "runs"), 0o755);
    }
  });
});

describe("R3-10 (A1-Imp2): Dockerfile copies migrations/ and fixtures/ while preserving all C8-IMG-01a invariants", () => {
  it("copies migrations and fixtures into the runtime image alongside src, contracts, and scripts", () => {
    const dockerfile = readFileSync(join(REPO_ROOT, "Dockerfile"), "utf8");
    expect(dockerfile).toMatch(/^FROM\s+\S+@sha256:[0-9a-f]{64}/m);
    expect(dockerfile).toMatch(/^COPY\s+migrations\s+\.\/migrations/m);
    expect(dockerfile).toMatch(/^COPY\s+fixtures\s+\.\/fixtures/m);
    expect(dockerfile).toMatch(/^USER\s+10001\b/m);
    expect(dockerfile).toContain("npm ci --omit=dev --ignore-scripts");
    expect(dockerfile).toContain("chmod 0700 /app/data/blobs");
  });
});
