// SandboxFactory (C6-FAC-02, C1-ARCH-02, design §2 5.6).
// Explicit registry: `worktree`, `fake`. Unknown kinds (including `container` until c6b) fail with factory_unknown_kind.
// Zero IO in create(); IO happens only when prepare() is called.
import { createFactory, type Factory, type FieldError } from "../../shared-kernel/index.js";
import type { Sandbox, WorktreeSandboxConfig } from "../ports/sandbox.js";
import { createFakeSandbox } from "./fakes/fake-sandbox.js";
import { createWorktreeSandbox } from "./sandbox/worktree-sandbox.js";

function validateWorktreeConfig(config: unknown): FieldError[] {
  if (!config || typeof config !== "object") return [{ path: "/dataDir" }];
  const rec = config as Record<string, unknown>;
  const errors: FieldError[] = [];
  if (typeof rec["dataDir"] !== "string" || rec["dataDir"].length === 0) {
    errors.push({ path: "/dataDir" });
  }
  return errors;
}

export function createSandboxFactory(
  worktreeCreator: (config: WorktreeSandboxConfig) => Sandbox = createWorktreeSandbox,
): Factory<Sandbox> {
  const factory = createFactory<Sandbox>("Sandbox");

  factory.register("worktree", {
    validate: validateWorktreeConfig,
    create(config) {
      const sandbox = worktreeCreator(config as WorktreeSandboxConfig);
      return {
        port: sandbox,
        dispose: () => undefined,
      };
    },
    exampleConfig: () => ({ dataDir: "./data" }),
  });

  factory.register("fake", {
    validate: () => [],
    create() {
      return {
        port: createFakeSandbox(),
        dispose: () => undefined,
      };
    },
    exampleConfig: () => ({}),
  });

  return factory;
}

export const SandboxFactory: Factory<Sandbox> = createSandboxFactory();
