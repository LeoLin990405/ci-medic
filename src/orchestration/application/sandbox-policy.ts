// Sandbox selection policy delegating to C1 authoritative requiredSandbox (unlocked in c1/dev ad6b657).
import { requiredSandbox as c1RequiredSandbox } from "../../shared-kernel/index.js";
import type { FlagMap } from "../ports/goal-service-ports.js";

export type SandboxKind = "worktree" | "container";

export interface SandboxTargetInput {
  origin: "fixture" | "external";
  workCopyVerified?: boolean;
}

export function requiredSandbox(
  target: SandboxTargetInput,
  flags: Pick<FlagMap, "sandbox.container" | "worker.real">,
): SandboxKind {
  if (target.workCopyVerified === false || flags["worker.real"]) {
    return "container";
  }
  return c1RequiredSandbox(
    { origin: target.origin },
    { "sandbox.container": flags["sandbox.container"] },
  );
}
