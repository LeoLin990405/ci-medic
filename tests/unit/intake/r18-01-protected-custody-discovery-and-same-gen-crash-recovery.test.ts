// R18-01 Canon TDD regression tests (A1 C1 / A2 C2 / A2 C3: C7-INT-02 steps 5-6, R44b):
// 1. Protected custody directory discovery (A2 C2): `reconcilePendingPrecheckCleanups` MUST enumerate pending
//    recovery runs from the UNION of protected `<custodyStateDir>/reap-trust` AND writable `dataDir`.
//    Deleting writable records (or all of `dataDir`) while an unconfirmed protected record remains MUST block
//    new prechecks (`ok: false`), and when drain IS validly confirmed (valid signed `.reaped` + `.scope` +
//    dead processes), recovery MUST verify against the protected record and retire cleanly.
// 2. Same-gen pre-release crash recovery (A1 C1 / A2 C3):
//    - Real supervisor crash (`process.exit(137)`) after BOTH `ready` (Gen 1) records are persisted ->
//      fresh recovery process verifies supervisor exited (0 target execs) and retires cleanly.
//    - Real supervisor crash (`process.exit(137)`) after BOTH Gate 1 Gen 2 records are persisted, right before
//      `token_dispatched.seal` / release token dispatch -> fresh recovery process verifies supervisor & subreaper
//      exited (0 target execs, 0 impossible post-token receipt demanded) and retires cleanly.
//    - Once `<runId>.token_dispatched.seal` is persisted in protected custody dir -> fresh recovery process
//      STRICTLY requires the valid signed subreaper `.reaped` drain receipt (failing closed when absent,
//      and retiring cleanly including the dispatch seal when present and verified).
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { removeReadOnlyTree, resetFixture } from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import {
  buildDenyWriteCustodySeatbeltProfile,
  canRunRealSeatbeltWriteDenial,
  MACOS_SANDBOX_EXEC,
} from "./subreaper-seatbelt-helper.js";

const REPO_ROOT = resolve(process.cwd());
const REGISTER_TS_URL = pathToFileURL(resolve(REPO_ROOT, "src/register-ts.mjs")).href;
const CLI_MAIN_URL = pathToFileURL(resolve(REPO_ROOT, "src/cli-main.ts")).href;
const INTAKE_INDEX_URL = pathToFileURL(resolve(REPO_ROOT, "src/intake/index.ts")).href;

