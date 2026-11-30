// Composition root -> `./reasoning/index.js`. `R37_FAULT=prompt` rejects the prompt load and hangs runtime start.
import { existsSync } from "node:fs";
import { reasoningDouble, log } from "./r7-main-world.js";

const MARKER = "/tmp/r37-secret-marker";
const reasoning = reasoningDouble();
const fault = process.env["R37_FAULT"];

function startupFailure(what: string): Error {
  const secret = process.env["DATABASE_URL"] ?? "";
  return Object.assign(new Error(`${what} ${secret} ${MARKER}`), { exitCode: 78 });
}

class PromptContextBuilder {
  constructor(_deps: unknown) {}
  build(input: unknown) {
    log({ call: "ContextBuilder.build", input });
    return { prompt_version: "p37", system: "s", user: "u" };
  }
}

function failingPromptStore(config: unknown) {
  log({ call: "promptStore.create", config });
  return {
    async load() {
      log({ call: "prompt.load" });
      throw startupFailure("prompt load failed");
    },
  };
}

function waitForFile(file: string | undefined): Promise<void> {
  if (file === undefined) return Promise.resolve();
  return new Promise((resolve) => {
    const poll = (): void => {
      if (existsSync(file)) { resolve(); return; }
      setTimeout(poll, 10);
    };
    poll();
  });
}

const factory = reasoning.AgentRuntimeFactory;
const r38 = process.env["R38_SCENARIO"];
if (r38 === "startup-signal" || r38 === "second-signal") {
  // R38-01: startup is held open until the parent has signalled, then released to prove that a
  // late readiness never flushes the doorbell buffered above.
  const inner = factory.create.bind(factory);
  factory.create = (kind: string, config: unknown) => {
    const created = inner(kind, config);
    const port = created.port as { start?: () => Promise<void> };
    port.start = async () => {
      log({ call: "runtime.start.waiting" });
      await waitForFile(process.env["R38_RELEASE_START"]);
      log({ call: "runtime.start.released" });
    };
    return created;
  };
}
if (fault === "prompt") {
  const inner = factory.create.bind(factory);
  factory.create = (kind: string, config: unknown) => {
    const created = inner(kind, config);
    const port = created.port as { start?: () => Promise<void> };
    const start = port.start?.bind(port);
    port.start = async () => {
      await start?.();
      const timer = setInterval(() => undefined, 60_000);
      void timer;
      return new Promise(() => undefined);
    };
    return created;
  };
}

export const AgentRuntimeFactory = factory;
export const ContextBuilder = fault === "prompt" ? PromptContextBuilder : reasoning.ContextBuilder;
export const LLMProviderFactory = reasoning.LLMProviderFactory;
export const createStoreGoalView = reasoning.createStoreGoalView;
export const createStoreTurnIndex = reasoning.createStoreTurnIndex;
export const createPromptStore = fault === "prompt" ? failingPromptStore : reasoning.createPromptStore;
export const createFileTrustedLockReader = reasoning.createFileTrustedLockReader;
export const createBreakerRegistry = reasoning.createBreakerRegistry;
export const contextId = "reasoning";
