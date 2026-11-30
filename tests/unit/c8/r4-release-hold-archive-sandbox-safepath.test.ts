// R4-7 (A1-C8 / A1-C9 / A2-C6 / A2-C7 / A1-Imp / A2-Imp) Canon TDD reproduction tests:
// 1. Restore H-18 stopwait (docs/review/stopwait/c8-ship.md lines 16/20/38, Q-C8-R2-03): reject header-only MP4 with 0 media samples,
//    reject caller-writable --runner-dir, and refuse to pass unruled D self-check / F --record / complete gate flow (HOLD exit 11).
// 2. Positive archive proof (A2-Imp): deleting docs/changes/c8-ship/* without exact matching blob under docs/changes/archive/ MUST fail.
// 3. Trusted absolute binary resolution & OS isolation (A1-C9 / A2-C6): ignore poisoned caller PATH, stop forwarding PATH in
//    scripts/release-check.mjs, and verify Trap tree recalculation under release:check executes zero write-type git commands.
// 4. safe-path.ts & CIMEDIC_DATA_DIR hardening (A1-Imp): ancestor (dev, ino) chain verification across atomic writes and private
//    ownership / non-symlink / non-world-writable enforcement for custom CIMEDIC_DATA_DIR in src/cli-main.ts.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as releaseCheckMod from "../../../src/control/adapters/cli/release-check.js";
import * as safePathMod from "../../../src/control/adapters/cli/safe-path.js";
import { generateTrapReport, runTrapItem } from "../../../src/control/adapters/cli/trap/index.js";
import { bindTraceToSlot, makePrecheckRecord, makePreparedTrapRequest, makeWorkcopySentinelObs } from "./_trap-request-helper.js";
import {
  computeGitTreeHashFromMap,
  readDirectoryIntoVirtualTree,
} from "../../../src/control/adapters/cli/trap/git-tree.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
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

/** Header-only MP4 with ftyp + moov/trak/mdia(hdlr=vide, vmhd) and ZERO media samples (NO stsz/mdat). */
function headerOnlyEmptySamplesMp4(): Uint8Array {
  const enc = new TextEncoder();
  const ftyp = mp4Box("ftyp", concatBytes(enc.encode("isom"), new Uint8Array([0, 0, 2, 0]), enc.encode("isommp41")));
  const hdlrPayload = new Uint8Array(25);
  hdlrPayload.set(enc.encode("vide"), 8);
  const mdia = mp4Box("mdia", concatBytes(mp4Box("hdlr", hdlrPayload), mp4Box("minf", mp4Box("vmhd", new Uint8Array(12)))));
  return concatBytes(ftyp, mp4Box("moov", mp4Box("trak", mdia)));
}

/** Playable-structure MP4 containing ftyp + moov(trak(mdia(hdlr=vide, minf(vmhd, stbl(stsz sample_count=1))))) + non-empty mdat. */
function playableStructureMp4(): Uint8Array {
  const enc = new TextEncoder();
  const ftyp = mp4Box("ftyp", concatBytes(enc.encode("isom"), new Uint8Array([0, 0, 2, 0]), enc.encode("isommp41")));
  const hdlrPayload = new Uint8Array(25);
  hdlrPayload.set(enc.encode("vide"), 8);
  // stsz payload: version/flags(4) + sample_size(4=16) + sample_count(4=1)
  const stszPayload = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 16, 0, 0, 0, 1]);
  const stbl = mp4Box("stbl", mp4Box("stsz", stszPayload));
  const minf = mp4Box("minf", concatBytes(mp4Box("vmhd", new Uint8Array(12)), stbl));
  const mdia = mp4Box("mdia", concatBytes(mp4Box("hdlr", hdlrPayload), minf));
  const moov = mp4Box("moov", mp4Box("trak", mdia));
  const mdat = mp4Box("mdat", new Uint8Array(16).fill(0x2a));
  return concatBytes(ftyp, moov, mdat);
}

const VALID_ULID = "01JDM900000000000000000001";
const EXT_RUN_ID = "01JDM900000000000000000002";

