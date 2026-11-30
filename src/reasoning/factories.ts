// AgentRuntimeFactory and LLMProviderFactory built on C1's createFactory helper (D8, C5-FAC-01).
// Returns handles compatible with both C1 Created<T> (`{ port, dispose }`) and C5 design §7
// (`{ runtime|provider, start, dispose }`). Does zero I/O in create(); loads & validates in start().

import { fileURLToPath } from "node:url";
import { createFactory, validator, type Created, type FieldError } from "../shared-kernel/index.js";
import { createFakeAgentRuntime, createFakeLLMProvider, type FakeProviderConfig, type FakeRuntimeConfig } from "./adapters/fake/index.js";
import { isTestProfile } from "./adapters/pi/env-guard.js";
import {
  createAnthropicProvider,
  createDeepSeekProvider,
  createOpenAIProvider,
  type RealProviderConfig,
} from "./adapters/pi/providers.js";
import { createPromptStore } from "./adapters/prompt-store/index.js";
import { createPiAgentRuntime, type DisposableAgentRuntime, type PiRuntimeConfig } from "./adapters/pi/runtime.js";
import { makeAbortedResult, parseAbortReason } from "./domain/turn-result.js";
import {
  createScriptedAgentRuntimeInternal,
  createScriptedProvider,
  type ScriptedProviderConfig,
  type ScriptedRuntimeConfig,
} from "./adapters/pi/scripted.js";
import { BreakerRegistry } from "./application/breaker.js";
import {
  HARD_MAX_ATTEMPT_TIMEOUT_MS,
  HARD_MAX_COUNT_TIMEOUT_MS,
} from "./application/request-wrapper.js";
import type { AgentRuntime, RunTurnInput, RunTurnOptions, TurnRequest } from "./ports/contracts.js";
import type { GoalView, LLMProvider, Logger, SecretProvider, TurnIndexReader } from "./ports/ports.js";

export interface CreatedRuntime extends Created<AgentRuntime> {
  port: AgentRuntime;
  runtime: AgentRuntime;
  start(): Promise<void>;
  dispose(): Promise<void>;
}

export interface CreatedProvider extends Created<LLMProvider> {
  port: LLMProvider;
  provider: LLMProvider;
  start(): Promise<void>;
  dispose(): Promise<void>;
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function hasFn(obj: unknown, key: string): boolean {
  const rec = asObj(obj);
  return rec !== null && typeof rec[key] === "function";
}

const GOAL_VIEW_METHODS = [
  "getGoal",
  "listTasks",
  "getTaskResult",
  "readPointer",
  "readEvent",
  "listEvents",
] as const;

function validateGoalView(obj: Record<string, unknown>, errors: FieldError[]): void {
  for (const method of GOAL_VIEW_METHODS) {
    if (!hasFn(obj["goalView"], method)) errors.push({ path: `/goalView/${method}` });
  }
}

function validateSecrets(obj: Record<string, unknown>, errors: FieldError[]): void {
  if (!hasFn(obj["secrets"], "get")) errors.push({ path: "/secrets/get" });
  if (!hasFn(obj["secrets"], "allValues")) errors.push({ path: "/secrets/allValues" });
}

const LOGGER_METHODS = ["debug", "info", "warn", "error", "child", "flush"] as const;

// R53-05 (A2 #5 / A1 Imp #2): every Logger method the runtime actually calls (including
// logger.warn on artifact_corrupt) must exist at create() time, reported by field path only.
function validateLogger(obj: Record<string, unknown>, errors: FieldError[]): void {
  for (const method of LOGGER_METHODS) {
    if (!hasFn(obj["logger"], method)) errors.push({ path: `/logger/${method}` });
  }
}

function validateTurnIndex(obj: Record<string, unknown>, errors: FieldError[]): void {
  if (!hasFn(obj["turnIndex"], "countTurnsStartedBefore")) {
    errors.push({ path: "/turnIndex/countTurnsStartedBefore" });
  }
  if (!hasFn(obj["turnIndex"], "targetOf")) errors.push({ path: "/turnIndex/targetOf" });
}

function makeNoopLogger(): Logger {
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return logger;
    },
    flush: async () => {},
  };
  return logger;
}

