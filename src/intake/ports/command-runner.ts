// Port interface for local-ci acceptance command execution (C7-INT-02, C1-ARCH-02).
// Leaf port module: no imports from application or adapters.

export interface ConfinementProbeResult {
  readonly available: boolean;
  readonly selfTestPassed: boolean;
  readonly kind?: "seatbelt" | "bwrap" | "custom" | "none";
  /** Verified canonical absolute path of the confinement binary (e.g. /usr/bin/bwrap) resolved before entering snapshot cwd. */
  readonly binaryPath?: string;
}

export interface CommandRunRequest {
  readonly snapshotDir: string;
  readonly argv: readonly string[];
  readonly expectedArgvSha256: string;
  readonly expectedBaseTree: string;
  readonly scenarioId: string;
  readonly lockEntry?: {
    readonly scenarios?: ReadonlyArray<{
      readonly id?: string;
      readonly base_tree?: string;
      readonly trusted_trees?: readonly string[];
    }>;
  };
  readonly timeoutMs: number;
  readonly env: {
    readonly PATH: string;
    readonly LANG: string;
  };
  /** Optional trusted startup toolchain directory (NEVER sourced from caller env.PATH, R9-01 / A1 C1 / A2 #1). */
  readonly trustedExecDir?: string;
  readonly allowUnconfined?: boolean;
  readonly signal?: AbortSignal;
  readonly dataDir?: string;
  readonly snapshotParent?: string;
  /** Optional per-run working directory for target execution (narrow Seatbelt read allowlist when set). */
  readonly cwd?: string;
  readonly precheckRunId?: string;
  readonly pauseDir?: string;
  readonly knownSecrets?: readonly string[];
  readonly maxOutputBytes?: number;
  readonly onWarning?: (message: string) => void;
  readonly onExecStarted?: (pid: number | null) => void;
  /** Test-only hook invoked after launcher startup / release preparation and before exec. */
  readonly beforeLauncherExecHook?: (snapshotDir: string) => void;
  /** Test-only module path loaded inside confined exec-helper right before final verifyWorkCopy + spawn (NODE_ENV=test only). */
  readonly beforeFinalExecVerifyModule?: string;
}

export type CommandRunResult =
  | { readonly status: "exited"; readonly exitCode: number; readonly output: string; readonly signal?: number }
  | { readonly status: "refused"; readonly code: "snapshot_mismatch" | "argv_mismatch" }
  | { readonly status: "isolation_unavailable" }
  | { readonly status: "timed_out" }
  | { readonly status: "interrupted" }
  | {
      readonly status: "cleanup_unconfirmed";
      readonly cleanupConfirmed: false;
      readonly reason: string;
      readonly pgid?: number;
      readonly runId?: string;
      readonly pendingCleanupPath?: string;
    }
  | { readonly status: "spawn_failed"; readonly message: string };

export interface CommandRunner {
  run(request: CommandRunRequest): Promise<CommandRunResult>;
}
