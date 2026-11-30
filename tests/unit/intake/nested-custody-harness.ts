// Nested macOS Seatbelt test harness helper (strictly test-only; ZERO production bypasses).
// On non-nested macOS (where /usr/bin/sandbox-exec works) and on Linux (where bwrap PID-ns or
// PR_SET_CHILD_SUBREAPER works), returns `{}` so production OS custody runs with zero mocks.
// ONLY inside a nested macOS Seatbelt sandbox (sandbox-exec exit 71), provides an injected
// `custodyBoundaryProbe` + `confinementWrapper` (matching the R8-02 / R9-03 Ports & Adapters pattern)
// for unit tests whose subject is orthogonal to custody-boundary unavailability (PATH isolation,
// status pipe, post-exec verifyWorkCopy, redaction, etc.). Dedicated R10-05 tests omit this helper
// to prove fail-closed `unsandboxed_custody_unverified` behavior with zero mocks.
import { spawnSync } from "node:child_process";
import { platform } from "node:os";

let cachedCanRunRealCustody: boolean | null = null;

export function canRunRealOsCustody(): boolean {
  if (cachedCanRunRealCustody !== null) return cachedCanRunRealCustody;
  if (platform() === "linux") {
    cachedCanRunRealCustody = true;
    return true;
  }
  if (platform() !== "darwin") {
    cachedCanRunRealCustody = false;
    return false;
  }
  const r = spawnSync(
    "/usr/bin/sandbox-exec",
    [
      "-p",
      '(version 1)\n(allow default)\n(deny mach-lookup (global-name "com.cimedic.custody.probe"))',
      process.execPath,
      "-e",
      "process.exit(0)",
    ],
    { encoding: "utf8", timeout: 3_000 },
  );
  cachedCanRunRealCustody = r.status === 0;
  return cachedCanRunRealCustody;
}

export function nestedCustodyHostConfig(): Record<string, unknown> {
  if (canRunRealOsCustody()) return {};
  return {
    custodyBoundaryProbe: () => ({ available: true, kind: "custom" as const }),
    confinementWrapper: (_scratchDir: string, innerArgv: readonly string[]) => ({
      command: innerArgv[0]!,
      args: innerArgv.slice(1),
    }),
  };
}