function makeNoopSecrets(): SecretProvider {
  return { get: () => undefined, allValues: () => [] };
}

function makeNoopGoalView(): GoalView {
  return {
    async getGoal() {
      return {
        goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        tenant_id: "default",
        fixture: "example",
        scenario: null,
        origin: "fixture",
        state: "classify",
        objective: "",
        allowed_scope: ["src/**"],
        evidence: [],
        budget: { max_tokens: 10000, max_agent_turns: 5, max_worker_runs: 2, max_wall_clock_s: 300 },
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
      };
    },
    async listTasks() {
      return [];
    },
    async getTaskResult() {
      return null;
    },
    async readPointer() {
      return null;
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
}

function makeNoopTurnIndex(): TurnIndexReader {
  return {
    async countTurnsStartedBefore() {
      return 0;
    },
    async targetOf() {
      return { origin: "fixture", fixture: "example", scenario: null };
    },
  };
}

function validateProviderNumericFields(obj: Record<string, unknown>, errors: FieldError[]): void {
  // R36-04 (A2 #2): discrete token fields must be non-negative SAFE INTEGERS so the input reserve and
  // conservative pre-charge are representable in the safe-integer usage counters; a fractional absolute
  // margin otherwise yields an unrepresentable reserve that fails closed mid-send. margin_pct is a
  // percentage and may stay fractional (it is ceil'd into an integer margin downstream).
  for (const field of ["max_output_tokens", "margin_abs", "guard_tokens"]) {
    const val = obj[field];
    if (val !== undefined && (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0)) {
      errors.push({ path: `/${field}` });
    }
  }
  const marginPct = obj["margin_pct"];
  if (marginPct !== undefined && (typeof marginPct !== "number" || !Number.isFinite(marginPct) || marginPct < 0)) {
    errors.push({ path: "/margin_pct" });
  }
  const countTimeout = obj["count_timeout_ms"];
  if (
    countTimeout !== undefined &&
    (typeof countTimeout !== "number" ||
      !Number.isFinite(countTimeout) ||
      countTimeout <= 0 ||
      countTimeout > HARD_MAX_COUNT_TIMEOUT_MS)
  ) {
    errors.push({ path: "/count_timeout_ms" });
  }
  const attemptTimeout = obj["attempt_timeout_ms"];
  if (
    attemptTimeout !== undefined &&
    (typeof attemptTimeout !== "number" ||
      !Number.isFinite(attemptTimeout) ||
      attemptTimeout <= 0 ||
      attemptTimeout > HARD_MAX_ATTEMPT_TIMEOUT_MS)
  ) {
    errors.push({ path: "/attempt_timeout_ms" });
  }
}

function validateRealProviderConfig(raw: unknown): FieldError[] {
  const obj = asObj(raw);
  if (!obj) return [{ path: "/" }];
  const errors: FieldError[] = [];
  if (typeof obj["model"] !== "string" || obj["model"].trim().length === 0) {
    errors.push({ path: "/model" });
  }
  if (obj["base_url"] !== undefined) {
    if (!isTestProfile() || typeof obj["base_url"] !== "string" || obj["base_url"].length === 0) {
      errors.push({ path: "/base_url" });
    } else {
      try {
        const parsed = new URL(obj["base_url"]);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          errors.push({ path: "/base_url" });
        }
      } catch {
        errors.push({ path: "/base_url" });
      }
    }
  }
  if (obj["fetch"] !== undefined) {
    if (!isTestProfile() || typeof obj["fetch"] !== "function") {
      errors.push({ path: "/fetch" });
    }
  }
  if (obj["pricing"] !== undefined) {
    const p = asObj(obj["pricing"]);
    if (!p) {
      errors.push({ path: "/pricing" });
    } else {
      for (const reqField of ["input", "output"] as const) {
        const v = p[reqField];
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
          errors.push({ path: `/pricing/${reqField}` });
        }
      }
      for (const optField of ["cache_read", "cache_write"] as const) {
        const v = p[optField];
        if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v < 0)) {
          errors.push({ path: `/pricing/${optField}` });
        }
      }
    }
  }
  validateProviderNumericFields(obj, errors);
  return errors;
}