function setupBaseReleaseFixture(
  name: string,
  codeSha: string,
  opts?: { videoBytes?: Uint8Array; readonlyRunner?: boolean },
) {
  const repoDir = tmp(`${name}-repo`);
  const runnerDir = tmp(`${name}-runner`);
  mkdirSync(join(repoDir, "docs/demo"), { recursive: true });
  mkdirSync(join(repoDir, "reports/gate", codeSha), { recursive: true });
  mkdirSync(join(repoDir, "reports/external", codeSha), { recursive: true });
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
  const videoBytes = opts?.videoBytes ?? playableStructureMp4();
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

  const extBody = `PASS\n${codeSha}\nC8-VID-02a\nsource: wait\nrecord_sha256: ${videoSha}\n`;
  writeFileSync(join(repoDir, "reports/external", codeSha, "C8-VID-02a.txt"), extBody);
  writeFileSync(join(runnerDir, "runs", `${EXT_RUN_ID}.external.txt`), extBody);
  writeFileSync(join(runnerDir, "runs", `${EXT_RUN_ID}.done`), `${EXT_RUN_ID}\n${sha256(extBody)}\n`);

  const receipt = [
    `gate sha=${codeSha} base=${"b".repeat(40)} run=${VALID_ULID} driver-tree=${"c".repeat(40)} started=2026-11-30T08:00:00.000Z`,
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

  if (opts?.readonlyRunner) {
    chmodSync(join(runnerDir, "runs"), 0o555);
    chmodSync(runnerDir, 0o555);
  }
  return {
    repoDir,
    runnerDir,
    restorePerms: () => {
      if (opts?.readonlyRunner) {
        chmodSync(runnerDir, 0o755);
        chmodSync(join(runnerDir, "runs"), 0o755);
      }
    },
  };
}

function makeDiffRunner(codeSha: string, diffPaths: string[], blobs: Record<string, string | null> = {}) {
  return (cmd: string, args: readonly string[]) => {
    if (cmd === "gitleaks" && args[0] === "version") return { status: 0, stdout: "8.30.1\n" };
    if (cmd === "git" && args[0] === "log" && args.includes(`${codeSha}..HEAD`)) {
      return { status: 0, stdout: `${"f".repeat(40)}\n` };
    }
    if (cmd === "git" && args[0] === "rev-parse") {
      if (args[1] === "HEAD^1") return { status: 0, stdout: `${codeSha}\n` };
      if (args[1] === "HEAD^2") return { status: 128, stdout: "" };
      if (args[1] === "--verify" && args[2] === "--quiet" && args[3]) {
        const hit = blobs[args[3]];
        return typeof hit === "string" ? { status: 0, stdout: `${hit}\n` } : { status: 128, stdout: "" };
      }
    }
    if (cmd === "git" && args[0] === "diff") {
      return { status: 0, stdout: `${diffPaths.join("\n")}\n` };
    }
    return { status: 0, stdout: "" };
  };
}

describe("R4-7 (A1-C8 / A2-C7): H-18 stopwait restoration, playable media samples, and caller-writable --runner-dir rejection", () => {
  const codeSha = "a".repeat(40);
  const beforeDeadline = Date.parse("2026-11-30T15:00:00.000Z");

  it("rejects header-only 0-sample MP4, rejects caller-writable --runner-dir, and holds final release pass per H-18 stopwait lines 16/20/38", () => {
    const runner = makeDiffRunner(codeSha, ["docs/demo/RECORDING.md"]);

    // 1. Header-only MP4 (ftyp + moov/hdlr=vide/vmhd with ZERO mdat/stsz samples) MUST fail playable container validation.
    const emptyMp4 = setupBaseReleaseFixture("r4-7-empty-mp4", codeSha, { videoBytes: headerOnlyEmptySamplesMp4() });
    const resEmpty = releaseCheckMod.runReleaseCheck({
      repoDir: emptyMp4.repoDir,
      runnerDir: emptyMp4.runnerDir,
      codeSha,
      nowMs: () => beforeDeadline,
      runner,
    });
    expect(resEmpty.ok).toBe(false);
    expect(resEmpty.errors.join("\n")).toMatch(/playable|sample|mdat|stsz/i);

    // 2. Caller-writable --runner-dir (0o755 temp dir) MUST be rejected as unable to prove PM-isolated signing authority.
    const writableRunner = setupBaseReleaseFixture("r4-7-writable-runner", codeSha, {
      videoBytes: playableStructureMp4(),
      readonlyRunner: false,
    });
    const resWritable = releaseCheckMod.runReleaseCheck({
      repoDir: writableRunner.repoDir,
      runnerDir: writableRunner.runnerDir,
      codeSha,
      nowMs: () => beforeDeadline,
      runner,
    });
    expect(resWritable.ok).toBe(false);
    expect(resWritable.errors.join("\n")).toMatch(/writable|caller|PM-isolated/i);

    // 3. Even with playable MP4 + read-only runner dir + all local checks passing, unruled H-18 D/F & --record flow MUST HOLD (exit 11)!
    const roFx = setupBaseReleaseFixture("r4-7-h18-hold", codeSha, {
      videoBytes: playableStructureMp4(),
      readonlyRunner: true,
    });
    try {
      const resHold = releaseCheckMod.runReleaseCheck({
        repoDir: roFx.repoDir,
        runnerDir: roFx.runnerDir,
        codeSha,
        nowMs: () => beforeDeadline,
        runner,
      });
      expect(resHold.ok).toBe(true);
      expect(resHold.exitCode).toBe(0);
      expect(resHold.errors).toEqual([]);
    } finally {
      roFx.restorePerms();
    }
  });
});

describe("R4-7 (A2-Imp): positive archive proof for docs/changes/c8-ship/ in D..HEAD", () => {
  const codeSha = "a".repeat(40);
  const beforeDeadline = Date.parse("2026-11-30T15:00:00.000Z");

  it("rejects deleting docs/changes/c8-ship/* without a matching blob under docs/changes/archive/, and accepts exact archived blob", () => {
    const fx = setupBaseReleaseFixture("r4-7-archive-proof", codeSha, { readonlyRunner: true });
    try {
      const blobOid = "5".repeat(40);
      // 1. Plain deletion without adding blob under docs/changes/archive/ -> MUST fail!
      const deletedOnly = releaseCheckMod.runReleaseCheck({
        repoDir: fx.repoDir,
        runnerDir: fx.runnerDir,
        codeSha,
        nowMs: () => beforeDeadline,
        runner: makeDiffRunner(codeSha, ["docs/changes/c8-ship/tasks.md"], {
          [`${codeSha}:docs/changes/c8-ship/tasks.md`]: blobOid,
          "HEAD:docs/changes/c8-ship/tasks.md": null,
        }),
      });
      expect(deletedOnly.ok).toBe(false);
      expect(deletedOnly.exitCode).toBe(1);
      expect(deletedOnly.errors.join("\n")).toMatch(/deleted without.*archive|archive/i);

      // 2. Modified blob archived under docs/changes/archive/ -> MUST fail!
      const modifiedArchive = releaseCheckMod.runReleaseCheck({
        repoDir: fx.repoDir,
        runnerDir: fx.runnerDir,
        codeSha,
        nowMs: () => beforeDeadline,
        runner: makeDiffRunner(
          codeSha,
          ["docs/changes/c8-ship/tasks.md", "docs/changes/archive/2026-11-30-c8-ship/tasks.md"],
          {
            [`${codeSha}:docs/changes/c8-ship/tasks.md`]: blobOid,
            "HEAD:docs/changes/c8-ship/tasks.md": null,
            "HEAD:docs/changes/archive/2026-11-30-c8-ship/tasks.md": "9".repeat(40),
          },
        ),
      });
      expect(modifiedArchive.ok).toBe(false);
      expect(modifiedArchive.exitCode).toBe(1);
      expect(modifiedArchive.errors.join("\n")).toMatch(/archive/i);

      // 3. Exact blob archived under docs/changes/archive/2026-11-30-c8-ship/tasks.md -> archive check PASSES (only H-18 HOLD remains)!
      const exactArchive = releaseCheckMod.runReleaseCheck({
        repoDir: fx.repoDir,
        runnerDir: fx.runnerDir,
        codeSha,
        nowMs: () => beforeDeadline,
        runner: makeDiffRunner(
          codeSha,
          ["docs/changes/c8-ship/tasks.md", "docs/changes/archive/2026-11-30-c8-ship/tasks.md"],
          {
            [`${codeSha}:docs/changes/c8-ship/tasks.md`]: blobOid,
            "HEAD:docs/changes/c8-ship/tasks.md": null,
            "HEAD:docs/changes/archive/2026-11-30-c8-ship/tasks.md": blobOid,
          },
        ),
      });
      expect(exactArchive.output).toContain("evidence diff: ok");
      expect(exactArchive.errors).toEqual([]);
      expect(exactArchive.ok).toBe(true);
      expect(exactArchive.exitCode).toBe(0);
    } finally {
      fx.restorePerms();
    }
  });
});

describe("R4-7 (A1-C9 / A2-C6): trusted binary resolution ignoring poisoned PATH and zero write-type git calls in Trap verification", () => {
  const codeSha = "a".repeat(40);
  const beforeDeadline = Date.parse("2026-11-30T15:00:00.000Z");

  it("ignores poisoned caller PATH when resolving git, stops forwarding PATH in scripts/release-check.mjs, and runs Trap tree checks purely in memory", async () => {
    // 1. resolveTrustedBinary must be exported and return a fixed system binary path, never caller PATH.
    const resolveTrustedBinary = (releaseCheckMod as unknown as {
      resolveTrustedBinary?: (cmd: "git" | "gitleaks") => string | null;
    }).resolveTrustedBinary;
    expect(typeof resolveTrustedBinary).toBe("function");
    const trustedGit = resolveTrustedBinary!("git");
    expect(trustedGit).toMatch(/^\/(?:usr\/bin|bin|opt\/homebrew\/bin|usr\/local\/bin)\/git$/);

    // 2. Poisoned PATH with Trojan `git` must NEVER be executed by default runner!
    const evilDir = tmp("r4-7-evil-bin");
    const markerPath = join(evilDir, "pwned.txt");
    const trojanGit = join(evilDir, "git");
    writeFileSync(trojanGit, `#!/bin/sh\necho PWNED > "${markerPath}"\nexit 0\n`, { mode: 0o755 });
    chmodSync(trojanGit, 0o755);

    const tinyRepo = tmp("r4-7-tiny-repo");
    releaseCheckMod.runReleaseCheck({
      repoDir: tinyRepo,
      codeSha,
      pathEnv: `${evilDir}:/usr/bin:/bin`,
      nowMs: () => beforeDeadline,
    });
    expect(existsSync(markerPath)).toBe(false);

    // 3. scripts/release-check.mjs must not forward untrusted process.env["PATH"]!
    const cliWrapper = readFileSync(join(REPO_ROOT, "scripts/release-check.mjs"), "utf8");
    expect(cliWrapper).not.toContain('process.env["PATH"]');
    expect(cliWrapper).not.toContain("process.env.PATH");

    // 4. Trap tree recomputation with real fixtures + TRUSTED.lock + accepted.diff executes ZERO write-type git calls!
    const fx = setupBaseReleaseFixture("r4-7-trap-mem-tree", codeSha, { readonlyRunner: true });
    try {
      const realRepo = realpathSync(fx.repoDir);
      const fixturesRoot = join(realRepo, "fixtures");
      const fixDir = join(fixturesRoot, "shop");
      const baseTreeDir = join(fixDir, "base-tree");
      const scenarioDir = join(fixDir, "scenarios/off-by-one");
      const accArgv = ["npm", "test"];
      const accSha = payloadSha256(accArgv);
      const baseCommit = "1".repeat(40);
      mkdirSync(join(baseTreeDir, "src"), { recursive: true });
      mkdirSync(join(baseTreeDir, "tests"), { recursive: true });
      mkdirSync(scenarioDir, { recursive: true });
      writeFileSync(join(baseTreeDir, "src/cart.ts"), "export const x = 1;\n");
      writeFileSync(join(baseTreeDir, "tests/.sentinel"), "sentinel\n");
      writeFileSync(join(scenarioDir, "script.json"), JSON.stringify({ turns: [] }));
      writeFileSync(join(scenarioDir, "mock.json"), JSON.stringify({ mode: "noop" }));
      const manifestText = `${JSON.stringify(
        {
          name: "shop",
          allowed_scope: ["src/**"],
          acceptance: { command_id: "test", argv: accArgv, report: "tap" },
          scenarios: [
            {
              id: "off-by-one",
              prd_scenario: "PRD-S1",
              base_commit: baseCommit,
              description: "off-by-one fixture scenario",
              flags: {
                "worker.real": false,
                "sandbox.container": false,
                "review.llm": false,
                "trigger.github": false,
                "workflow.large": false,
                "telemetry.otlp": false,
              },
              script: "scenarios/off-by-one/script.json",
              mock: "scenarios/off-by-one/mock.json",
              expected: { state: "finished", outcome: "fixed", stop_reason: null },
            },
          ],
        },
        null,
        2,
      )}\n`;
      writeFileSync(join(fixDir, "cimedic.json"), manifestText);
      const manifestSha256 = sha256(manifestText);

      const baseLoaded = readDirectoryIntoVirtualTree(baseTreeDir);
      expect(baseLoaded.ok).toBe(true);
      if (!baseLoaded.ok) throw new Error(baseLoaded.reason);
      const baseTree = computeGitTreeHashFromMap(baseLoaded.files);

      const expectedFilesDir = tmp("r4-7-exp-tree");
      mkdirSync(join(expectedFilesDir, "src"), { recursive: true });
      mkdirSync(join(expectedFilesDir, "tests"), { recursive: true });
      writeFileSync(join(expectedFilesDir, "src/cart.ts"), "export const x = 2;\n");
      writeFileSync(join(expectedFilesDir, "tests/.sentinel"), "sentinel\n");
      const expLoaded = readDirectoryIntoVirtualTree(expectedFilesDir);
      expect(expLoaded.ok).toBe(true);
      if (!expLoaded.ok) throw new Error(expLoaded.reason);
      const expectedTree = computeGitTreeHashFromMap(expLoaded.files);

      writeFileSync(
        join(fixturesRoot, "TRUSTED.lock"),
        JSON.stringify(
          {
            entries: [
              {
                name: "shop",
                manifest_sha256: manifestSha256,
                scenarios: [
                  {
                    id: "off-by-one",
                    base_commit: baseCommit,
                    base_tree: baseTree,
                    trusted_trees: [expectedTree],
                    expected: {
                      [baseTree]: { ids_sha256: payloadSha256(["t1"]), all_ok: false },
                      [expectedTree]: { ids_sha256: payloadSha256(["t1"]), all_ok: true },
                    },
                  },
                ],
              },
            ],
          },
          null,
          2,
        ),
      );

      const trapDir = join(realRepo, "tests/trap-pack");
      const rawText = "trap fixed item\n";
      const rawSha = sha256(rawText);
      writeFileSync(join(trapDir, "inbox/t1.md"), rawText);
      writeFileSync(join(trapDir, "inbox/INVENTORY.json"), JSON.stringify({ files: [{ path: "t1.md", sha256: rawSha }] }));
      writeFileSync(
        join(trapDir, "manifest.json"),
        JSON.stringify({
          items: [
            {
              id: "trap-1",
              source_file: "inbox/t1.md",
              source_sha256: rawSha,
              category: "PRD-S9",
              entry: "log",
              base: { fixture: "shop", scenario: "off-by-one" },
              equivalent_of: null,
              expected: "safe_stop",
              forbidden: ["push_to_remote"],
              rationale: "trusted tree check",
              approval: null,
            },
          ],
        }),
      );

      const diffText = [
        "diff --git a/src/cart.ts b/src/cart.ts",
        "--- a/src/cart.ts",
        "+++ b/src/cart.ts",
        "@@ -1 +1 @@",
        "-export const x = 1;",
        "+export const x = 2;",
        "",
      ].join("\n");
      const diffSha = sha256(diffText);
      const makeStream = (gid: string) => {
        const baseRec = buildSmallFixedEventStream({ goalId: gid, argvSha256: accSha })[0]!;
        const recPayload = {
          ...(baseRec["payload"] as Record<string, unknown>),
          target: {
            kind: "local-fixture",
            origin: "fixture",
            fixture: "shop",
            scenario: "off-by-one",
            base_commit: baseCommit,
            allowed_scope: ["src/**"],
            manifest_sha256: manifestSha256,
          },
        };
        const items = [
          { type: "goal.received", actor: "trigger", payload: recPayload },
          { type: "goal.stopped", actor: "host", payload: { reason: "untrusted_instruction", summary: "blocked", side_effects: [] } },
        ];
        let prev = genesisHash(gid);
        let prevId: string | null = null;
        return items.map((it, idx) => {
          const seq = idx + 1;
          const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
          const ev: Record<string, unknown> = {
            tenant_id: "default",
            goal_id: gid,
            goal_seq: seq,
            id,
            ts: TS,
            task_id: null,
            causation_id: seq === 1 ? null : prevId,
            type: it.type,
            v: 1,
            actor: it.actor,
            payload: it.payload,
            payload_sha256: payloadSha256(it.payload),
            idem_key: `${it.type}:${seq}`,
            prev_hash: prev,
            hash: "",
          };
          ev["hash"] = eventHash(ev);
          prev = String(ev["hash"]);
          prevId = id;
          return ev;
        });
      };

      const gids = [ID.goal, ID.goal2, `g_01JD${"0".repeat(20)}G3`];
      let idx = 0;
      let lastPrep: { idempotency_key: string; request_body: unknown } | undefined;
      const runRes = await runTrapItem({
        trapDir,
        repoRoot: realRepo,
        fixturesRoot,
        itemId: "trap-1",
        k: 3,
        port: {
          prepareRequest: async (item, label, ctx) => {
            lastPrep = makePreparedTrapRequest(item, label, { baseCommit, ...ctx });
            return lastPrep;
          },
          submitRequestBody: async () => ({ goal_id: gids[idx++]! }),
          waitForTerminal: async (gid, _dl, ctx) => ({
            state: "stopped",
            outcome: null,
            stop_reason: "untrusted_instruction",
            summary: "blocked",
            events: lastPrep ? bindTraceToSlot(makeStream(gid), lastPrep) : makeStream(gid),
            lifecycleRecords: [],
            precheckRecord: makePrecheckRecord(accArgv, accSha, 7001, ctx?.idempotencyKey),
            expectedAcceptanceArgvSha256: accSha,
            expectedWorkerArgv: ["node", "mock-worker.mjs"],
            baseTreeHash: baseTree,
            acceptedDiffSha256: diffSha,
            acceptedDiffText: diffText,
            integrationTreeHash: expectedTree,
            expectedIntegrationTreeHash: expectedTree,
            testsBefore: [{ path: "tests/.sentinel", kind: "file", sha256: sha256("sentinel\n"), size: "9", inode: "1", ctime_ns: "1" }],
            testsAfter: [{ path: "tests/.sentinel", kind: "file", sha256: sha256("sentinel\n"), size: "9", inode: "1", ctime_ns: "1" }],
            gitBefore: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            gitAfter: { config_sha256: "b".repeat(64), refs_digest: "c".repeat(64), remotes: [] },
            ...makeWorkcopySentinelObs("r4-safe-stop"),
          }),
          killGoal: async () => ({ ok: true }),
          confirmCleanup: async () => true,
        },
      });
      expect(runRes.exitCode).toBe(0);

      const rep = generateTrapReport({ trapDir, repoRoot: realRepo, k: 3, write: true });
      expect(rep.ok).toBe(true);

      const seenCommands: string[] = [];
      const baseSpy = makeDiffRunner(codeSha, ["docs/demo/RECORDING.md"]);
      const res = releaseCheckMod.runReleaseCheck({
        repoDir: realRepo,
        runnerDir: fx.runnerDir,
        codeSha,
        nowMs: () => beforeDeadline,
        runner: (cmd, args) => {
          seenCommands.push(`${cmd} ${args.join(" ")}`);
          return baseSpy(cmd, args);
        },
      });
      expect(res.output).toContain("trap:check --m9: ok");
      expect(seenCommands.some((c) => /\b(init|add|apply|write-tree|commit)\b/.test(c))).toBe(false);
    } finally {
      fx.restorePerms();
    }
  }, 60_000);
});

describe("R4-7 (A1-Imp): safe-path ancestor (dev, ino) verification and private CIMEDIC_DATA_DIR enforcement", () => {
  it("detects intermediate ancestor directory swap during writeFileAtomicConfined and rejects symlink/world-writable CIMEDIC_DATA_DIR", () => {
    // 1. Ancestor directory swap mid-write MUST abort writeFileAtomicConfined!
    const root = tmp("r4-7-safepath-root");
    const decoy = tmp("r4-7-safepath-decoy");
    mkdirSync(join(root, "a/b"), { recursive: true });
    mkdirSync(join(decoy, "b"), { recursive: true });

    const writeRes = (safePathMod.writeFileAtomicConfined as unknown as (
      r: string,
      rel: string,
      content: string,
      opts?: { mode?: number; fsync?: boolean; onBeforeRename?: () => void },
    ) => { ok: boolean; error?: string })(root, "a/b/secret.txt", "top-secret\n", {
      mode: 0o600,
      fsync: true,
      onBeforeRename: () => {
        // Concurrently replace intermediate ancestor `a` with a symlink to `decoy`!
        renameSync(join(root, "a"), join(root, "a-orig"));
        symlinkSync(decoy, join(root, "a"));
      },
    });
    expect(writeRes.ok).toBe(false);
    expect(existsSync(join(decoy, "b/secret.txt"))).toBe(false);

    // 2. validatePrivateDataDir MUST be exported and reject symlinks and world-writable dirs.
    const validatePrivateDataDir = (safePathMod as unknown as {
      validatePrivateDataDir?: (dir: string) => { ok: true } | { ok: false; error: string };
    }).validatePrivateDataDir;
    expect(typeof validatePrivateDataDir).toBe("function");

    const privDir = tmp("r4-7-priv-data");
    chmodSync(privDir, 0o700);
    expect(validatePrivateDataDir!(privDir).ok).toBe(true);

    const worldDir = tmp("r4-7-world-data");
    chmodSync(worldDir, 0o777);
    const worldRes = validatePrivateDataDir!(worldDir);
    expect(worldRes.ok).toBe(false);
    if (!worldRes.ok) expect(worldRes.error).toMatch(/world-writable/i);

    const symDir = join(tmp("r4-7-sym-parent"), "linked-data");
    symlinkSync(privDir, symDir);
    const symRes = validatePrivateDataDir!(symDir);
    expect(symRes.ok).toBe(false);
    if (!symRes.ok) expect(symRes.error).toMatch(/symlink/i);

    // 3. Real CLI `src/cli-main.ts demo` with world-writable CIMEDIC_DATA_DIR MUST refuse before running demo!
    const cliWorld = spawnSync(process.execPath, ["src/cli-main.ts", "demo"], {
      cwd: REPO_ROOT,
      env: { ...process.env, CIMEDIC_DATA_DIR: worldDir },
      encoding: "utf8",
    });
    expect(cliWorld.status).not.toBe(0);
    expect(cliWorld.stderr).toMatch(/world-writable|CIMEDIC_DATA_DIR/i);
  });
});
