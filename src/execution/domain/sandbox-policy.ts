// Pure sandbox derivation & mock-mode validation rules (C6-SBX-01, C1-CON-15, C6-MOCK-01c, design D-6/D-11).
// Delegates base sandbox derivation to C1 shared-kernel `requiredSandbox` and layers C6's
// `worker.real` and `workCopyVerified` guards cleanly on top. Zero IO.
import { requiredSandbox } from "../../shared-kernel/index.js";

export type SandboxKind = "worktree" | "container";

export interface SandboxTargetInput {
  readonly origin: "fixture" | "external";
  readonly workCopyVerified?: boolean;
}

export function deriveRequiredSandbox(
  target: SandboxTargetInput,
  flags: Record<string, boolean>,
): SandboxKind {
  if (requiredSandbox(target, flags) !== "worktree") {
    return "container";
  }
  const workCopyOk = target.workCopyVerified ?? true;
  const workerReal = flags["worker.real"] === true;
  return workCopyOk && !workerReal ? "worktree" : "container";
}

export const KNOWN_MOCK_MODES: ReadonlySet<string> = new Set([
  "patch",
  "hang",
  "hang_ignore_term",
  "crash",
  "edit_tests",
  "out_of_scope",
  "noop",
  "loop_tool",
  "silent_hang",
  "slow_progress",
  "flood_output",
]);

export function isKnownMockMode(mode: string): boolean {
  return KNOWN_MOCK_MODES.has(mode);
}