const rawProviderFactory = createFactory<LLMProvider>("LLMProvider");

rawProviderFactory.register("anthropic", {
  validate: validateRealProviderConfig,
  exampleConfig: () => ({ model: "claude-sonnet-4-5" }),
  create(raw) {
    const built = createAnthropicProvider(raw as RealProviderConfig);
    let disposed = false;
    const handle: CreatedProvider = {
      port: built.provider,
      provider: built.provider,
      start: () => built.start(),
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        await built.dispose();
      },
    };
    return handle;
  },
});

rawProviderFactory.register("deepseek", {
  validate: validateRealProviderConfig,
  exampleConfig: () => ({ model: "deepseek-flash" }),
  create(raw) {
    const built = createDeepSeekProvider(raw as RealProviderConfig);
    let disposed = false;
    const handle: CreatedProvider = {
      port: built.provider,
      provider: built.provider,
      start: () => built.start(),
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        await built.dispose();
      },
    };
    return handle;
  },
});

rawProviderFactory.register("openai", {
  validate: validateRealProviderConfig,
  exampleConfig: () => ({ model: "gpt-4o" }),
  create(raw) {
    const built = createOpenAIProvider(raw as RealProviderConfig);
    let disposed = false;
    const handle: CreatedProvider = {
      port: built.provider,
      provider: built.provider,
      start: () => built.start(),
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        await built.dispose();
      },
    };
    return handle;
  },
});

const validateScriptDoc = validator("testing/script.v1.schema.json");

rawProviderFactory.register("scripted", {
  validate(raw) {
    if (raw === undefined) return [];
    const obj = asObj(raw);
    if (!obj) return [{ path: "/" }];
    const errors: FieldError[] = [];
    validateProviderNumericFields(obj, errors);
    if (obj["script"] !== undefined) {
      const checked = validateScriptDoc(obj["script"]);
      if (!checked.ok) {
        errors.push({ path: "/script" });
      }
    }
    if (obj["entry"] !== undefined) {
      const entryObj = asObj(obj["entry"]);
      if (!entryObj || !Array.isArray(entryObj["steps"])) {
        errors.push({ path: "/entry" });
      }
    }
    return errors;
  },
  exampleConfig: () => ({ max_output_tokens: 2048 }),
  create(raw) {
    const built = createScriptedProvider((raw ?? {}) as ScriptedProviderConfig);
    let disposed = false;
    const handle: CreatedProvider = {
      port: built.provider,
      provider: built.provider,
      start: () => built.start(),
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        await built.dispose();
      },
    };
    return handle;
  },
});

rawProviderFactory.register("fake", {
  validate(raw) {
    if (raw === undefined) return [];
    return asObj(raw) ? [] : [{ path: "/" }];
  },
  exampleConfig: () => ({}),
  create(raw) {
    const built = createFakeLLMProvider((raw ?? {}) as FakeProviderConfig);
    let disposed = false;
    const handle: CreatedProvider = {
      port: built.provider,
      provider: built.provider,
      start: () => built.start(),
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        await built.dispose();
      },
    };
    return handle;
  },
});

export const LLMProviderFactory = {
  kinds: (): string[] => rawProviderFactory.kinds(),
  exampleConfig: (kind: string): unknown => rawProviderFactory.exampleConfig(kind),
  create: (kind: string, config: unknown): CreatedProvider =>
    rawProviderFactory.create(kind, config) as CreatedProvider,
};

const rawRuntimeFactory = createFactory<AgentRuntime>("AgentRuntime");

function validateCapFields(obj: Record<string, unknown>, errors: FieldError[]): void {
  if (obj["max_steps"] !== undefined) {
    const v = obj["max_steps"];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 8) {
      errors.push({ path: "/max_steps" });
    }
  }
  if (obj["max_attempts"] !== undefined) {
    const v = obj["max_attempts"];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 16) {
      errors.push({ path: "/max_attempts" });
    }
  }
  if (obj["event_timeout_ms"] !== undefined) {
    const v = obj["event_timeout_ms"];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 2000) {
      errors.push({ path: "/event_timeout_ms" });
    }
  }
}

