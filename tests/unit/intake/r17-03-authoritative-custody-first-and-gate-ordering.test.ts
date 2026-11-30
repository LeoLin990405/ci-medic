// R17-03 Canon TDD regression tests (A1 #1 / A1 #2: C7-INT-02 steps 5-6, R44b):
// 1. Recovery MUST read the protected authoritative custody record (`<custodyStateDir>/reap-trust/<runId>.json`)
//    FIRST before ever branching on writable `dataDir`'s `confinement_kind` or emitting ANY termination signal.
//    - Writable `confinement_kind` tampered to `"bwrap"`, `"custom"`, or omitted -> fails closed (`ok: false`),
//      0 termination signals, snapshot & recovery records preserved!
//    - Authoritative custody record missing or empty `confinement_kind` -> fails closed (`ok: false`),
//      0 termination signals, snapshot & recovery records preserved!
// 2. At initial `ready` AND both release gates (Gate 1 `subreaper_ready`, Gate 2 `worker_pgid`), persist explicit
//    transition/generation state to the PROTECTED authoritative custody record FIRST (`generation: 1 -> 2 -> 3`,
//    `previous_generation: 0 -> 1 -> 2`, `gate_phase: "ready" | "gate1_subreaper" | "gate2_worker"`) BEFORE updating
//    `active-precheck`. Injecting write/fsync errors or crashes between Write 1 (trust) and Write 2 (`active-precheck`)
//    at either gate MUST fail closed pre-exec (0 target execs) AND allow `reconcilePendingPrecheckCleanups` to
//    reconcile the lagging `active-precheck` against the authoritative trust record cleanly without bricking future runs!
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CommandRunnerFactory,
  reconcilePendingPrecheckCleanups,
  removeReadOnlyTree,
  resetFixture,
} from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import {
  buildDenyWriteCustodySeatbeltProfile,
  canRunRealSeatbeltWriteDenial,
  MACOS_SANDBOX_EXEC,
  subreaperCustodyIsolationHostConfig,
} from "./subreaper-seatbelt-helper.js";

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

