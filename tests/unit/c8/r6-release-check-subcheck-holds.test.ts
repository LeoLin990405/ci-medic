// R6-07 (A2-7) Canon TDD reproduction tests:
// - Do NOT execute unruled D-vs-F external video receipt (`reports/external/<D>/C8-VID-02a.txt`) or
//   D-vs-F gate receipt (`GATE PASS <D> complete`) selection rules inside `runReleaseCheck`, and
//   NEVER emit `"recording evidence: ok"` or `"gate & coverage evidence: ok"` before H-18 owner ruling.
// - Report explicit `HOLD` status lines for both unruled receipt subchecks while keeping all deterministic
//   non-held checks (deadline, metadata, .env history, gitleaks, D->F diff, README, trap:check --m9,
//   RECORDING.md + playable MP4 + transcript, scenario-coverage JSON, caller-writable runnerDir guard, M3) active.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { H18_RELEASE_HOLD_ERROR, runReleaseCheck } from "../../../src/control/adapters/cli/release-check.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const REPO_ROOT = process.cwd();
const VALID_ULID = "01JDM900000000000000000001";
const EXT_RUN_ID = "01JDM900000000000000000099";

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function box(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function playableMp4(): Uint8Array {
  const ftyp = box("ftyp", new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 0x02, 0, 0x69, 0x73, 0x6f, 0x6d]));
  const hdlrPayload = new Uint8Array(24);
  hdlrPayload.set([0x76, 0x69, 0x64, 0x65], 8);
  const hdlr = box("hdlr", hdlrPayload);
  const vmhd = box("vmhd", new Uint8Array(12));
  const stszPayload = new Uint8Array(16);
  const stszView = new DataView(stszPayload.buffer);
  stszView.setUint32(8, 1, false);
  stszView.setUint32(12, 32, false);
  const stsz = box("stsz", stszPayload);
  const stbl = box("stbl", stsz);
  const minf = box("minf", concatBytes([vmhd, stbl]));
  const mdia = box("mdia", concatBytes([hdlr, minf]));
  const trak = box("trak", mdia);
  const moov = box("moov", trak);
  const mdat = box("mdat", new Uint8Array(32).fill(0x5a));
  return concatBytes([ftyp, moov, mdat]);
}

function setupReleaseDir(
  name: string,
  codeSha: string,
  opts?: { includeDReceipts?: boolean; fakeMp4?: boolean; omitCoverage?: boolean },
): { repoDir: string; runnerDir: string } {
  const repoDir = tmp(`${name}-repo`);
  const runnerDir = tmp(`${name}-runner`);
  mkdirSync(join(repoDir, "docs/demo"), { recursive: true });
  mkdirSync(join(repoDir, "reports/scenario-coverage"), { recursive: true });
  mkdirSync(join(repoDir, "tests/trap-pack/inbox"), { recursive: true });
  mkdirSync(join(runnerDir, "runs"), { recursive: true });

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
  const videoBytes = opts?.fakeMp4 ? new TextEncoder().encode("not an mp4") : playableMp4();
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

  if (!opts?.omitCoverage) {
    writeFileSync(
      join(repoDir, "reports/scenario-coverage", `${codeSha}.json`),
      JSON.stringify({ sha: codeSha, det_total: 60, passed_exactly_once: true, report_sha256: "d".repeat(64) }),
    );
  }

  if (opts?.includeDReceipts) {
    mkdirSync(join(repoDir, "reports/gate", codeSha), { recursive: true });
    mkdirSync(join(repoDir, "reports/external", codeSha), { recursive: true });
    const extBody = `PASS\n${codeSha}\nC8-VID-02a\nsource: wait\nrecord_sha256: ${videoSha}\n`;
    writeFileSync(join(repoDir, "reports/external", codeSha, "C8-VID-02a.txt"), extBody);
    writeFileSync(join(runnerDir, "runs", `${EXT_RUN_ID}.external.txt`), extBody);
    writeFileSync(join(runnerDir, "runs", `${EXT_RUN_ID}.done`), `${EXT_RUN_ID}\n${sha256(extBody)}\n`);

    const receipt = [
      `gate sha=${codeSha} base=${"b".repeat(40)} run=${VALID_ULID} driver-tree=${"c".repeat(40)} started=2026-11-30T08:00:00.000Z`,
      "test:scenario PASS",
      "exit: 0",
      "scenario-map PASS",
      "exit: 0",
      `GATE PASS ${codeSha} complete`,
      "",
    ].join("\n");
    const sbom = `${JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [] })}\n`;
    writeFileSync(join(repoDir, "reports/gate", codeSha, `${VALID_ULID}.txt`), receipt);
    writeFileSync(join(repoDir, "reports/gate", codeSha, `${VALID_ULID}.sbom.json`), sbom);
    writeFileSync(join(runnerDir, "runs", `${VALID_ULID}.txt`), receipt);
    writeFileSync(join(runnerDir, "runs", `${VALID_ULID}.sbom.json`), sbom);
    writeFileSync(join(runnerDir, "runs", `${VALID_ULID}.done`), `txt=${sha256(receipt)} sbom=${sha256(sbom)}\n`);
  }

  return { repoDir, runnerDir };
}