rawRuntimeFactory.register("pi", {
  validate(raw) {
    const obj = asObj(raw);
    if (!obj) return [{ path: "/" }];
    const errors: FieldError[] = [];
    if (!hasFn(obj["provider"], "stream") || !hasFn(obj["provider"], "countInputTokens")) {
      errors.push({ path: "/provider" });
    }
    validateGoalView(obj, errors);
    if (obj["breakers"] !== undefined && !(obj["breakers"] instanceof BreakerRegistry)) {
      errors.push({ path: "/breakers" });
    }
    validateSecrets(obj, errors);
    validateLogger(obj, errors);
    if (obj["stepExecutor"] !== undefined) errors.push({ path: "/stepExecutor" });
    validateCapFields(obj, errors);
    return errors;
  },
  exampleConfig: () => ({
    provider: createScriptedProvider().provider,
    goalView: makeNoopGoalView(),
    secrets: makeNoopSecrets(),
    logger: makeNoopLogger(),
  }),
  create(raw) {
    const cfg = raw as PiRuntimeConfig;
    const promptStore =
      cfg.promptStore ??
      createPromptStore(cfg.prompts_dir !== undefined ? { prompts_dir: cfg.prompts_dir } : {});
    const built = createPiAgentRuntime({ ...cfg, promptStore });
    let disposed = false;
    let promptReady = false;
    const rawRunTurn = built.runTurn.bind(built);
    built.runTurn = (async (req: RunTurnInput | TurnRequest, opts?: RunTurnOptions) => {
      // R50-03: caller abort reason (kill / turn_timeout / shutdown) outranks the
      // unstarted promptReady gate across both runTurn call signatures (C5-TURN-04a
      // [pre-aborted], C1-CON-16). Zero provider calls, zero events.
      const signal =
        opts?.signal ??
        (req as Partial<RunTurnInput>).signal ??
        undefined;
      if (signal?.aborted) {
        return makeAbortedResult({
          abort_reason: parseAbortReason(signal.reason),
          usage: { input_tokens: 0, output_tokens: 0 },
        });
      }
      // R49-04: missing or corrupt prompt resources fail in start(). A turn that
      // never passed that check cannot call the provider.
      if (!promptReady) {
        return makeAbortedResult({
          abort_reason: "shutdown",
          usage: { input_tokens: 0, output_tokens: 0 },
        });
      }
      if (opts !== undefined) return rawRunTurn(req as TurnRequest, opts);
      return rawRunTurn(req as RunTurnInput);
    }) as DisposableAgentRuntime["runTurn"];
    const handle: CreatedRuntime = {
      port: built,
      runtime: built,
      start: async () => {
        await promptStore.load();
        promptReady = true;
      },
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        await built.dispose();
      },
    };
    return handle;
  },
});

