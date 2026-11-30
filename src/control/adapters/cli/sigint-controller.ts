// Safe SIGINT/SIGTERM coordinator for CLI composition root (A1 #1/#3 / A2 C3/#3).
// While a managed local-ci process group is running, the first SIGINT or SIGTERM aborts it
// and subsequent signals never bypass process-group cleanup confirmation.

export type ManagedStopSignal = "SIGINT" | "SIGTERM";

export interface SigintController {
  readonly signal: AbortSignal;
  beginManagedRun(): void;
  endManagedRun(): void;
  onSigint(): void;
  onSignal(sig: ManagedStopSignal): void;
}

export function createSigintController(opts: {
  readonly exit: (code: number) => void;
  readonly stderr: (chunk: string) => void;
  readonly interruptedExitCode?: number;
  readonly terminatedExitCode?: number;
}): SigintController {
  const sigintExitCode = opts.interruptedExitCode ?? 130;
  const sigtermExitCode = opts.terminatedExitCode ?? sigintExitCode;
  const ac = new AbortController();
  let managedDepth = 0;
  let stopCount = 0;

  const handleSignal = (sig: ManagedStopSignal): void => {
    stopCount += 1;
    if (managedDepth > 0) {
      if (stopCount === 1) {
        ac.abort(sig);
      } else {
        opts.stderr(`${sig} already in progress; waiting for process group cleanup confirmation\n`);
      }
      return;
    }
    opts.exit(sig === "SIGTERM" ? sigtermExitCode : sigintExitCode);
  };

  return {
    get signal(): AbortSignal {
      return ac.signal;
    },
    beginManagedRun(): void {
      managedDepth += 1;
    },
    endManagedRun(): void {
      if (managedDepth > 0) managedDepth -= 1;
    },
    onSigint(): void {
      handleSignal("SIGINT");
    },
    onSignal(sig: ManagedStopSignal): void {
      handleSignal(sig);
    },
  };
}