function makeFakeSubreaperScript(scriptPath: string, custodyStateDir?: string): void {
  const spawnExpr =
    custodyStateDir && canRunRealSeatbeltWriteDenial()
      ? `spawn(${JSON.stringify(MACOS_SANDBOX_EXEC)}, ["-p", ${JSON.stringify(buildDenyWriteCustodySeatbeltProfile(custodyStateDir))}, nodeBin, helperPath], { detached: true, stdio: [0, 1, 2, 3, 4, 5] })`
      : `spawn(nodeBin, [helperPath], { detached: true, stdio: [0, 1, 2, 3, 4, 5] })`;
  const code = [
    `#!${process.execPath}`,
    `import { createReadStream, writeSync, fsyncSync } from "node:fs";`,
    `import { spawn } from "node:child_process";`,
    `const [nodeBin, helperPath] = process.argv.slice(2);`,
    `const subPid = process.pid;`,
    `const subStart = "900.1";`,
    `const emit = (line) => { try { writeSync(6, line + "\\n"); } catch {} };`,
    `emit("SUBREAPER_READY:" + subPid + ":" + subStart);`,
    `const gate = createReadStream(null, { fd: 8, encoding: "utf8" });`,
    `let buf = "";`,
    `let token = "";`,
    `gate.on("data", (chunk) => {`,
    `  buf += chunk;`,
    `  const nl = buf.indexOf("\\n");`,
    `  if (nl < 0) return;`,
    `  const line = buf.slice(0, nl).trim();`,
    `  gate.destroy();`,
    `  if (!line.startsWith("GO:")) {`,
    `    try { writeSync(7, "REAP_CONFIRMED\\n"); fsyncSync(7); } catch {}`,
    `    process.exit(0);`,
    `  }`,
    `  token = line.slice(3).trim();`,
    `  const child = ${spawnExpr};`,
    `  emit("WORKER_PGID:" + child.pid);`,
    `  emit("SUBREAPER_META:" + subPid + ":" + subStart + ":" + child.pid + ":900.2");`,
    `  child.on("close", (c) => {`,
    `    try { writeSync(7, "REAP_CONFIRMED:" + token + "\\n"); fsyncSync(7); } catch {}`,
    `    emit("REAP_CONFIRMED:" + token);`,
    `    process.exit(c ?? 0);`,
    `  });`,
    `});`,
    `gate.on("end", () => {`,
    `  if (!token) {`,
    `    try { writeSync(7, "REAP_CONFIRMED\\n"); fsyncSync(7); } catch {}`,
    `    process.exit(0);`,
    `  }`,
    `});`,
    `process.on("SIGTERM", () => {`,
    `  try { writeSync(7, (token ? "REAP_CONFIRMED:" + token : "REAP_CONFIRMED") + "\\n"); fsyncSync(7); } catch {}`,
    `  process.exit(0);`,
    `});`,
  ].join("\n");
  writeFileSync(scriptPath, `${code}\n`, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
}

describe("R17-03 authoritative custody record first and crash-safe release gate ordering", () => {
  it("A1 #1: reads protected custody record FIRST; tampered/omitted writable confinement_kind or missing/empty authoritative confinement_kind fails closed with 0 signals and preserves snapshot & records", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r17-03-auth-first-"));
    try {
      const secret = randomBytes(32).toString("hex");
      const sha256 = createHash("sha256").update(secret).digest("hex");

      const cases: Array<{
        name: string;
        writableKind: unknown;
        authKind: unknown;
      }> = [
        { name: "writable-tampered-bwrap", writableKind: "bwrap", authKind: "linux-subreaper" },
        { name: "writable-tampered-custom", writableKind: "custom", authKind: "linux-subreaper" },
        { name: "writable-omitted-kind", writableKind: undefined, authKind: "linux-subreaper" },
        { name: "authoritative-missing-kind", writableKind: "linux-subreaper", authKind: undefined },
        { name: "authoritative-empty-kind", writableKind: "linux-subreaper", authKind: "" },
      ];

      for (const tc of cases) {
        const dataDir = join(tmp, `data-${tc.name}`);
        const custodyStateDir = join(tmp, `custody-${tc.name}`);
        const activeDir = join(dataDir, "cli", "active-precheck");
        const trustDir = join(custodyStateDir, "reap-trust");
        mkdirSync(activeDir, { recursive: true, mode: 0o700 });
        mkdirSync(trustDir, { recursive: true, mode: 0o700 });

        const runId = `pre_r17_03_${tc.name.replaceAll("-", "_")}`;
        const snapParent = join(dataDir, "cli", "precheck-snapshots", runId);
        mkdirSync(join(snapParent, "work"), { recursive: true, mode: 0o700 });
        writeFileSync(
          join(snapParent, ".cimedic-snapshot.json"),
          JSON.stringify({ run_id: runId, pgid: 44440, env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}` }),
          { mode: 0o600 },
        );
        writeFileSync(join(activeDir, `${runId}.scope`), "", { mode: 0o600 });

        const activePath = join(activeDir, `${runId}.json`);
        const activePayload: Record<string, unknown> = {
          run_id: runId,
          pgid: 44440,
          launcher_pid: 44440,
          launcher_start_time: "100.0",
          subreaper_pid: 44441,
          subreaper_start_time: "100.1",
          worker_pgid: 44444,
          worker_start_time: "100.2",
          reap_token_sha256: sha256,
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
          snapshot_parent: snapParent,
          custody_tag: null,
          scope_required: true,
        };
        if (tc.writableKind !== undefined) {
          activePayload["confinement_kind"] = tc.writableKind;
        }
        writeFileSync(activePath, JSON.stringify(activePayload), { mode: 0o600 });

        const trustPayload: Record<string, unknown> = {
          run_id: runId,
          reap_token_sha256: sha256,
          launcher_pid: 44440,
          pgid: 44440,
          launcher_start_time: "100.0",
          subreaper_pid: 44441,
          subreaper_start_time: "100.1",
          worker_pgid: 44444,
          worker_start_time: "100.2",
          gate_phase: "gate2_worker",
          generation: 3,
          previous_generation: 2,
        };
        if (tc.authKind !== undefined) {
          trustPayload["confinement_kind"] = tc.authKind;
        }
        writeFileSync(join(trustDir, `${runId}.json`), JSON.stringify(trustPayload), { mode: 0o600 });

        const termSignals: Array<{ kind: string; target: number; sig: string }> = [];
        // Simulate outer launcher dead & scans empty — under buggy code, tampered `"bwrap"`/`"custom"`
        // marked `custodyCleared = true` and DELETED `snapParent` and `activePath`!
        const res = await reconcilePendingPrecheckCleanups(dataDir, {
          custodyStateDir,
          maxWaitMs: 200,
          pollMs: 25,
          getProcessStartTime: (pid) => (pid === 44440 ? "100.0" : pid === 44444 ? "100.2" : null),
          getProcessPgid: (pid) => (pid === 44440 ? 44440 : pid === 44444 ? 44444 : null),
          inspectProcessGroup: () => ({ status: "empty" }),
          scanRunIdDescendants: () => ({ status: "confirmed_empty", pids: [] }),
          verifyDescendantIdentity: (pid) => (pid === 44440 ? "mismatch" : "gone"),
          signalGroup: (pgid, sig) => {
            if (sig === "SIGKILL") {
              termSignals.push({ kind: "group", target: pgid, sig });
              return;
            }
            const err = new Error("ESRCH") as NodeJS.ErrnoException;
            err.code = "ESRCH";
            throw err;
          },
          signalLeader: (pid, sig) => {
            if (sig === "SIGKILL") termSignals.push({ kind: "leader", target: pid, sig });
          },
          signalDescendant: (pid, sig) => {
            if (sig === "SIGKILL") termSignals.push({ kind: "desc", target: pid, sig });
          },
        });

        expect(
          res.ok,
          `case=${tc.name} MUST fail closed (never treat tampered/missing kind as cleaned): got=${JSON.stringify(res)}`,
        ).toBe(false);
        expect(
          termSignals,
          `case=${tc.name} MUST emit 0 termination signals; got=${JSON.stringify(termSignals)}`,
        ).toEqual([]);
        expect(existsSync(activePath), `case=${tc.name} MUST preserve recovery record`).toBe(true);
        expect(existsSync(snapParent), `case=${tc.name} MUST preserve snapshot directory`).toBe(true);
      }
    } finally {
      removeReadOnlyTree(tmp);
    }
  });

  it("A1 #2: persists protected authoritative trust record FIRST at Gate 1 and Gate 2 before active-precheck, and recovery cleanly reconciles interrupted second writes without bricking future runs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r17-03-gate-order-"));
    try {
      // --- Part A: Gate 1 (`subreaper_ready`) write ordering + fault injection between Write 1 (trust) and Write 2 (active) ---
      {
        const dataDir = join(tmp, "data-gate1");
        const custodyDir = join(tmp, "custody-gate1");
        mkdirSync(custodyDir, { recursive: true, mode: 0o700 });
        const fakeSubreaper1 = join(tmp, "fake-subreaper-gate1.mjs");
        makeFakeSubreaperScript(fakeSubreaper1, custodyDir);
        const runId = `pre_r17_03_gate1_${Date.now()}`;
        const prep = prepareBoundSnapshot(dataDir, runId);
        const marker = join(tmp, "gate1-target-ran.txt");
        const argv = [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "RAN"); process.exit(0);`,
        ];

        const syncOrder: string[] = [];
        let activeSyncCount = 0;
        const runner = CommandRunnerFactory.create("host", {
          allowUnconfined: true,
          timeoutMs: 10_000,
          confinementProbe: () => ({ available: false, selfTestPassed: false, kind: "none" }),
          custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" }),
          custodyStateDir: custodyDir,
          linuxSubreaperCommand: fakeSubreaper1,
          ...subreaperCustodyIsolationHostConfig(),
          processGroupOps: {
            signalGroup: (pgid: number, sig: "SIGKILL" | 0) => {
              process.kill(-pgid, sig);
            },
            fsyncDir: (dirPath: string) => {
              const canon = realpathSync(dirPath);
              if (canon.endsWith("/reap-trust")) {
                syncOrder.push("trust");
              } else if (canon.endsWith("/active-precheck")) {
                activeSyncCount += 1;
                syncOrder.push("active");
                // 1st active sync = initial ready (Gen 1); 2nd active sync = Gate 1 (Gen 2) -> INJECT FAULT!
                if (activeSyncCount === 2) {
                  const err = new Error("EIO: simulated crash after Gate 1 trust write before active-precheck sync") as NodeJS.ErrnoException;
                  err.code = "EIO";
                  throw err;
                }
              }
            },
          },
        }).port;

        const runRes = await runner.run({
          allowUnconfined: true,
          snapshotDir: prep.boundCopy,
          snapshotParent: prep.snapParent,
          precheckRunId: runId,
          argv,
          expectedArgvSha256: requestHash(argv),
          expectedBaseTree: prep.scEntry.base_tree,
          scenarioId: "off-by-one",
          lockEntry: prep.shopEntry,
          timeoutMs: 10_000,
          dataDir,
          env: { PATH: "/usr/bin:/bin", LANG: "C" },
        });
        expect(runRes.status, `Gate 1 second-write fault must abort pre-exec: got=${JSON.stringify(runRes)}`).toBe(
          "spawn_failed",
        );
        expect(existsSync(marker), "target MUST execute 0 times when Gate 1 active-precheck write fails").toBe(false);
        // MUST have written trust FIRST at ready AND trust FIRST at Gate 1: ["trust", "active", "trust", "active"]!
        expect(
          syncOrder.slice(0, 4),
          `expected trust-before-active ordering at ready & Gate 1; got=${JSON.stringify(syncOrder)}`,
        ).toEqual(["trust", "active", "trust", "active"]);
      }

      // --- Part B: Hard crash between Gate 1 trust write (Gen 2) and active-precheck update (still Gen 1) -> recovery succeeds cleanly! ---
      {
        const dataDir = join(tmp, "data-gate1-crash");
        const custodyDir = join(tmp, "custody-gate1-crash");
        const activeDir = join(dataDir, "cli", "active-precheck");
        const trustDir = join(custodyDir, "reap-trust");
        mkdirSync(activeDir, { recursive: true, mode: 0o700 });
        mkdirSync(trustDir, { recursive: true, mode: 0o700 });
        const runId = "pre_r17_03_gate1_crash_reconcile";
        const snapParent = join(dataDir, "cli", "precheck-snapshots", runId);
        mkdirSync(join(snapParent, "work"), { recursive: true, mode: 0o700 });
        writeFileSync(
          join(snapParent, ".cimedic-snapshot.json"),
          JSON.stringify({ run_id: runId, pgid: 61000, env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}` }),
          { mode: 0o600 },
        );
        const secret = randomBytes(32).toString("hex");
        const sha256 = createHash("sha256").update(secret).digest("hex");
        writeFileSync(join(activeDir, `${runId}.scope`), "", { mode: 0o600 });
        // Active record is still at Gen 1 (`ready`: no subreaper_pid yet)
        const activePath = join(activeDir, `${runId}.json`);
        writeFileSync(
          activePath,
          JSON.stringify({
            run_id: runId,
            pgid: 61000,
            launcher_pid: 61000,
            launcher_start_time: "500.0",
            supervisor_pid: 60999,
            supervisor_start_time: "499.9",
            reap_token_sha256: sha256,
            env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
            snapshot_parent: snapParent,
            confinement_kind: "linux-subreaper",
            custody_tag: null,
            gate_phase: "ready",
            generation: 1,
            scope_required: true,
          }),
          { mode: 0o600 },
        );
        // Authoritative trust record already persisted Gen 2 (`gate1_subreaper`) before supervisor crashed!
        writeFileSync(
          join(trustDir, `${runId}.json`),
          JSON.stringify({
            run_id: runId,
            confinement_kind: "linux-subreaper",
            reap_token_sha256: sha256,
            launcher_pid: 61000,
            pgid: 61000,
            launcher_start_time: "500.0",
            supervisor_pid: 60999,
            supervisor_start_time: "499.9",
            subreaper_pid: 61001,
            subreaper_start_time: "500.1",
            gate_phase: "gate1_subreaper",
            generation: 2,
            previous_generation: 1,
          }),
          { mode: 0o600 },
        );
        const rec1 = await reconcilePendingPrecheckCleanups(dataDir, {
          custodyStateDir: custodyDir,
          maxWaitMs: 300,
          pollMs: 25,
          getProcessStartTime: () => null,
          getProcessPgid: () => null,
          inspectProcessGroup: () => ({ status: "empty" }),
          scanRunIdDescendants: () => ({ status: "confirmed_empty", pids: [] }),
          verifyDescendantIdentity: () => "gone",
          signalGroup: (_pgid, _sig) => {
            const err = new Error("ESRCH") as NodeJS.ErrnoException;
            err.code = "ESRCH";
            throw err;
          },
        });
        expect(
          rec1.ok,
          `interrupted Gate 1 active-precheck write MUST reconcile cleanly instead of bricking: got=${JSON.stringify(rec1)}`,
        ).toBe(true);
        expect(existsSync(activePath)).toBe(false);
        expect(existsSync(snapParent)).toBe(false);
      }

      // --- Part C: Gate 2 (`worker_pgid`) write ordering + fault injection between Write 1 (trust) and Write 2 (active) ---
      {
        const dataDir = join(tmp, "data-gate2");
        const custodyDir = join(tmp, "custody-gate2");
        mkdirSync(custodyDir, { recursive: true, mode: 0o700 });
        const fakeSubreaper2 = join(tmp, "fake-subreaper-gate2.mjs");
        makeFakeSubreaperScript(fakeSubreaper2, custodyDir);
        const runId = `pre_r17_03_gate2_${Date.now()}`;
        const prep = prepareBoundSnapshot(dataDir, runId);
        const marker = join(tmp, "gate2-target-ran.txt");
        const argv = [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "RAN"); process.exit(0);`,
        ];

        const syncOrder: string[] = [];
        let activeSyncCount = 0;
        const runner = CommandRunnerFactory.create("host", {
          allowUnconfined: true,
          timeoutMs: 10_000,
          confinementProbe: () => ({ available: false, selfTestPassed: false, kind: "none" }),
          custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" }),
          custodyStateDir: custodyDir,
          linuxSubreaperCommand: fakeSubreaper2,
          ...subreaperCustodyIsolationHostConfig(),
          processGroupOps: {
            signalGroup: (pgid: number, sig: "SIGKILL" | 0) => {
              process.kill(-pgid, sig);
            },
            fsyncDir: (dirPath: string) => {
              const canon = realpathSync(dirPath);
              if (canon.endsWith("/reap-trust")) {
                syncOrder.push("trust");
              } else if (canon.endsWith("/active-precheck")) {
                activeSyncCount += 1;
                syncOrder.push("active");
                // 1st = ready, 2nd = Gate 1, 3rd = Gate 2 -> INJECT FAULT at Gate 2 active-precheck write!
                if (activeSyncCount === 3) {
                  const err = new Error("EIO: simulated crash after Gate 2 trust write before active-precheck sync") as NodeJS.ErrnoException;
                  err.code = "EIO";
                  throw err;
                }
              }
            },
          },
        }).port;

        const runRes = await runner.run({
          allowUnconfined: true,
          snapshotDir: prep.boundCopy,
          snapshotParent: prep.snapParent,
          precheckRunId: runId,
          argv,
          expectedArgvSha256: requestHash(argv),
          expectedBaseTree: prep.scEntry.base_tree,
          scenarioId: "off-by-one",
          lockEntry: prep.shopEntry,
          timeoutMs: 10_000,
          dataDir,
          env: { PATH: "/usr/bin:/bin", LANG: "C" },
        });
        expect(runRes.status, `Gate 2 second-write fault must abort pre-exec: got=${JSON.stringify(runRes)}`).toBe(
          "spawn_failed",
        );
        expect(existsSync(marker), "target MUST execute 0 times when Gate 2 active-precheck write fails").toBe(false);
        expect(
          syncOrder.slice(0, 7),
          `expected trust-before-active ordering across ready, Gate 1, token_dispatched.seal, and Gate 2; got=${JSON.stringify(syncOrder)}`,
        ).toEqual(["trust", "active", "trust", "active", "trust", "trust", "active"]);
      }

      // --- Part D: Hard crash between Gate 2 trust write (Gen 3) and active-precheck update (still Gen 2) -> recovery succeeds cleanly! ---
      {
        const dataDir = join(tmp, "data-gate2-crash");
        const custodyDir = join(tmp, "custody-gate2-crash");
        const activeDir = join(dataDir, "cli", "active-precheck");
        const trustDir = join(custodyDir, "reap-trust");
        mkdirSync(activeDir, { recursive: true, mode: 0o700 });
        mkdirSync(trustDir, { recursive: true, mode: 0o700 });
        const runId = "pre_r17_03_gate2_crash_reconcile";
        const snapParent = join(dataDir, "cli", "precheck-snapshots", runId);
        mkdirSync(join(snapParent, "work"), { recursive: true, mode: 0o700 });
        writeFileSync(
          join(snapParent, ".cimedic-snapshot.json"),
          JSON.stringify({ run_id: runId, pgid: 62000, env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}` }),
          { mode: 0o600 },
        );
        const secret = randomBytes(32).toString("hex");
        const sha256 = createHash("sha256").update(secret).digest("hex");
        writeFileSync(join(activeDir, `${runId}.scope`), "", { mode: 0o600 });
        writeFileSync(join(activeDir, `${runId}.reaped`), `REAP_CONFIRMED:${secret}\n`, { mode: 0o600 });
        // Active record still at Gen 2 (`gate1_subreaper`: subreaper_pid present, worker_pgid still null!)
        const activePath = join(activeDir, `${runId}.json`);
        writeFileSync(
          activePath,
          JSON.stringify({
            run_id: runId,
            pgid: 62000,
            launcher_pid: 62000,
            launcher_start_time: "600.0",
            supervisor_pid: 61999,
            supervisor_start_time: "599.9",
            subreaper_pid: 62001,
            subreaper_start_time: "600.1",
            reap_token_sha256: sha256,
            env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
            snapshot_parent: snapParent,
            confinement_kind: "linux-subreaper",
            custody_tag: null,
            gate_phase: "gate1_subreaper",
            generation: 2,
            scope_required: true,
          }),
          { mode: 0o600 },
        );
        // Authoritative trust record already persisted Gen 3 (`gate2_worker`) before supervisor crashed!
        writeFileSync(
          join(trustDir, `${runId}.json`),
          JSON.stringify({
            run_id: runId,
            confinement_kind: "linux-subreaper",
            reap_token_sha256: sha256,
            launcher_pid: 62000,
            pgid: 62000,
            launcher_start_time: "600.0",
            supervisor_pid: 61999,
            supervisor_start_time: "599.9",
            subreaper_pid: 62001,
            subreaper_start_time: "600.1",
            worker_pgid: 62002,
            worker_start_time: "600.2",
            gate_phase: "gate2_worker",
            generation: 3,
            previous_generation: 2,
          }),
          { mode: 0o600 },
        );
        const rec2 = await reconcilePendingPrecheckCleanups(dataDir, {
          custodyStateDir: custodyDir,
          maxWaitMs: 300,
          pollMs: 25,
          getProcessStartTime: () => null,
          getProcessPgid: () => null,
          inspectProcessGroup: () => ({ status: "empty" }),
          scanRunIdDescendants: () => ({ status: "confirmed_empty", pids: [] }),
          verifyDescendantIdentity: () => "gone",
          signalGroup: (_pgid, _sig) => {
            const err = new Error("ESRCH") as NodeJS.ErrnoException;
            err.code = "ESRCH";
            throw err;
          },
        });
        expect(
          rec2.ok,
          `interrupted Gate 2 active-precheck write with valid .reaped MUST reconcile cleanly: got=${JSON.stringify(rec2)}`,
        ).toBe(true);
        expect(existsSync(activePath)).toBe(false);
        expect(existsSync(snapParent)).toBe(false);
      }
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);
});