rawRuntimeFactory.register("scripted", {
  validate(raw) {
    const obj = asObj(raw);
    if (!obj) return [{ path: "/" }];
    const errors: FieldError[] = [];
    // R4-09 / R14-03 / R15-03 (A1 #4): Public factory rejects conflicting { script, script_path };
    // callers select one explicit script source (`script_path` OR `script`) and/or `trusted_lock`.
    const hasScriptPathProp = obj["script_path"] !== undefined;
    const hasScriptProp = obj["script"] !== undefined;
    const hasTrustedLockProp = obj["trusted_lock"] !== undefined;
    const validScriptPath =
      typeof obj["script_path"] === "string" && obj["script_path"].trim().length > 0;
    const validScript = asObj(obj["script"]) !== null;
    const validTrustedLock = hasFn(obj["trusted_lock"], "listTrustedScenarios");
    if (hasScriptPathProp && hasScriptProp) {
      errors.push({ path: "/script" });
    }
    if (hasScriptPathProp && !validScriptPath) {
      errors.push({ path: "/script_path" });
    }
    if (hasScriptProp && !validScript) {
      errors.push({ path: "/script" });
    }
    if (hasTrustedLockProp && !validTrustedLock) {
      errors.push({ path: "/trusted_lock" });
    }
    if (!hasScriptPathProp && !hasScriptProp && !hasTrustedLockProp) {
      errors.push({ path: "/script_path" });
    }
    validateTurnIndex(obj, errors);
    validateGoalView(obj, errors);
    if (obj["breakers"] !== undefined && !(obj["breakers"] instanceof BreakerRegistry)) {
      errors.push({ path: "/breakers" });
    }
    validateSecrets(obj, errors);
    validateLogger(obj, errors);
    if (obj["createProvider"] !== undefined) errors.push({ path: "/createProvider" });
    if (obj["provider"] !== undefined) {
      const methodsOk =
        hasFn(obj["provider"], "countInputTokens") && hasFn(obj["provider"], "stream");
      const providerId = asObj(obj["provider"])?.["providerId"];
      // Production may receive only the host-built scripted provider. A named foreign
      // provider is rejected in every profile. An unnamed stub stays test-only.
      if (!methodsOk || (providerId !== undefined && providerId !== "scripted") || (!isTestProfile() && providerId !== "scripted")) {
        errors.push({ path: "/provider" });
      }
    }
    validateCapFields(obj, errors);
    validateProviderNumericFields(obj, errors);
    return errors;
  },
  exampleConfig: () => ({
    script_path: fileURLToPath(new URL("./resources/example-script.json", import.meta.url)),
    turnIndex: makeNoopTurnIndex(),
    goalView: makeNoopGoalView(),
    secrets: makeNoopSecrets(),
    logger: makeNoopLogger(),
  }),
  create(raw) {
    const cfg = raw as ScriptedRuntimeConfig;
    const built = createScriptedAgentRuntimeInternal(cfg, (provCfg) =>
      LLMProviderFactory.create("scripted", provCfg),
    );
    let disposed = false;
    // R51-03: mirror the Pi factory — adjudicate caller abort before any disposed gate
    // across both runTurn signatures (the Scripted runtime also checks signal first).
    const rawRunTurn = built.runtime.runTurn.bind(built.runtime);
    built.runtime.runTurn = (async (req: RunTurnInput | TurnRequest, opts?: RunTurnOptions) => {
      const signal =
        opts?.signal ??
        (req as Partial<RunTurnInput>).signal ??
        undefined;
      if (signal?.aborted) {
        return makeAbortedResult({
          abort_reason: parseAbortReason(signal.reason),
          usage: { input_tokens: 0, output_tokens: 0 },
        });
      }
      if (opts !== undefined) return rawRunTurn(req as TurnRequest, opts);
      return rawRunTurn(req as RunTurnInput);
    }) as DisposableAgentRuntime["runTurn"];
    const handle: CreatedRuntime = {
      port: built.runtime,
      runtime: built.runtime,
      start: () => built.start(),
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        await built.dispose();
      },
    };
    return handle;
  },
});

rawRuntimeFactory.register("fake", {
  validate(raw) {
    if (raw === undefined) return [];
    const obj = asObj(raw);
    if (!obj) return [{ path: "/" }];
    if (obj["results"] !== undefined && !Array.isArray(obj["results"])) {
      return [{ path: "/results" }];
    }
    return [];
  },
  exampleConfig: () => ({ results: [] }),
  create(raw) {
    const built = createFakeAgentRuntime((raw ?? {}) as FakeRuntimeConfig);
    let disposed = false;
    const handle: CreatedRuntime = {
      port: built.runtime,
      runtime: built.runtime,
      start: () => built.start(),
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        await built.dispose();
      },
    };
    return handle;
  },
});

export const AgentRuntimeFactory = {
  kinds: (): string[] => rawRuntimeFactory.kinds(),
  exampleConfig: (kind: string): unknown => rawRuntimeFactory.exampleConfig(kind),
  create: (kind: string, config: unknown): CreatedRuntime =>
    rawRuntimeFactory.create(kind, config) as CreatedRuntime,
};