function prepareBoundSnapshot(dataDir: string, runId: string) {
  const issuedRoot = getSharedIssuedFixtureRepoRoot();
  const lock = JSON.parse(readFileSync(join(issuedRoot, "fixtures", "TRUSTED.lock"), "utf8")) as {
    entries: Array<{ name: string; scenarios: Array<{ id: string; base_tree: string }> }>;
  };
  const shopEntry = lock.entries.find((e) => e.name === "shop")!;
  const scEntry = shopEntry.scenarios.find((s) => s.id === "off-by-one")!;
  const wc = resetFixture("shop", "off-by-one", { repoRoot: issuedRoot, dataDir });
  const snap = snapshotWorkCopy(wc.path, shopEntry, "off-by-one", "base");
  if (!snap.ok || !snap.dir) throw new Error(`snapshot failed: ${JSON.stringify(snap)}`);

  const snapParent = join(dataDir, "cli", "precheck-snapshots", runId);
  mkdirSync(snapParent, { recursive: true, mode: 0o700 });
  const boundCopy = join(snapParent, "work");
  chmodSync(snap.dir, 0o700);
  renameSync(snap.dir, boundCopy);
  chmodSync(boundCopy, 0o500);
  writeFileSync(
    join(snapParent, ".cimedic-snapshot.json"),
    JSON.stringify({ run_id: runId, pgid: null, env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}` }),
    { mode: 0o600 },
  );
  return { shopEntry, scEntry, snapParent, boundCopy };
}

function makeFakeSubreaperScript(scriptPath: string, custodyStateDir: string, mode: "normal" | "hang_on_go"): void {
  const spawnExpr = canRunRealSeatbeltWriteDenial()
    ? `spawn(${JSON.stringify(MACOS_SANDBOX_EXEC)}, ["-p", ${JSON.stringify(buildDenyWriteCustodySeatbeltProfile(custodyStateDir))}, nodeBin, helperPath], { detached: true, stdio: [0, 1, 2, 3, 4, 5] })`
    : `spawn(nodeBin, [helperPath], { detached: true, stdio: [0, 1, 2, 3, 4, 5] })`;
  const code = [
    `#!${process.execPath}`,
    `import { createReadStream, writeSync, fsyncSync } from "node:fs";`,
    `import { spawn } from "node:child_process";`,
    `const [nodeBin, helperPath] = process.argv.slice(2);`,
    `const subPid = process.pid;`,
    `const subStart = "910.1";`,
    `const emit = (line) => { try { writeSync(6, line + "\\n"); } catch {} };`,
    `emit("SUBREAPER_READY:" + subPid + ":" + subStart);`,
    `const gate = createReadStream(null, { fd: 8, encoding: "utf8" });`,
    `let buf = "";`,
    `let token = "";`,
    `let childProc = null;`,
    `const finishAndExit = (code) => {`,
    `  if (token) {`,
    `    try { writeSync(7, "REAP_CONFIRMED:" + token + "\\n"); fsyncSync(7); } catch {}`,
    `    emit("REAP_CONFIRMED:" + token);`,
    `  }`,
    `  process.exit(code);`,
    `};`,
    `gate.on("data", (chunk) => {`,
    `  buf += chunk;`,
    `  const nl = buf.indexOf("\\n");`,
    `  if (nl < 0) return;`,
    `  const line = buf.slice(0, nl).trim();`,
    `  gate.destroy();`,
    `  if (!line.startsWith("GO:")) {`,
    `    process.exit(0);`,
    `  }`,
    `  token = line.slice(3).trim();`,
    ...(mode === "hang_on_go"
      ? [
          `  const child = ${spawnExpr};`,
          `  childProc = child;`,
          `  emit("WORKER_PGID:" + child.pid);`,
          `  emit("SUBREAPER_META:" + subPid + ":" + subStart + ":" + child.pid + ":910.2");`,
          `  child.on("close", (c) => finishAndExit(c ?? 0));`,
        ]
      : [
          `  const child = ${spawnExpr};`,
          `  childProc = child;`,
          `  emit("WORKER_PGID:" + child.pid);`,
          `  emit("SUBREAPER_META:" + subPid + ":" + subStart + ":" + child.pid + ":910.2");`,
          `  child.on("close", (c) => finishAndExit(c ?? 0));`,
        ]),
    `});`,
    `gate.on("end", () => {`,
    `  if (!token) process.exit(0);`,
    `});`,
    `process.on("SIGTERM", () => {`,
    `  if (childProc && childProc.pid) {`,
    `    try { process.kill(-childProc.pid, "SIGKILL"); } catch {}`,
    `  }`,
    `  finishAndExit(0);`,
    `});`,
  ].join("\n");
  writeFileSync(scriptPath, `${code}\n`, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
}

interface FreshRecoveryResult {
  readonly ok: boolean;
  readonly recovered: readonly string[];
  readonly blocked: ReadonlyArray<{ readonly runId: string | null; readonly reason: string }>;
  readonly activeSkipped: readonly string[];
}

function runFreshRecoveryProcess(
  tmpDir: string,
  tag: string,
  opts: {
    readonly dataDir: string;
    readonly custodyStateDir: string;
    readonly stubDeadProcesses?: boolean;
  },
): FreshRecoveryResult {
  const scriptPath = join(tmpDir, `recover-${tag}.mjs`);
  const script = [
    `import { register } from "node:module";`,
    `await register(${JSON.stringify(REGISTER_TS_URL)}, ${JSON.stringify(CLI_MAIN_URL)});`,
    `const intake = await import(${JSON.stringify(INTAKE_INDEX_URL)});`,
    `const ops = {`,
    `  custodyStateDir: ${JSON.stringify(opts.custodyStateDir)},`,
    `  maxWaitMs: 3000,`,
    `  pollMs: 25,`,
    ...(opts.stubDeadProcesses
      ? [
          `  getProcessStartTime: () => null,`,
          `  getProcessPgid: () => null,`,
          `  inspectProcessGroup: () => ({ status: "empty" }),`,
          `  scanRunIdDescendants: () => ({ status: "confirmed_empty", pids: [] }),`,
          `  verifyDescendantIdentity: () => "gone",`,
          `  signalGroup: () => { const e = new Error("ESRCH"); e.code = "ESRCH"; throw e; },`,
        ]
      : []),
    `};`,
    `const res = await intake.reconcilePendingPrecheckCleanups(${JSON.stringify(opts.dataDir)}, ops);`,
    `process.stdout.write(JSON.stringify(res) + "\\n");`,
  ].join("\n");
  writeFileSync(scriptPath, `${script}\n`, { mode: 0o600 });
  const res = spawnSync(process.execPath, [scriptPath], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(
    res.status,
    `fresh recovery process (${tag}) exited abnormally (${String(res.status)}): stderr=${res.stderr} stdout=${res.stdout}`,
  ).toBe(0);
  const lines = res.stdout.trim().split("\n").filter((l) => l.trim().length > 0);
  const lastLine = lines[lines.length - 1] ?? "";
  return JSON.parse(lastLine) as FreshRecoveryResult;
}

function runCrashingSupervisorProcess(
  tmpDir: string,
  tag: string,
  opts: {
    readonly dataDir: string;
    readonly custodyDir: string;
    readonly fakeSubreaper: string;
    readonly runId: string;
    readonly boundCopy: string;
    readonly snapParent: string;
    readonly baseTree: string;
    readonly shopEntry: unknown;
    readonly argv: readonly string[];
    readonly crashAt: "after_dual_ready" | "after_dual_gen2_before_seal" | "after_dispatch_seal" | "after_gate2_trust";
  },
): { readonly status: number | null; readonly stderr: string; readonly stdout: string } {
  const scriptPath = join(tmpDir, `supervisor-${tag}.mjs`);
  const script = [
    `import { realpathSync } from "node:fs";`,
    `import { register } from "node:module";`,
    `await register(${JSON.stringify(REGISTER_TS_URL)}, ${JSON.stringify(CLI_MAIN_URL)});`,
    `const intake = await import(${JSON.stringify(INTAKE_INDEX_URL)});`,
    `let trustSyncs = 0;`,
    `let activeSyncs = 0;`,
    `const crashAt = ${JSON.stringify(opts.crashAt)};`,
    `const runner = intake.CommandRunnerFactory.create("host", {`,
    `  allowUnconfined: true,`,
    `  timeoutMs: 10000,`,
    `  confinementProbe: () => ({ available: false, selfTestPassed: false, kind: "none" }),`,
    `  custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" }),`,
    `  custodyStateDir: ${JSON.stringify(opts.custodyDir)},`,
    `  linuxSubreaperCommand: ${JSON.stringify(opts.fakeSubreaper)},`,
    `  custodyWriteIsolationProbe: () => ({ isolated: true }),`,
    `  processGroupOps: {`,
    `    signalGroup: (pgid, sig) => process.kill(-pgid, sig),`,
    `    fsyncDir: (dirPath) => {`,
    `      const canon = realpathSync(dirPath);`,
    `      if (canon.endsWith("/reap-trust")) {`,
    `        trustSyncs += 1;`,
    `        // 1=ready trust, 2=gate1 trust, 3=token_dispatched.seal, 4=gate2 trust`,
    `        if (crashAt === "after_dispatch_seal" && trustSyncs === 3) process.exit(137);`,
    `        if (crashAt === "after_gate2_trust" && trustSyncs === 4) process.exit(137);`,
    `      } else if (canon.endsWith("/active-precheck")) {`,
    `        activeSyncs += 1;`,
    `        // 1=ready active, 2=gate1 active`,
    `        if (crashAt === "after_dual_ready" && activeSyncs === 1) process.exit(137);`,
    `        if (crashAt === "after_dual_gen2_before_seal" && activeSyncs === 2) process.exit(137);`,
    `      }`,
    `    },`,
    `  },`,
    `}).port;`,
    `await runner.run({`,
    `  allowUnconfined: true,`,
    `  snapshotDir: ${JSON.stringify(opts.boundCopy)},`,
    `  snapshotParent: ${JSON.stringify(opts.snapParent)},`,
    `  precheckRunId: ${JSON.stringify(opts.runId)},`,
    `  argv: ${JSON.stringify(opts.argv)},`,
    `  expectedArgvSha256: ${JSON.stringify(requestHash(opts.argv))},`,
    `  expectedBaseTree: ${JSON.stringify(opts.baseTree)},`,
    `  scenarioId: "off-by-one",`,
    `  lockEntry: ${JSON.stringify(opts.shopEntry)},`,
    `  timeoutMs: 10000,`,
    `  dataDir: ${JSON.stringify(opts.dataDir)},`,
    `  env: { PATH: "/usr/bin:/bin", LANG: "C" },`,
    `});`,
  ].join("\n");
  writeFileSync(scriptPath, `${script}\n`, { mode: 0o600 });
  const res = spawnSync(process.execPath, [scriptPath], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 20_000,
  });
  return { status: res.status, stderr: res.stderr, stdout: res.stdout };
}

describe("R18-01 protected custody directory discovery and same-gen pre-release crash recovery", () => {
  it("A2 C2: discovers pending runs from protected custody dir even when writable records or dataDir are deleted, blocking unconfirmed runs and retiring confirmed ones", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r18-01-protected-discovery-"));
    try {
      const secret = randomBytes(32).toString("hex");
      const sha256 = createHash("sha256").update(secret).digest("hex");

      // --- 1a: Writable active-precheck record deleted while unconfirmed protected record + dispatch seal remain -> MUST block (`ok: false`)! ---
      {
        const dataDir = join(tmp, "data-1a");
        const custodyDir = join(tmp, "custody-1a");
        const activeDir = join(dataDir, "cli", "active-precheck");
        const trustDir = join(custodyDir, "reap-trust");
        mkdirSync(activeDir, { recursive: true, mode: 0o700 });
        mkdirSync(trustDir, { recursive: true, mode: 0o700 });

        const runId = "pre_r18_01_writable_deleted_unconfirmed";
        const snapParent = join(dataDir, "cli", "precheck-snapshots", runId);
        mkdirSync(join(snapParent, "work"), { recursive: true, mode: 0o700 });
        writeFileSync(
          join(snapParent, ".cimedic-snapshot.json"),
          JSON.stringify({ run_id: runId, pgid: 71000, env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}` }),
          { mode: 0o600 },
        );
        writeFileSync(join(activeDir, `${runId}.scope`), "", { mode: 0o600 });
        const trustPath = join(trustDir, `${runId}.json`);
        const sealPath = join(trustDir, `${runId}.token_dispatched.seal`);
        writeFileSync(
          trustPath,
          JSON.stringify({
            run_id: runId,
            confinement_kind: "linux-subreaper",
            reap_token_sha256: sha256,
            gate_phase: "gate2_worker",
            generation: 3,
            previous_generation: 2,
            launcher_pid: 71000,
            pgid: 71000,
            launcher_start_time: "100.0",
            supervisor_pid: 70999,
            supervisor_start_time: "99.9",
            subreaper_pid: 71001,
            subreaper_start_time: "100.1",
            worker_pgid: 71002,
            worker_start_time: "100.2",
            snapshot_parent: snapParent,
          }),
          { mode: 0o600 },
        );
        writeFileSync(
          sealPath,
          JSON.stringify({
            run_id: runId,
            confinement_kind: "linux-subreaper",
            reap_token_sha256: sha256,
            subreaper_pid: 71001,
            subreaper_start_time: "100.1",
            generation: 2,
          }),
          { mode: 0o600 },
        );
        // Writable `active-precheck/<runId>.json` intentionally absent (deleted)!
        const rec = runFreshRecoveryProcess(tmp, "1a", {
          dataDir,
          custodyStateDir: custodyDir,
          stubDeadProcesses: true,
        });
        expect(
          rec.ok,
          `deleting writable record while unconfirmed protected record exists MUST block new prechecks: got=${JSON.stringify(rec)}`,
        ).toBe(false);
        expect(rec.blocked.some((b) => b.runId === runId)).toBe(true);
        expect(existsSync(trustPath), "unconfirmed protected trust record MUST be preserved").toBe(true);
        expect(existsSync(sealPath), "dispatch seal MUST be preserved").toBe(true);
        expect(existsSync(snapParent), "snapshot MUST be preserved when unconfirmed").toBe(true);
      }

      // --- 1b: Entire dataDir deleted while protected custody record remains -> MUST STILL discover and block! ---
      {
        const dataDir = join(tmp, "data-1b-missing");
        const custodyDir = join(tmp, "custody-1b");
        const trustDir = join(custodyDir, "reap-trust");
        mkdirSync(trustDir, { recursive: true, mode: 0o700 });
        const runId = "pre_r18_01_datadir_deleted";
        const trustPath = join(trustDir, `${runId}.json`);
        writeFileSync(
          trustPath,
          JSON.stringify({
            run_id: runId,
            confinement_kind: "linux-subreaper",
            reap_token_sha256: sha256,
            gate_phase: "gate1_subreaper",
            generation: 2,
            previous_generation: 1,
            launcher_pid: 72000,
            pgid: 72000,
            launcher_start_time: "200.0",
            supervisor_pid: 71999,
            supervisor_start_time: "199.9",
            subreaper_pid: 72001,
            subreaper_start_time: "200.1",
          }),
          { mode: 0o600 },
        );
        const rec = runFreshRecoveryProcess(tmp, "1b", {
          dataDir,
          custodyStateDir: custodyDir,
          stubDeadProcesses: true,
        });
        expect(
          rec.ok,
          `deleted dataDir with intact protected record MUST still discover and fail closed: got=${JSON.stringify(rec)}`,
        ).toBe(false);
        expect(rec.blocked.some((b) => b.runId === runId)).toBe(true);
        expect(existsSync(trustPath)).toBe(true);
      }

      // --- 1c: Writable record deleted, protected record + dispatch seal + .scope + VALID signed .reaped intact -> verifies & retires cleanly! ---
      {
        const dataDir = join(tmp, "data-1c");
        const custodyDir = join(tmp, "custody-1c");
        const activeDir = join(dataDir, "cli", "active-precheck");
        const trustDir = join(custodyDir, "reap-trust");
        mkdirSync(activeDir, { recursive: true, mode: 0o700 });
        mkdirSync(trustDir, { recursive: true, mode: 0o700 });

        const runId = "pre_r18_01_writable_deleted_confirmed";
        const snapParent = join(dataDir, "cli", "precheck-snapshots", runId);
        mkdirSync(join(snapParent, "work"), { recursive: true, mode: 0o700 });
        writeFileSync(
          join(snapParent, ".cimedic-snapshot.json"),
          JSON.stringify({ run_id: runId, pgid: 73000, env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}` }),
          { mode: 0o600 },
        );
        writeFileSync(join(activeDir, `${runId}.scope`), "", { mode: 0o600 });
        writeFileSync(join(activeDir, `${runId}.reaped`), `REAP_CONFIRMED:${secret}\n`, { mode: 0o600 });
        const trustPath = join(trustDir, `${runId}.json`);
        const sealPath = join(trustDir, `${runId}.token_dispatched.seal`);
        writeFileSync(
          trustPath,
          JSON.stringify({
            run_id: runId,
            confinement_kind: "linux-subreaper",
            reap_token_sha256: sha256,
            gate_phase: "gate2_worker",
            generation: 3,
            previous_generation: 2,
            launcher_pid: 73000,
            pgid: 73000,
            launcher_start_time: "300.0",
            supervisor_pid: 72999,
            supervisor_start_time: "299.9",
            subreaper_pid: 73001,
            subreaper_start_time: "300.1",
            worker_pgid: 73002,
            worker_start_time: "300.2",
            snapshot_parent: snapParent,
          }),
          { mode: 0o600 },
        );
        writeFileSync(
          sealPath,
          JSON.stringify({
            run_id: runId,
            confinement_kind: "linux-subreaper",
            reap_token_sha256: sha256,
            subreaper_pid: 73001,
            subreaper_start_time: "300.1",
            generation: 2,
          }),
          { mode: 0o600 },
        );

        const rec = runFreshRecoveryProcess(tmp, "1c", {
          dataDir,
          custodyStateDir: custodyDir,
          stubDeadProcesses: true,
        });
        expect(
          rec.ok,
          `protected-only record with valid signed .reaped + .scope + dead processes MUST retire cleanly: got=${JSON.stringify(rec)}`,
        ).toBe(true);
        expect(rec.recovered).toContain(runId);
        expect(existsSync(trustPath)).toBe(false);
        expect(existsSync(sealPath)).toBe(false);
        expect(existsSync(join(activeDir, `${runId}.reaped`))).toBe(false);
        expect(existsSync(join(activeDir, `${runId}.scope`))).toBe(false);
        expect(existsSync(snapParent)).toBe(false);
      }
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);

  it("A1 C1: fresh recovery process retires cleanly after real supervisor crash with both Gen 1 ready records persisted (0 subreapers, 0 target execs)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r18-01-dual-ready-crash-"));
    try {
      const dataDir = join(tmp, "data");
      const custodyDir = join(tmp, "custody");
      mkdirSync(custodyDir, { recursive: true, mode: 0o700 });
      const fakeSub = join(tmp, "fake-subreaper.mjs");
      makeFakeSubreaperScript(fakeSub, custodyDir, "normal");

      const runId = `pre_r18_01_dual_ready_${Date.now()}`;
      const prep = prepareBoundSnapshot(dataDir, runId);
      const marker = join(tmp, "target-ran.txt");
      const argv = [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "RAN"); process.exit(0);`,
      ];

      const sup = runCrashingSupervisorProcess(tmp, "dual-ready", {
        dataDir,
        custodyDir,
        fakeSubreaper: fakeSub,
        runId,
        boundCopy: prep.boundCopy,
        snapParent: prep.snapParent,
        baseTree: prep.scEntry.base_tree,
        shopEntry: prep.shopEntry,
        argv,
        crashAt: "after_dual_ready",
      });
      expect(sup.status, `supervisor should crash with 137; stderr=${sup.stderr}`).toBe(137);
      expect(existsSync(marker), "target MUST have 0 executions").toBe(false);

      const activePath = join(dataDir, "cli", "active-precheck", `${runId}.json`);
      const trustPath = join(custodyDir, "reap-trust", `${runId}.json`);
      const sealPath = join(custodyDir, "reap-trust", `${runId}.token_dispatched.seal`);
      expect(existsSync(activePath)).toBe(true);
      expect(existsSync(trustPath)).toBe(true);
      expect(existsSync(sealPath)).toBe(false);

      const trustJson = JSON.parse(readFileSync(trustPath, "utf8")) as Record<string, unknown>;
      const activeJson = JSON.parse(readFileSync(activePath, "utf8")) as Record<string, unknown>;
      expect(trustJson["gate_phase"]).toBe("ready");
      expect(trustJson["generation"]).toBe(1);
      expect(activeJson["gate_phase"]).toBe("ready");
      expect(activeJson["generation"]).toBe(1);

      const rec = runFreshRecoveryProcess(tmp, "dual-ready", { dataDir, custodyStateDir: custodyDir });
      expect(
        rec.ok,
        `crash after dual Gen 1 ready MUST retire cleanly without wedging: got=${JSON.stringify(rec)}`,
      ).toBe(true);
      expect(rec.recovered).toContain(runId);
      expect(existsSync(activePath)).toBe(false);
      expect(existsSync(trustPath)).toBe(false);
      expect(existsSync(prep.snapParent)).toBe(false);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);

  it("A1 C1 / A2 C3: fresh recovery process retires cleanly after real supervisor crash with both Gate 1 Gen 2 records persisted right before token dispatch (0 target execs, 0 impossible receipt demanded)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r18-01-dual-gen2-crash-"));
    try {
      const dataDir = join(tmp, "data");
      const custodyDir = join(tmp, "custody");
      mkdirSync(custodyDir, { recursive: true, mode: 0o700 });
      const fakeSub = join(tmp, "fake-subreaper.mjs");
      makeFakeSubreaperScript(fakeSub, custodyDir, "normal");

      const runId = `pre_r18_01_dual_gen2_${Date.now()}`;
      const prep = prepareBoundSnapshot(dataDir, runId);
      const marker = join(tmp, "target-ran.txt");
      const argv = [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "RAN"); process.exit(0);`,
      ];

      const sup = runCrashingSupervisorProcess(tmp, "dual-gen2", {
        dataDir,
        custodyDir,
        fakeSubreaper: fakeSub,
        runId,
        boundCopy: prep.boundCopy,
        snapParent: prep.snapParent,
        baseTree: prep.scEntry.base_tree,
        shopEntry: prep.shopEntry,
        argv,
        crashAt: "after_dual_gen2_before_seal",
      });
      expect(sup.status, `supervisor should crash with 137; stderr=${sup.stderr}`).toBe(137);
      expect(existsSync(marker), "target MUST have 0 executions").toBe(false);

      const activePath = join(dataDir, "cli", "active-precheck", `${runId}.json`);
      const trustPath = join(custodyDir, "reap-trust", `${runId}.json`);
      const sealPath = join(custodyDir, "reap-trust", `${runId}.token_dispatched.seal`);
      expect(existsSync(activePath)).toBe(true);
      expect(existsSync(trustPath)).toBe(true);
      expect(existsSync(sealPath), "dispatch seal MUST NOT exist before token dispatch").toBe(false);

      const trustJson = JSON.parse(readFileSync(trustPath, "utf8")) as Record<string, unknown>;
      const activeJson = JSON.parse(readFileSync(activePath, "utf8")) as Record<string, unknown>;
      expect(trustJson["gate_phase"]).toBe("gate1_subreaper");
      expect(trustJson["generation"]).toBe(2);
      expect(activeJson["gate_phase"]).toBe("gate1_subreaper");
      expect(activeJson["generation"]).toBe(2);
      expect(typeof trustJson["subreaper_pid"]).toBe("number");

      const rec = runFreshRecoveryProcess(tmp, "dual-gen2", { dataDir, custodyStateDir: custodyDir });
      expect(
        rec.ok,
        `crash after dual Gate 1 Gen 2 BEFORE token_dispatched.seal MUST retire cleanly: got=${JSON.stringify(rec)}`,
      ).toBe(true);
      expect(rec.recovered).toContain(runId);
      expect(existsSync(activePath)).toBe(false);
      expect(existsSync(trustPath)).toBe(false);
      expect(existsSync(prep.snapParent)).toBe(false);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);

  it("A1 C1 / A2 C3: once token_dispatched.seal is persisted in protected custody dir, fresh recovery STRICTLY demands valid signed subreaper receipt (blocks when missing, retires cleanly when valid)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r18-01-post-dispatch-crash-"));
    try {
      // --- Part A: Crash right after `token_dispatched.seal` with NO signed `.reaped` receipt -> MUST FAIL CLOSED (`ok: false`)! ---
      {
        const dataDir = join(tmp, "data-a");
        const custodyDir = join(tmp, "custody-a");
        mkdirSync(custodyDir, { recursive: true, mode: 0o700 });
        const fakeSub = join(tmp, "fake-subreaper-a.mjs");
        makeFakeSubreaperScript(fakeSub, custodyDir, "normal");

        const runId = `pre_r18_01_post_seal_noreceipt_${Date.now()}`;
        const prep = prepareBoundSnapshot(dataDir, runId);
        const argv = [process.execPath, "-e", "process.exit(0);"];

        const sup = runCrashingSupervisorProcess(tmp, "post-seal-a", {
          dataDir,
          custodyDir,
          fakeSubreaper: fakeSub,
          runId,
          boundCopy: prep.boundCopy,
          snapParent: prep.snapParent,
          baseTree: prep.scEntry.base_tree,
          shopEntry: prep.shopEntry,
          argv,
          crashAt: "after_dispatch_seal",
        });
        expect(sup.status, `supervisor should crash at token_dispatched.seal with 137; stderr=${sup.stderr}`).toBe(137);

        const activePath = join(dataDir, "cli", "active-precheck", `${runId}.json`);
        const trustPath = join(custodyDir, "reap-trust", `${runId}.json`);
        const sealPath = join(custodyDir, "reap-trust", `${runId}.token_dispatched.seal`);
        expect(existsSync(activePath)).toBe(true);
        expect(existsSync(trustPath)).toBe(true);
        expect(
          existsSync(sealPath),
          "token_dispatched.seal MUST be durably persisted inside protected custody dir immediately before token dispatch",
        ).toBe(true);

        // Fresh recovery sees `token_dispatched.seal` + empty/missing signed `.reaped` -> MUST block!
        const rec = runFreshRecoveryProcess(tmp, "post-seal-a", { dataDir, custodyStateDir: custodyDir });
        expect(
          rec.ok,
          `once token_dispatched.seal exists, missing signed .reaped MUST fail closed: got=${JSON.stringify(rec)}`,
        ).toBe(false);
        expect(rec.blocked.some((b) => b.runId === runId)).toBe(true);
        expect(existsSync(trustPath)).toBe(true);
        expect(existsSync(sealPath)).toBe(true);
        expect(existsSync(activePath)).toBe(true);
        expect(existsSync(prep.snapParent)).toBe(true);

        // Clean up active/trust for tmp teardown
        unlinkSync(sealPath);
        rmSync(trustPath, { force: true });
      }

      // --- Part B: Crash AFTER token dispatch (at Gate 2 trust write) with healthy subreaper that writes valid signed `.reaped` -> retires cleanly! ---
      {
        const dataDir = join(tmp, "data-b");
        const custodyDir = join(tmp, "custody-b");
        mkdirSync(custodyDir, { recursive: true, mode: 0o700 });
        const fakeSub = join(tmp, "fake-subreaper-b.mjs");
        makeFakeSubreaperScript(fakeSub, custodyDir, "hang_on_go");

        const runId = `pre_r18_01_post_dispatch_valid_${Date.now()}`;
        const prep = prepareBoundSnapshot(dataDir, runId);
        const argv = [process.execPath, "-e", "process.exit(0);"];

        const sup = runCrashingSupervisorProcess(tmp, "post-dispatch-b", {
          dataDir,
          custodyDir,
          fakeSubreaper: fakeSub,
          runId,
          boundCopy: prep.boundCopy,
          snapParent: prep.snapParent,
          baseTree: prep.scEntry.base_tree,
          shopEntry: prep.shopEntry,
          argv,
          crashAt: "after_gate2_trust",
        });
        expect(sup.status, `supervisor should crash at Gate 2 trust write with 137; stderr=${sup.stderr}`).toBe(137);

        const activePath = join(dataDir, "cli", "active-precheck", `${runId}.json`);
        const trustPath = join(custodyDir, "reap-trust", `${runId}.json`);
        const sealPath = join(custodyDir, "reap-trust", `${runId}.token_dispatched.seal`);
        expect(existsSync(trustPath)).toBe(true);
        expect(existsSync(sealPath)).toBe(true);

        // Fresh recovery sees `token_dispatched.seal`, waits/signals subreaper -> subreaper writes valid signed `.reaped` -> retires cleanly!
        const rec = runFreshRecoveryProcess(tmp, "post-dispatch-b", { dataDir, custodyStateDir: custodyDir });
        expect(
          rec.ok,
          `post-dispatch crash with valid signed .reaped MUST retire cleanly: got=${JSON.stringify(rec)}`,
        ).toBe(true);
        expect(rec.recovered).toContain(runId);
        expect(existsSync(activePath)).toBe(false);
        expect(existsSync(trustPath)).toBe(false);
        expect(existsSync(sealPath)).toBe(false);
        expect(existsSync(prep.snapParent)).toBe(false);
      }
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);
});
