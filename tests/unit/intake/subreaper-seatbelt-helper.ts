// Shared test-only helper (C7-owned tests/unit/intake/) building a real OS kernel write-denial
// macOS Seatbelt profile when non-nested Seatbelt is available (`canRunRealOsCustody()`), and
// falling back to the Ports & Adapters `custodyWriteIsolationProbe` test seam ONLY inside a
// nested macOS Seatbelt sandbox (where macOS forbids nested `sandbox_init`, exit 71) for
// orthogonal subreaper protocol tests. Dedicated R16-02 fail-closed tests omit this seam so
// the real production `verifySubreaperCustodyWriteDenial` probe executes with zero mocks.
import { mkdirSync, realpathSync } from "node:fs";
import { canRunRealOsCustody } from "./nested-custody-harness.js";

export const MACOS_SANDBOX_EXEC = "/usr/bin/sandbox-exec";

export function canRunRealSeatbeltWriteDenial(): boolean {
  return process.platform === "darwin" && canRunRealOsCustody();
}

export function escapeSeatbeltLiteral(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function buildDenyWriteCustodySeatbeltProfile(custodyStateDir: string): string {
  mkdirSync(custodyStateDir, { recursive: true, mode: 0o700 });
  const canonical = realpathSync(custodyStateDir);
  return `(version 1)\n(allow default)\n(deny file-write* (subpath "${escapeSeatbeltLiteral(canonical)}"))\n`;
}

export function buildPythonWrappedChildCmdSnippet(custodyStateDir: string | undefined): string {
  if (!custodyStateDir || !canRunRealSeatbeltWriteDenial()) {
    return "child_cmd = sys.argv[1:]";
  }
  const profile = buildDenyWriteCustodySeatbeltProfile(custodyStateDir);
  return `child_cmd = [${JSON.stringify(MACOS_SANDBOX_EXEC)}, '-p', ${JSON.stringify(profile)}, *sys.argv[1:]]`;
}

export function subreaperCustodyIsolationHostConfig(): Record<string, unknown> {
  return {
    allowUnconfined: true as const,
    custodyWriteIsolationProbe: () => ({ isolated: true as const }),
  };
}