describe("R6-07 (A2-7): explicit HOLD on unruled D/F external video & gate receipt subchecks in release:check", () => {
  const codeSha = "a".repeat(40);
  const beforeDeadline = Date.parse("2026-11-30T15:00:00.000Z");
  const okRunner = (cmd: string, args: readonly string[]) => {
    if (cmd === "gitleaks" && args[0] === "version") return { status: 0, stdout: "8.30.1\n" };
    if (cmd === "git" && args[0] === "log" && args.includes(`${codeSha}..HEAD`)) return { status: 0, stdout: `${"f".repeat(40)}\n` };
    if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD^1") return { status: 0, stdout: `${codeSha}\n` };
    if (cmd === "git" && args[0] === "rev-parse") return { status: 128, stdout: "" };
    if (cmd === "git" && args[0] === "diff") return { status: 0, stdout: "docs/demo/RECORDING.md\n" };
    return { status: 0, stdout: "" };
  };

  it("never emits 'recording evidence: ok' or 'gate & coverage evidence: ok' and emits explicit HOLD lines for unruled D/F receipt subchecks", () => {
    const { repoDir, runnerDir } = setupReleaseDir("r6-07-with-d-receipts", codeSha, { includeDReceipts: true });
    chmodSync(join(runnerDir, "runs"), 0o555);
    chmodSync(runnerDir, 0o555);
    try {
      const res = runReleaseCheck({ repoDir, runnerDir, codeSha, nowMs: () => beforeDeadline, runner: okRunner });
      expect(res.ok).toBe(true);
      expect(res.exitCode).toBe(0);
      expect(res.errors).toEqual([]);
      expect(res.output).toContain("recording local evidence: ok");
      expect(res.output).toContain("scenario coverage evidence: ok");
      expect(res.output).not.toContain("recording evidence: ok");
      expect(res.output).not.toContain("gate & coverage evidence: ok");
      expect(res.output).toMatch(/recording external receipt.*HOLD/i);
      expect(res.output).toMatch(/gate receipt.*HOLD/i);
    } finally {
      chmodSync(runnerDir, 0o755);
      chmodSync(join(runnerDir, "runs"), 0o755);
    }
  });

  it("does NOT execute unruled D-only external/gate receipt lookup when receipts are absent (A4a F-binding / D9 self-check), reporting HOLD exit 11 instead of exit 1", () => {
    const { repoDir } = setupReleaseDir("r6-07-no-d-receipts", codeSha, { includeDReceipts: false });
    const res = runReleaseCheck({ repoDir, codeSha, nowMs: () => beforeDeadline, runner: okRunner });
    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.errors).toEqual([]);
    expect(res.output).toContain("recording local evidence: ok");
    expect(res.output).toContain("scenario coverage evidence: ok");
    expect(res.output).toMatch(/recording external receipt.*HOLD/i);
    expect(res.output).toMatch(/gate receipt.*HOLD/i);
  });

  it("still fails with exit 1 on deterministic local recording, scenario coverage, or caller-writable --runner-dir violations", () => {
    const fakeMp4Fx = setupReleaseDir("r6-07-fake-mp4", codeSha, { fakeMp4: true });
    const fakeMp4Res = runReleaseCheck({ repoDir: fakeMp4Fx.repoDir, codeSha, nowMs: () => beforeDeadline, runner: okRunner });
    expect(fakeMp4Res.exitCode).toBe(1);
    expect(fakeMp4Res.errors.join("\n")).toMatch(/video|mp4|mdat|stsz/i);

    const noCovFx = setupReleaseDir("r6-07-no-cov", codeSha, { omitCoverage: true });
    const noCovRes = runReleaseCheck({ repoDir: noCovFx.repoDir, codeSha, nowMs: () => beforeDeadline, runner: okRunner });
    expect(noCovRes.exitCode).toBe(1);
    expect(noCovRes.errors.join("\n")).toContain(`no scenario coverage evidence for ${codeSha}`);

    const writableRunnerFx = setupReleaseDir("r6-07-writable-runner", codeSha, { includeDReceipts: false });
    const writableRes = runReleaseCheck({
      repoDir: writableRunnerFx.repoDir,
      runnerDir: writableRunnerFx.runnerDir,
      codeSha,
      nowMs: () => beforeDeadline,
      runner: okRunner,
    });
    expect(writableRes.exitCode).toBe(1);
    expect(writableRes.errors.join("\n")).toMatch(/writable|caller|PM-isolated/i);
  });
});
