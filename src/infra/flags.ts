// Six flags, evaluated once through OpenFeature. v5 order:
// c-level → worker.real needs sandbox.container → undelivered c6b owners → (caller) conditional keys.
import { randomBytes } from "node:crypto";
import { OpenFeature, TypedInMemoryProvider, type Provider } from "@openfeature/server-sdk";
import { ConfigError, FLAG_NAMES, type Config, type FlagName } from "./config.js";

const C_LEVEL: readonly FlagName[] = ["review.llm", "trigger.github"];
const SECURITY = new Set<FlagName>(["sandbox.container", "worker.real"]);

export interface FlagLogger {
  warn(obj: unknown, msg?: string): void;
}

export interface FlagClient {
  isEnabled(name: string): boolean;
  flagsSnapshot(): Readonly<Record<FlagName, boolean>>;
}

interface FlagSpec {
  variants: { on: true; off: false };
  defaultVariant: "on" | "off";
  disabled: false;
}

function spec(on: boolean): FlagSpec {
  return {
    variants: { on: true, off: false },
    defaultVariant: on ? "on" : "off",
    disabled: false,
  };
}

function memoryProvider(flags: Record<FlagName, boolean>): Provider {
  return new TypedInMemoryProvider({
    "worker.real": spec(flags["worker.real"]),
    "sandbox.container": spec(flags["sandbox.container"]),
    "review.llm": spec(flags["review.llm"]),
    "trigger.github": spec(flags["trigger.github"]),
    "workflow.large": spec(flags["workflow.large"]),
    "telemetry.otlp": spec(flags["telemetry.otlp"]),
  });
}

function withTimeout(work: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ConfigError("flag provider init timeout")), ms);
    work.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        reject(new ConfigError("flag provider init timeout"));
      },
    );
  });
}

export async function createFlags(config: Config, opts?: { provider?: unknown; logger?: FlagLogger }): Promise<FlagClient> {
  const flags = config.flags;
  for (const name of C_LEVEL) {
    if (flags[name]) throw new ConfigError(`flag ${name} not implemented`);
  }
  if (flags["worker.real"] && !flags["sandbox.container"]) throw new ConfigError("worker.real requires sandbox.container");
  if (flags["worker.real"]) throw new ConfigError("worker.real requires c6b");
  if (flags["sandbox.container"]) throw new ConfigError("sandbox.container requires c6b");

  const domain = randomBytes(8).toString("hex");
  const provider = (opts?.provider ?? memoryProvider(flags)) as Provider;
  await withTimeout(Promise.resolve(OpenFeature.setProviderAndWait(domain, provider)), 5000);
  const client = OpenFeature.getClient(domain);
  const resolved = {} as Record<FlagName, boolean>;
  for (const name of FLAG_NAMES) {
    const details = await client.getBooleanDetails(name, false);
    if (details.reason === "ERROR" || details.errorCode) {
      if (SECURITY.has(name)) throw new ConfigError(`flag ${name} evaluation failed`);
      resolved[name] = false;
      opts?.logger?.warn({ flag: name }, "flag_eval_failed");
      continue;
    }
    resolved[name] = details.value === true;
  }
  const snapshot = Object.freeze(resolved);
  return {
    isEnabled(name: string): boolean {
      return snapshot[name as FlagName] === true;
    },
    flagsSnapshot(): Readonly<Record<FlagName, boolean>> {
      return snapshot;
    },
  };
}
