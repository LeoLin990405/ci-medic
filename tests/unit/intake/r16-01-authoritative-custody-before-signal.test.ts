// R16-01 Canon TDD regression tests (A1 #1 / A2 #2: C7-INT-02 steps 5-6, R44b, R45):
// Restart recovery MUST read and validate the authoritative custody trust record AND cross-check ALL
// identity fields (`worker_pgid`, `worker_start_time`, `subreaper_pid`, `subreaper_start_time`,
// `reap_token_sha256`, `launcher_pid`, `pgid`, `launcher_start_time`, `supervisor_pid`, `supervisor_start_time`)
// across all records BEFORE sending the very first termination signal (`SIGKILL`/`SIGTERM`).
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { reconcilePendingPrecheckCleanups } from "../../../src/intake/index.js";

describe("R16-01 authoritative custody verification before sending any recovery termination signal", () => {
  it("A1 #1 / A2 #2: tampered worker_pgid/worker_start_time or launcher_pid/pgid in writable record emits 0 termination signals when authoritative custody record disagrees", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r16-01-presignal-"));
    try {
      const secret = randomBytes(32).toString("hex");
      const sha256 = createHash("sha256").update(secret).digest("hex");

      // Case 1: Writable active-precheck record tampers `worker_pgid` + `worker_start_time` to point to
      // a live unrelated process group (`55555` / `"200.1"`), while authoritative custody trust record holds
      // the true `(44444, "100.2")`. Recovery MUST reject and emit 0 SIGKILL/SIGTERM calls!
      {
        const dataDir = join(tmp, "data-tamper-worker");
        const custodyStateDir = join(tmp, "custody-tamper-worker");
        const activeDir = join(dataDir, "cli", "active-precheck");
        const trustDir = join(custodyStateDir, "reap-trust");
        mkdirSync(activeDir, { recursive: true, mode: 0o700 });
        mkdirSync(trustDir, { recursive: true, mode: 0o700 });

        const runId = "pre_r16_01_tamper_worker";
        writeFileSync(join(activeDir, `${runId}.scope`), "", { mode: 0o600 });
        writeFileSync(
          join(activeDir, `${runId}.json`),
          JSON.stringify({
            run_id: runId,
            pgid: 44440,
            launcher_pid: 44440,
            launcher_start_time: "100.0",
            subreaper_pid: 44441,
            subreaper_start_time: "100.1",
            // Tampered to point at an unrelated live process group!
            worker_pgid: 55555,
            worker_start_time: "200.1",
            reap_token_sha256: sha256,
            env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
            snapshot_parent: join(dataDir, "cli", "precheck-snapshots", runId),
            confinement_kind: "linux-subreaper",
            custody_tag: null,
            scope_required: true,
          }),
          { mode: 0o600 },
        );
        // Authoritative custody trust record still holds the genuine worker identity!
        writeFileSync(
          join(trustDir, `${runId}.json`),
          JSON.stringify({
            run_id: runId,
            confinement_kind: "linux-subreaper",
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
          }),
          { mode: 0o600 },
        );

        const termSignals: Array<{ kind: string; target: number; sig: string }> = [];
        const res = await reconcilePendingPrecheckCleanups(dataDir, {
          custodyStateDir,
          maxWaitMs: 200,
          pollMs: 25,
          signalGroup: (pgid, sig) => {
            if (sig !== 0) {
              termSignals.push({ kind: "group", target: pgid, sig });
              return;
            }
            if (pgid === 55555) return;
            const err = new Error("ESRCH") as NodeJS.ErrnoException;
            err.code = "ESRCH";
            throw err;
          },
          signalLeader: (pid, sig) => {
            if (sig !== 0) termSignals.push({ kind: "leader", target: pid, sig });
          },
          signalDescendant: (pid, sig) => {
            if (sig !== 0) termSignals.push({ kind: "descendant", target: pid, sig });
          },
          getProcessStartTime: (pid) => (pid === 55555 ? "200.1" : null),
          getProcessPgid: (pid) => (pid === 55555 ? 55555 : null),
          verifyDescendantIdentity: () => "gone",
          scanRunIdDescendants: () => ({ status: "confirmed_empty" }),
          inspectProcessGroup: (pgid) =>
            pgid === 55555
              ? { status: "members", members: [{ pid: 55555, startTime: "200.1", tagged: false }] }
              : { status: "empty" },
        });

        expect(res.ok, `tampered worker_pgid must fail closed: ${JSON.stringify(res)}`).toBe(false);
        expect(
          termSignals,
          `MUST emit 0 termination signals when writable worker_pgid disagrees with authoritative custody record; got=${JSON.stringify(termSignals)}`,
        ).toEqual([]);
      }

      // Case 2: Authoritative custody record is missing while writable record lists live launcher_pid/pgid/worker_pgid ->
      // MUST emit 0 termination signals (even before Condition (a)/(b) launcher/pgid signaling)!
      {
        const dataDir = join(tmp, "data-missing-trust");
        const custodyStateDir = join(tmp, "custody-missing-trust");
        const activeDir = join(dataDir, "cli", "active-precheck");
        mkdirSync(activeDir, { recursive: true, mode: 0o700 });
        mkdirSync(join(custodyStateDir, "reap-trust"), { recursive: true, mode: 0o700 });

        const runId = "pre_r16_01_missing_trust";
        writeFileSync(join(activeDir, `${runId}.scope`), "", { mode: 0o600 });
        writeFileSync(
          join(activeDir, `${runId}.json`),
          JSON.stringify({
            run_id: runId,
            pgid: 66660,
            launcher_pid: 66660,
            launcher_start_time: "300.0",
            subreaper_pid: 66661,
            subreaper_start_time: "300.1",
            worker_pgid: 66662,
            worker_start_time: "300.2",
            reap_token_sha256: sha256,
            env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
            snapshot_parent: join(dataDir, "cli", "precheck-snapshots", runId),
            confinement_kind: "linux-subreaper",
            custody_tag: null,
            scope_required: true,
          }),
          { mode: 0o600 },
        );

        const termSignals: Array<{ kind: string; target: number; sig: string }> = [];
        const res = await reconcilePendingPrecheckCleanups(dataDir, {
          custodyStateDir,
          maxWaitMs: 200,
          pollMs: 25,
          signalGroup: (pgid, sig) => {
            if (sig !== 0) termSignals.push({ kind: "group", target: pgid, sig });
          },
          signalLeader: (pid, sig) => {
            if (sig !== 0) termSignals.push({ kind: "leader", target: pid, sig });
          },
          signalDescendant: (pid, sig) => {
            if (sig !== 0) termSignals.push({ kind: "descendant", target: pid, sig });
          },
          getProcessStartTime: (pid) => (pid === 66660 ? "300.0" : pid === 66662 ? "300.2" : null),
          getProcessPgid: (pid) => (pid === 66660 ? 66660 : pid === 66662 ? 66662 : null),
          verifyDescendantIdentity: (pid) => (pid === 66660 ? "match" : "gone"),
          scanRunIdDescendants: () => ({ status: "confirmed_empty" }),
          inspectProcessGroup: () => ({
            status: "members",
            members: [{ pid: 66660, startTime: "300.0", tagged: true }],
          }),
        });

        expect(res.ok).toBe(false);
        expect(
          termSignals,
          `MUST emit 0 termination signals when authoritative custody trust record is missing; got=${JSON.stringify(termSignals)}`,
        ).toEqual([]);
      }

      // Case 3: Writable active-precheck and pending-cleanup records disagree on `worker_pgid` ->
      // MUST emit 0 termination signals!
      {
        const dataDir = join(tmp, "data-cross-conflict");
        const custodyStateDir = join(tmp, "custody-cross-conflict");
        const activeDir = join(dataDir, "cli", "active-precheck");
        const pendingDir = join(dataDir, "cli", "pending-cleanup");
        const trustDir = join(custodyStateDir, "reap-trust");
        mkdirSync(activeDir, { recursive: true, mode: 0o700 });
        mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
        mkdirSync(trustDir, { recursive: true, mode: 0o700 });

        const runId = "pre_r16_01_cross_conflict";
        writeFileSync(join(activeDir, `${runId}.scope`), "", { mode: 0o600 });
        writeFileSync(
          join(activeDir, `${runId}.json`),
          JSON.stringify({
            run_id: runId,
            pgid: 77770,
            launcher_pid: 77770,
            launcher_start_time: "400.0",
            subreaper_pid: 77771,
            subreaper_start_time: "400.1",
            worker_pgid: 77772,
            worker_start_time: "400.2",
            reap_token_sha256: sha256,
            env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
            snapshot_parent: join(dataDir, "cli", "precheck-snapshots", runId),
            confinement_kind: "linux-subreaper",
            custody_tag: null,
            scope_required: true,
          }),
          { mode: 0o600 },
        );
        writeFileSync(
          join(pendingDir, `${runId}.json`),
          JSON.stringify({
            run_id: runId,
            pgid: 77770,
            launcher_pid: 77770,
            launcher_start_time: "400.0",
            subreaper_pid: 77771,
            subreaper_start_time: "400.1",
            // Conflicting worker_pgid in pending-cleanup record!
            worker_pgid: 88888,
            worker_start_time: "400.2",
            reap_token_sha256: sha256,
            env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
            snapshot_parent: join(dataDir, "cli", "precheck-snapshots", runId),
            confinement_kind: "linux-subreaper",
            custody_tag: null,
            scope_required: true,
          }),
          { mode: 0o600 },
        );
        writeFileSync(
          join(trustDir, `${runId}.json`),
          JSON.stringify({
            run_id: runId,
            confinement_kind: "linux-subreaper",
            reap_token_sha256: sha256,
            launcher_pid: 77770,
            pgid: 77770,
            launcher_start_time: "400.0",
            subreaper_pid: 77771,
            subreaper_start_time: "400.1",
            worker_pgid: 77772,
            worker_start_time: "400.2",
            gate_phase: "gate2_worker",
            generation: 3,
            previous_generation: 2,
          }),
          { mode: 0o600 },
        );

        const termSignals: Array<{ kind: string; target: number; sig: string }> = [];
        const res = await reconcilePendingPrecheckCleanups(dataDir, {
          custodyStateDir,
          maxWaitMs: 200,
          pollMs: 25,
          signalGroup: (pgid, sig) => {
            if (sig !== 0) termSignals.push({ kind: "group", target: pgid, sig });
          },
          signalLeader: (pid, sig) => {
            if (sig !== 0) termSignals.push({ kind: "leader", target: pid, sig });
          },
          signalDescendant: (pid, sig) => {
            if (sig !== 0) termSignals.push({ kind: "descendant", target: pid, sig });
          },
          getProcessStartTime: (pid) => (pid === 77772 ? "400.2" : null),
          getProcessPgid: (pid) => (pid === 77772 ? 77772 : null),
          verifyDescendantIdentity: () => "gone",
          scanRunIdDescendants: () => ({ status: "confirmed_empty" }),
          inspectProcessGroup: () => ({ status: "empty" }),
        });

        expect(res.ok).toBe(false);
        expect(
          termSignals,
          `MUST emit 0 termination signals on active-vs-pending worker_pgid conflict; got=${JSON.stringify(termSignals)}`,
        ).toEqual([]);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
