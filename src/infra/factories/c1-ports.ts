// C1 port factories. Real and fake kinds both go through createFactory so
// contract tests exercise c1PortFactories.<Port>.create, not the adapters.
import type { Config } from "../config.js";
import { systemClockForTests, type Clock } from "../clock.js";
import { createFlags } from "../flags.js";
import { createLogger, type Logger, type LoggerOptions } from "../logger.js";
import { createSecretProvider, type SecretProvider } from "../secrets.js";
import { createTelemetry, type Telemetry } from "../telemetry.js";
import {
  createFactory,
  createFakeClock,
  createFakeFlags,
  createFakeLogger,
  createFakeSecretProvider,
  createFakeTelemetry,
  type Created,
  type Factory,
  type FieldError,
} from "../../shared-kernel/index.js";

interface FlagsPort {
  isEnabled(name: string): boolean;
  ready: Promise<void>;
}

interface TelemetryConfig {
  mode: "console" | "none";
  sink: { write(line: string): void | Promise<void> };
  known: readonly string[];
}

const OFF_FLAGS = {
  "worker.real": false,
  "sandbox.container": false,
  "review.llm": false,
  "trigger.github": false,
  "workflow.large": false,
  "telemetry.otlp": false,
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function envErrors(config: unknown): FieldError[] {
  if (!isRecord(config) || !isRecord(config.env)) return [{ path: "/env" }];
  return [];
}

function objectErrors(config: unknown): FieldError[] {
  if (!isRecord(config)) return [{ path: "/" }];
  return [];
}

function flagMap(config: unknown): Record<string, boolean> | undefined {
  if (!isRecord(config) || !isRecord(config.flags)) return undefined;
  const flags: Record<string, boolean> = {};
  for (const [name, value] of Object.entries(config.flags)) {
    if (typeof value !== "boolean") return undefined;
    flags[name] = value;
  }
  return flags;
}

function flagErrors(config: unknown): FieldError[] {
  return flagMap(config) ? [] : [{ path: "/flags" }];
}

function telemetryConfig(config: unknown): TelemetryConfig | undefined {
  if (!isRecord(config)) return undefined;
  if (config.mode !== "console" && config.mode !== "none") return undefined;
  if (!isRecord(config.sink) || typeof config.sink.write !== "function") return undefined;
  if (!Array.isArray(config.known)) return undefined;
  return {
    mode: config.mode,
    sink: config.sink as TelemetryConfig["sink"],
    known: config.known as readonly string[],
  };
}

function telemetryErrors(config: unknown): FieldError[] {
  if (!isRecord(config)) return [{ path: "/mode" }];
  if (config.mode !== "console" && config.mode !== "none") return [{ path: "/mode" }];
  if (!isRecord(config.sink) || typeof config.sink.write !== "function") return [{ path: "/sink" }];
  if (!Array.isArray(config.known)) return [{ path: "/known" }];
  return [];
}

function loggerOptions(config: unknown): LoggerOptions | undefined {
  if (!isRecord(config)) return undefined;
  if (!isRecord(config.sink) || typeof config.sink.write !== "function") return undefined;
  if (!Array.isArray(config.known)) return undefined;
  if (typeof config.level !== "string") return undefined;
  return {
    sink: config.sink as unknown as LoggerOptions["sink"],
    known: config.known as readonly string[],
    level: config.level,
  };
}

function loggerErrors(config: unknown): FieldError[] {
  if (!isRecord(config)) return [{ path: "/sink" }];
  if (!isRecord(config.sink) || typeof config.sink.write !== "function") return [{ path: "/sink" }];
  if (!Array.isArray(config.known)) return [{ path: "/known" }];
  if (typeof config.level !== "string") return [{ path: "/level" }];
  return [];
}

function noopDispose(): void {
  return undefined;
}

function freshSink(): { write(): void } {
  return { write() {} };
}

function secretReal(config: unknown): Created<SecretProvider> {
  const env = (config as { env: Record<string, string | undefined> }).env;
  return { port: createSecretProvider(env), start: noopDispose, dispose: noopDispose };
}

function secretFake(config: unknown): Created<SecretProvider> {
  const env = (config as { env: Record<string, string | undefined> }).env;
  return { port: createFakeSecretProvider(env), dispose: noopDispose };
}

function clockReal(): Created<Clock> {
  return { port: systemClockForTests(), dispose: noopDispose };
}

function clockFake(): Created<Clock> {
  return { port: createFakeClock(), dispose: noopDispose };
}

function flagsReal(config: unknown): Created<FlagsPort> {
  let snapshot: Record<string, boolean> | undefined;
  let failure: unknown;
  let started = false;
  let resolveReady: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  return {
    port: {
      ready,
      isEnabled(name: string): boolean {
        if (failure) throw failure instanceof Error ? failure : new Error("flags failed");
        if (!snapshot) throw new Error("flags not ready");
        return snapshot[name] === true;
      },
    },
    // create() stays free of provider setup. The host calls start().
    async start() {
      if (started) {
        await ready;
        if (failure) throw failure instanceof Error ? failure : new Error("flags failed");
        return;
      }
      started = true;
      try {
        const client = await createFlags(config as Config);
        snapshot = { ...client.flagsSnapshot() };
      } catch (error) {
        failure = error;
        throw error instanceof Error ? error : new Error("flags failed");
      } finally {
        resolveReady();
      }
    },
    dispose() {
      if (!started) resolveReady();
      return ready;
    },
  };
}

function flagsFake(config: unknown): Created<FlagsPort> {
  const client = createFakeFlags(flagMap(config) ?? {});
  return {
    port: {
      ready: Promise.resolve(),
      isEnabled: (name) => client.isEnabled(name),
    },
    dispose: noopDispose,
  };
}

function telemetryReal(config: unknown): Created<Telemetry> {
  const parsed = telemetryConfig(config);
  const port = createTelemetry(parsed?.mode ?? "none", {
    sink: parsed?.sink ?? freshSink(),
    known: parsed?.known ?? [],
  });
  return { port, start: noopDispose, dispose: () => port.flush() };
}

function telemetryFake(): Created<Telemetry & { events: unknown[] }> {
  const port = createFakeTelemetry();
  return { port, dispose: () => port.flush() };
}

function loggerReal(config: unknown): Created<Logger> {
  const port = createLogger(loggerOptions(config) ?? { sink: freshSink(), known: [], level: "info" });
  return { port, start: noopDispose, dispose: () => port.flush() };
}

function loggerFake(): Created<Logger & { records: Array<{ msg?: string; goal_id?: string | null }> }> {
  const port = createFakeLogger();
  return {
    port: Object.assign(port, { flush: () => Promise.resolve() }) as unknown as Logger & {
      records: Array<{ msg?: string; goal_id?: string | null }>;
    },
    dispose: noopDispose,
  };
}

function registerPair<T>(
  name: string,
  real: { validate: (config: unknown) => FieldError[]; create: (config: unknown) => Created<T>; exampleConfig: () => unknown },
  fake: { validate: (config: unknown) => FieldError[]; create: (config: unknown) => Created<T>; exampleConfig: () => unknown },
): Factory<T> {
  const factory = createFactory<T>(name);
  factory.register("real", real);
  factory.register("fake", fake);
  return factory;
}

export const c1PortFactories = {
  SecretProvider: registerPair("SecretProvider", {
    validate: envErrors,
    create: secretReal,
    exampleConfig: () => ({ env: {} }),
  }, {
    validate: envErrors,
    create: secretFake,
    exampleConfig: () => ({ env: {} }),
  }),
  Clock: registerPair("Clock", {
    validate: objectErrors,
    create: clockReal,
    exampleConfig: () => ({}),
  }, {
    validate: objectErrors,
    create: clockFake,
    exampleConfig: () => ({}),
  }),
  Flags: registerPair("Flags", {
    validate: flagErrors,
    create: flagsReal,
    exampleConfig: () => ({ flags: { ...OFF_FLAGS } }),
  }, {
    validate: flagErrors,
    create: flagsFake,
    exampleConfig: () => ({ flags: { ...OFF_FLAGS } }),
  }),
  Telemetry: registerPair("Telemetry", {
    validate: telemetryErrors,
    create: telemetryReal,
    exampleConfig: () => ({ mode: "none", sink: freshSink(), known: [] }),
  }, {
    validate: telemetryErrors,
    create: telemetryFake,
    exampleConfig: () => ({ mode: "none", sink: freshSink(), known: [] }),
  }),
  Logger: registerPair("Logger", {
    validate: loggerErrors,
    create: loggerReal,
    exampleConfig: () => ({ sink: freshSink(), known: [], level: "info" }),
  }, {
    validate: loggerErrors,
    create: loggerFake,
    exampleConfig: () => ({ sink: freshSink(), known: [], level: "info" }),
  }),
};
