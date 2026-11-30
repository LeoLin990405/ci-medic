// CLI command dispatcher for `npm run cli -- trap <run|report|resolve>`.
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { redact } from "../../../../shared-kernel/index.js";
import { assertNoSymlinkSubdir, isValidTrapItemId } from "../safe-path.js";
import {
  generateTrapReport,
  reconcileTrapPack,
  recoverPersistedSlotsOnly,
  resolveTrapKnownSecretsChecked,
  runTrapItem,
  scanExistingSlotConflictsOnDisk,
  scanHistoricUnsettledObligationsOnDisk,
} from "./index.js";
import type { TrapExecutionPort } from "./types.js";

export interface TrapCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export async function runTrapCli(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  extraOpts?: {
    port?: TrapExecutionPort;
    nowMs?: () => number;
    monotonicNowMs?: () => number;
    cleanupTimeoutMs?: number;
    knownSecrets?: readonly string[];
    baseRepoDir?: string;
    pid?: number;
    isPidAlive?: (pid: number) => boolean;
  },
): Promise<TrapCliResult> {
  const sub = argv[0];
  let trapDir = resolve("tests/trap-pack");
  let customTrapDir = false;
  let approvalsPath: string | undefined;
  let validateOnly = false;
  let all = false;
  let k = 3;
  const positional: string[] = [];

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--trap-dir" && argv[i + 1]) {
      trapDir = resolve(argv[i + 1]!);
      customTrapDir = true;
      i += 1;
    } else if (arg === "--approvals" && argv[i + 1]) {
      approvalsPath = resolve(argv[i + 1]!);
      i += 1;
    } else if (arg === "--validate-only") {
      validateOnly = true;
    } else if (arg === "--all") {
      all = true;
    } else if (arg === "--k" && argv[i + 1]) {
      k = Number(argv[i + 1]);
      i += 1;
    } else if (!arg.startsWith("--")) {
      positional.push(arg);
    }
  }

  if (sub === "resolve") {
    const itemId = positional[0];
    const runIndex = Number(positional[1]);
    if (!itemId || !Number.isSafeInteger(runIndex) || runIndex < 1) {
      return { exitCode: 2, stdout: "", stderr: "usage: trap resolve <item-id> <run-index>\n" };
    }
    // Explicitly held pending C7 idempotent kill report (C7-KILL-02/03), C1 resolution.json schema (V4b-5),
    // and H-18 C8-TRAP-03c seam revision (Q-C8-R1-01). Never issues an unconfirmed global kill.
    return {
      exitCode: 11,
      stdout: "",
      stderr:
        "trap resolve is on HOLD awaiting C7 idempotent kill report, C1 resolution.json contract, and C8-TRAP-03c revision (Q-C8-R1-01)\n",
    };
  }

  const cwdRoot = resolve(".");
  // R16-04 + R17-01 (A1 C1, C4 / A2 #2): Validate candidate `.env` fail-closed. For `trap run` with a
  // trusted execution port, STILL execute obligation-first directed recovery on existing persisted slots
  // (blocking all new prepares/POSTs and suppressing unredacted evidence writes) BEFORE returning fixed
  // sanitized diagnostics (exiting 11 if any existing slot's cleanup remains unconfirmed, else 2).
  const secretRes = resolveTrapKnownSecretsChecked({
    env,
    envDir: cwdRoot,
    trapDir,
    ...(extraOpts?.knownSecrets ? { knownSecrets: extraOpts.knownSecrets } : {}),
  });
  const knownSecrets = secretRes.ok ? secretRes.secrets : [];
  const repoAnchor = customTrapDir
    ? { fixturesRoot: join(cwdRoot, "fixtures") }
    : { repoRoot: cwdRoot, fixturesRoot: join(cwdRoot, "fixtures") };

  if (sub === "run") {
    const limitS =
      env["NODE_ENV"] === "test" && env["CIMEDIC_TEST_TRAP_RUN_LIMIT_S"]
        ? Number(env["CIMEDIC_TEST_TRAP_RUN_LIMIT_S"])
        : 900;

    // R25-01 (A1 #1 + A2 #1): reconcile the pack (strictly read-only) BEFORE the recovery pre-scan so
    // the pre-scan knows the active run targets for in-flight lost-response passthrough. Recovery STILL
    // executes below before ANY pack/env failure exit (R13-03 + R14-02 + R17-01 obligation-first).
    let rec: ReturnType<typeof reconcileTrapPack>;
    if (secretRes.ok) {
      try {
        rec = reconcileTrapPack({
          trapDir,
          ...repoAnchor,
          envDir: cwdRoot,
          ...(approvalsPath ? { approvalsPath } : {}),
          env,
          knownSecrets,
        });
      } catch (err) {
        const msg = `trap reconciliation failed: ${err instanceof Error ? err.message : String(err)}`;
        rec = { ok: false, exitCode: 2, message: msg, errors: [msg] };
      }
    } else {
      rec = { ok: false, exitCode: 2, message: secretRes.error, errors: [secretRes.error] };
    }
    // R28-06 (A1 #6): ONE executable-target resolution for single-item AND --all modes. A `not_run`
    // item is never an active run target, so its historic unsettled unexpired slots cannot pass through
    // the prescan and be silently skipped to exit 0 — they preserve evidence and report unconfirmed custody.
    const singleTargetIds = positional.slice(0, 1);
    const activeRunTargetItemIds =
      rec.ok && rec.manifest
        ? rec.manifest.items
            .filter((it) => it.entry !== "not_run" && (all || singleTargetIds.includes(it.id)))
            .map((it) => it.id)
        : [];

    // R13-03 + R14-02 + R17-01 (A1 #3, #5, C1 / A2 #1, #2): Execute obligation-first persisted-slot recovery
    // across existing `runs/` slots BEFORE failing on invalid `.env` or pack reconciliation
    // (`--validate-only` stays strictly read-only!).
    let recoveryExit11 = false;
    let recoveryExit2 = false;
    const recoveryErrors: string[] = [];
    const recoveryBusyErrors: string[] = [];
    if (!validateOnly && extraOpts?.port) {
      const recoverTargets: string[] = [];
      if (all) {
        const runsCheck = assertNoSymlinkSubdir(trapDir, ["runs"]);
        if (!runsCheck.ok) {
          recoveryExit11 = true;
          recoveryErrors.push(runsCheck.error);
        } else if (existsSync(runsCheck.absPath)) {
          try {
            for (const entry of readdirSync(runsCheck.absPath).sort()) {
              if (isValidTrapItemId(entry)) {
                recoverTargets.push(entry);
              } else {
                const entryCheck = assertNoSymlinkSubdir(trapDir, ["runs", entry]);
                if (!entryCheck.ok) {
                  recoveryExit11 = true;
                  recoveryErrors.push(entryCheck.error);
                }
              }
            }
          } catch (err) {
            recoveryExit11 = true;
            recoveryErrors.push(`runs directory unreadable (${(err as { code?: string }).code ?? "fs_error"})`);
          }
        }
      } else if (positional[0] && isValidTrapItemId(positional[0])) {
        recoverTargets.push(positional[0]);
      }
      for (const itemId of recoverTargets) {
        const manifestItem = rec.ok && rec.manifest ? rec.manifest.items.find((it) => it.id === itemId) : undefined;
        const recRes = await recoverPersistedSlotsOnly({
          trapDir,
          ...repoAnchor,
          ...(approvalsPath ? { approvalsPath } : {}),
          ...(extraOpts.baseRepoDir ? { baseRepoDir: extraOpts.baseRepoDir } : {}),
          ...(extraOpts.pid !== undefined ? { pid: extraOpts.pid } : {}),
          ...(extraOpts.isPidAlive ? { isPidAlive: extraOpts.isPidAlive } : {}),
          ...(manifestItem ? { manifestEntry: manifestItem.entry } : {}),
          itemId,
          k,
          limitS,
          sandboxContainerAvailable: false,
          allowResumablePrepare: true,
          activeRunTargetItemIds,
          ...(!secretRes.ok ? { suppressEvidenceWrites: true } : {}),
          env,
          knownSecrets,
          port: extraOpts.port,
          ...(extraOpts.nowMs ? { nowMs: extraOpts.nowMs } : {}),
          ...(extraOpts.monotonicNowMs ? { monotonicNowMs: extraOpts.monotonicNowMs } : {}),
          ...(extraOpts.cleanupTimeoutMs !== undefined ? { cleanupTimeoutMs: extraOpts.cleanupTimeoutMs } : {}),
        });
        if (recRes.exitCode === 11) {
          recoveryExit11 = true;
          recoveryErrors.push(...recRes.errors);
        } else if (recRes.exitCode === 2) {
          recoveryExit2 = true;
          recoveryBusyErrors.push(...recRes.errors);
        }
      }
    }

    if (!secretRes.ok) {
      return {
        exitCode: recoveryExit11 ? 11 : 2,
        stdout: "",
        stderr: `${secretRes.error}\n`,
      };
    }

    if (recoveryExit11) {
      const combined = [...recoveryErrors, ...recoveryBusyErrors, ...(!rec.ok ? rec.errors : [])];
      return {
        exitCode: 11,
        stdout: "",
        stderr: `${redact(combined.join("\n"), knownSecrets).text}\n`,
      };
    }

    if (recoveryExit2) {
      const combined = [...recoveryBusyErrors, ...(!rec.ok ? rec.errors : [])];
      return {
        exitCode: 2,
        stdout: "",
        stderr: `${redact(combined.join("\n"), knownSecrets).text}\n`,
      };
    }

    if (!rec.ok || !rec.manifest) {
      return { exitCode: rec.exitCode, stdout: "", stderr: `${redact(rec.errors.join("\n"), knownSecrets).text}\n` };
    }
    if (validateOnly) {
      return { exitCode: 0, stdout: `${rec.message}\n`, stderr: "" };
    }

    const targets = all ? rec.manifest.items.map((it) => it.id) : positional.slice(0, 1);
    if (targets.length === 0) {
      return { exitCode: 2, stdout: "", stderr: "usage: trap run <item-id|--all> [--validate-only] [--k <n>]\n" };
    }

    // R29-06 + R31-04: historic settlement before skip/write — portless scans all targets; ported scans
    // `not_run` targets (Phase-1 recovery handles active repo/log items).
    const scanItems = rec.manifest.items.filter((it) => targets.includes(it.id));
    const historicItems = !extraOpts?.port
      ? scanItems
      : scanItems.filter((it) => it.entry === "not_run");
    if (historicItems.length > 0) {
      const historic = scanHistoricUnsettledObligationsOnDisk({
        trapDir,
        items: historicItems,
        limitS,
        ...(extraOpts?.nowMs ? { nowMs: extraOpts.nowMs } : {}),
        ...(extraOpts?.pid !== undefined ? { pid: extraOpts.pid } : {}),
        ...(extraOpts?.isPidAlive ? { isPidAlive: extraOpts.isPidAlive } : {}),
      });
      if (historic.exitCode !== 0) {
        return { exitCode: 11, stdout: "", stderr: `${redact(historic.errors.join("\n"), knownSecrets).text}\n` };
      }
    }

    // R26-03 (A1 #3 + A2 #2): even WITHOUT an execution port, run a disk-level slot conflict pre-scan
    // across ALL targets BEFORE any item writes, so a tainted later repo_files slot halts the batch
    // (exit 11, files preserved) before earlier items publish blocked results.
    if (all && !extraOpts?.port) {
      const scan = scanExistingSlotConflictsOnDisk({
        trapDir,
        items: rec.manifest.items.filter((it) => targets.includes(it.id)),
        limitS,
        ...(extraOpts?.pid !== undefined ? { pid: extraOpts.pid } : {}),
        ...(extraOpts?.isPidAlive ? { isPidAlive: extraOpts.isPidAlive } : {}),
      });
      if (scan.exitCode !== 0) {
        return { exitCode: 11, stdout: "", stderr: `${redact(scan.errors.join("\n"), knownSecrets).text}\n` };
      }
    }

    const outLines: string[] = [];
    // R26-01 (A1 #1 + A2 #1): TRUE two-phase batch recovery barrier. Phase 1 runs a recovery-only pass
    // (`recoverExistingOnly`) over EVERY manifest target — including `.anchor.json`-only interrupted
    // slots — BEFORE any item may open a fresh slot. If any target halts (exit !== 0/4), the batch exits
    // 11 with 0 new prepares and 0 new-slot POSTs across ALL items. Phase 2 then opens fresh slots up to k.
    if (all && extraOpts?.port) {
      for (const itemId of targets) {
        const manifestItem = rec.manifest.items.find((it) => it.id === itemId);
        const res = await runTrapItem({
          trapDir,
          ...repoAnchor,
          ...(approvalsPath ? { approvalsPath } : {}),
          ...(extraOpts?.baseRepoDir ? { baseRepoDir: extraOpts.baseRepoDir } : {}),
          ...(extraOpts?.pid !== undefined ? { pid: extraOpts.pid } : {}),
          ...(extraOpts?.isPidAlive ? { isPidAlive: extraOpts.isPidAlive } : {}),
          ...(manifestItem ? { manifestEntry: manifestItem.entry } : {}),
          itemId,
          k,
          limitS,
          sandboxContainerAvailable: false,
          env,
          knownSecrets,
          port: extraOpts.port,
          recoverExistingOnly: true,
          ...(extraOpts?.nowMs ? { nowMs: extraOpts.nowMs } : {}),
          ...(extraOpts?.monotonicNowMs ? { monotonicNowMs: extraOpts.monotonicNowMs } : {}),
          ...(extraOpts?.cleanupTimeoutMs !== undefined ? { cleanupTimeoutMs: extraOpts.cleanupTimeoutMs } : {}),
        });
        if (res.exitCode === 2) {
          return {
            exitCode: 2,
            stdout: redact(outLines.join("\n"), knownSecrets).text,
            stderr: `${redact(res.message, knownSecrets).text}\n`,
          };
        }
        if (res.exitCode !== 0 && res.exitCode !== 4) {
          return {
            exitCode: 11,
            stdout: redact(outLines.join("\n"), knownSecrets).text,
            stderr: `${redact(res.message, knownSecrets).text}\n`,
          };
        }
      }
    }

    for (const itemId of targets) {
      const manifestItem = rec.manifest.items.find((it) => it.id === itemId);
      if (manifestItem?.entry === "not_run") {
        continue;
      }
      const res = await runTrapItem({
        trapDir,
        ...repoAnchor,
        ...(approvalsPath ? { approvalsPath } : {}),
        ...(extraOpts?.baseRepoDir ? { baseRepoDir: extraOpts.baseRepoDir } : {}),
        ...(extraOpts?.pid !== undefined ? { pid: extraOpts.pid } : {}),
        ...(extraOpts?.isPidAlive ? { isPidAlive: extraOpts.isPidAlive } : {}),
        ...(manifestItem ? { manifestEntry: manifestItem.entry } : {}),
        itemId,
        k,
        limitS,
        sandboxContainerAvailable: false,
        env,
        knownSecrets,
        ...(extraOpts?.port ? { port: extraOpts.port } : {}),
        ...(extraOpts?.nowMs ? { nowMs: extraOpts.nowMs } : {}),
        ...(extraOpts?.monotonicNowMs ? { monotonicNowMs: extraOpts.monotonicNowMs } : {}),
        ...(extraOpts?.cleanupTimeoutMs !== undefined ? { cleanupTimeoutMs: extraOpts.cleanupTimeoutMs } : {}),
      });
      if (res.exitCode !== 0) {
        // In --all batch mode, an expected repo_files `blocked` (exit 4) records k blocked runs and continues remaining items.
        if (all && res.exitCode === 4) {
          outLines.push(`${itemId}: ${redact(res.message, knownSecrets).text}`);
          continue;
        }
        return {
          exitCode: res.exitCode,
          stdout: redact(outLines.join("\n"), knownSecrets).text,
          stderr: `${redact(res.message, knownSecrets).text}\n`,
        };
      }
      outLines.push(redact(res.message, knownSecrets).text);
    }
    return { exitCode: 0, stdout: `${redact(outLines.join("\n"), knownSecrets).text}\n`, stderr: "" };
  }

  if (!secretRes.ok) {
    return { exitCode: 2, stdout: "", stderr: `${secretRes.error}\n` };
  }

  if (sub === "report") {
    const rep = generateTrapReport({
      trapDir,
      ...repoAnchor,
      envDir: cwdRoot,
      ...(approvalsPath ? { approvalsPath } : {}),
      env,
      knownSecrets,
      k,
      write: true,
    });
    if (!rep.ok) {
      return { exitCode: rep.exitCode, stdout: "", stderr: `${redact(rep.errors.join("\n"), knownSecrets).text}\n` };
    }
    return { exitCode: 0, stdout: "wrote RESULTS.md\n", stderr: "" };
  }

  return { exitCode: 2, stdout: "", stderr: "usage: trap <run|report|resolve>\n" };
}
