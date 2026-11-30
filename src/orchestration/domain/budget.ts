// D3 (C3-BUD-01..03, C3-VO-01): Budget VO, DEFAULT_BUDGET, mergeBudget, R24 token ledger, wall clock.
import { InvalidValue } from "../../shared-kernel/index.js";
import { Spent } from "./spent.js";
import type { SpentData } from "./spent.js";

export type BudgetDimension =
  | "max_tokens"
  | "max_agent_turns"
  | "max_worker_runs"
  | "max_wall_clock_s";

export const BUDGET_DIMENSIONS: readonly BudgetDimension[] = Object.freeze([
  "max_tokens",
  "max_agent_turns",
  "max_worker_runs",
  "max_wall_clock_s",
]);

export interface BudgetData {
  readonly max_tokens: number;
  readonly max_agent_turns: number;
  readonly max_worker_runs: number;
  readonly max_wall_clock_s: number;
}

export interface BudgetConstructor {
  new (input: unknown): BudgetData;
  (input: unknown): BudgetData;
}

export interface BudgetError {
  readonly error: string;
  readonly dimension?: string;
  readonly code: string;
}

export interface TokenLedger {
  readonly reserved: Readonly<Record<string, number>>;
  readonly charged: Readonly<Record<string, number>>;
  readonly settledBy: Readonly<Record<string, "real" | "timer" | "superseded">>;
}

export const DEFAULT_BUDGET: BudgetData = Object.freeze({
  max_tokens: 300_000,
  max_agent_turns: 16,
  max_worker_runs: 6,
  max_wall_clock_s: 1_800,
});

function validateBudgetDimension(
  dim: BudgetDimension,
  raw: unknown,
  ceiling: number,
): number {
  const res = validateDimResult(dim, raw, ceiling);
  if (!res.ok) {
    throw new InvalidValue(res.err.code);
  }
  return res.value;
}

class BudgetImpl implements BudgetData {
  readonly max_tokens: number;
  readonly max_agent_turns: number;
  readonly max_worker_runs: number;
  readonly max_wall_clock_s: number;

  constructor(input: unknown, enforceDefaultCeilings = true) {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new InvalidValue("non_integer");
    }
    const obj = input as Record<string, unknown>;
    const ceilings: BudgetData = enforceDefaultCeilings
      ? DEFAULT_BUDGET
      : {
          max_tokens: Number.MAX_SAFE_INTEGER,
          max_agent_turns: Number.MAX_SAFE_INTEGER,
          max_worker_runs: Number.MAX_SAFE_INTEGER,
          max_wall_clock_s: Number.MAX_SAFE_INTEGER,
        };
    this.max_tokens = validateBudgetDimension(
      "max_tokens",
      obj["max_tokens"],
      ceilings.max_tokens,
    );
    this.max_agent_turns = validateBudgetDimension(
      "max_agent_turns",
      obj["max_agent_turns"],
      ceilings.max_agent_turns,
    );
    this.max_worker_runs = validateBudgetDimension(
      "max_worker_runs",
      obj["max_worker_runs"],
      ceilings.max_worker_runs,
    );
    this.max_wall_clock_s = validateBudgetDimension(
      "max_wall_clock_s",
      obj["max_wall_clock_s"],
      ceilings.max_wall_clock_s,
    );
    Object.freeze(this);
  }
}

function createBudget(input: unknown): BudgetData {
  if (input instanceof BudgetImpl) {
    // Re-check DEFAULT_BUDGET ceilings in case a persisted BudgetImpl had higher limits
    if (
      input.max_tokens <= DEFAULT_BUDGET.max_tokens &&
      input.max_agent_turns <= DEFAULT_BUDGET.max_agent_turns &&
      input.max_worker_runs <= DEFAULT_BUDGET.max_worker_runs &&
      input.max_wall_clock_s <= DEFAULT_BUDGET.max_wall_clock_s
    ) {
      return input;
    }
  }
  return new BudgetImpl(input, true);
}
createBudget.prototype = BudgetImpl.prototype;

export const Budget: BudgetConstructor =
  createBudget as unknown as BudgetConstructor;

// R6 A2-C-04 (C1-CON-05, C3-GOAL-02, C3-REC-01):
// Fold persisted C1-valid goal.received budgets (which may carry higher ceilings such as
// max_agent_turns=20) without throwing budget_above_default, while still rejecting non-integers
// or values < 1. New Goal creation via Budget / mergeBudget / Goal.create keeps DEFAULT_BUDGET caps.
export function rehydrateBudget(input: unknown): BudgetData {
  if (input instanceof BudgetImpl) return input;
  return new BudgetImpl(input, false);
}

function validateDimResult(
  dim: BudgetDimension,
  raw: unknown,
  ceiling: number,
): { ok: true; value: number } | { ok: false; err: BudgetError } {
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isSafeInteger(raw)) {
    return {
      ok: false,
      err: {
        error: `${dim}: must be an integer`,
        dimension: dim,
        code: "non_integer",
      },
    };
  }
  if (raw < 1) {
    return {
      ok: false,
      err: {
        error: `${dim}: must be >= 1`,
        dimension: dim,
        code: "budget_below_minimum",
      },
    };
  }
  if (raw > ceiling) {
    return {
      ok: false,
      err: {
        error: `${dim}: exceeds default (${ceiling})`,
        dimension: dim,
        code: "budget_above_default",
      },
    };
  }
  return { ok: true, value: raw };
}

export function mergeBudget(
  defaults: unknown,
  requested?: unknown,
): BudgetData | BudgetError {
  if (defaults === null || typeof defaults !== "object" || Array.isArray(defaults)) {
    return { error: "defaults must be an object", code: "bad_input" };
  }
  const defObj = defaults as Record<string, unknown>;
  const cleanDefaults: Record<BudgetDimension, number> = {
    max_tokens: DEFAULT_BUDGET.max_tokens,
    max_agent_turns: DEFAULT_BUDGET.max_agent_turns,
    max_worker_runs: DEFAULT_BUDGET.max_worker_runs,
    max_wall_clock_s: DEFAULT_BUDGET.max_wall_clock_s,
  };
  for (const dim of BUDGET_DIMENSIONS) {
    const check = validateDimResult(dim, defObj[dim], DEFAULT_BUDGET[dim]);
    if (!check.ok) return check.err;
    cleanDefaults[dim] = check.value;
  }

  if (requested === undefined) {
    return new Budget(cleanDefaults);
  }
  if (requested === null || typeof requested !== "object" || Array.isArray(requested)) {
    return { error: "budget_request must be an object", code: "bad_input" };
  }
  const reqObj = requested as Record<string, unknown>;
  for (const key of Object.keys(reqObj)) {
    if (!BUDGET_DIMENSIONS.includes(key as BudgetDimension)) {
      return {
        error: `unknown budget dimension: ${key}`,
        dimension: key,
        code: "unknown_dimension",
      };
    }
  }

  const merged: Record<BudgetDimension, number> = { ...cleanDefaults };
  for (const dim of BUDGET_DIMENSIONS) {
    const raw = reqObj[dim];
    if (raw === undefined) continue;
    const check = validateDimResult(dim, raw, cleanDefaults[dim]);
    if (!check.ok) return check.err;
    merged[dim] = check.value;
  }

  return new Budget(merged);
}

export function emptyTokenLedger(): TokenLedger {
  return Object.freeze({
    reserved: Object.freeze({}),
    charged: Object.freeze({}),
    settledBy: Object.freeze({}),
  });
}

function clampNonNegSafeInt(raw: number): number {
  if (typeof raw !== "number" || Number.isNaN(raw)) return 0;
  if (!Number.isFinite(raw)) return raw > 0 ? Number.MAX_SAFE_INTEGER : 0;
  if (raw <= 0) return 0;
  if (raw >= Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER;
  return Math.trunc(raw);
}

export function addSafeInt(a: number, b: number): number {
  const safeA = clampNonNegSafeInt(a);
  const safeB = clampNonNegSafeInt(b);
  if (safeA >= Number.MAX_SAFE_INTEGER - safeB) {
    return Number.MAX_SAFE_INTEGER;
  }
  return safeA + safeB;
}

export function reserveTurnTokens(
  spent: SpentData,
  ledger: TokenLedger,
  budget: BudgetData,
  turnId: string,
  reservedTokens: number,
): { spent: SpentData; ledger: TokenLedger; turnOverrun: boolean } {
  const r = clampNonNegSafeInt(reservedTokens);
  const nextSpent = new Spent({
    tokens: addSafeInt(spent.tokens, r),
    agent_turns: addSafeInt(spent.agent_turns, 1),
    worker_runs: spent.worker_runs,
    wall_clock_s: spent.wall_clock_s,
  });
  const nextLedger: TokenLedger = {
    reserved: { ...ledger.reserved, [turnId]: r },
    charged: { ...ledger.charged, [turnId]: r },
    settledBy: ledger.settledBy,
  };
  return {
    spent: nextSpent,
    ledger: nextLedger,
    turnOverrun: nextSpent.agent_turns > budget.max_agent_turns,
  };
}

export function markTurnSuperseded(
  ledger: TokenLedger,
  turnId: string,
): TokenLedger {
  if (ledger.settledBy[turnId] !== undefined) return ledger;
  return {
    reserved: ledger.reserved,
    charged: ledger.charged,
    settledBy: { ...ledger.settledBy, [turnId]: "superseded" },
  };
}

export function settleTurnTokens(
  spent: SpentData,
  ledger: TokenLedger,
  budget: BudgetData,
  turnId: string,
  usageTokens: number,
  source: "real" | "timer",
): { spent: SpentData; ledger: TokenLedger; tokensExhausted: boolean } {
  const usage = clampNonNegSafeInt(usageTokens);
  const prior = ledger.settledBy[turnId];

  if (prior === undefined) {
    if (source === "timer") {
      // Durable timer failure never refunds reserved tokens.
      return {
        spent,
        ledger: {
          reserved: ledger.reserved,
          charged: ledger.charged,
          settledBy: { ...ledger.settledBy, [turnId]: "timer" },
        },
        tokensExhausted: false,
      };
    }
    const r = ledger.reserved[turnId] ?? 0;
    const nextTokens =
      usage >= r
        ? addSafeInt(spent.tokens, usage - r)
        : Math.max(0, spent.tokens - (r - usage));
    const nextSpent = new Spent({
      tokens: nextTokens,
      agent_turns: spent.agent_turns,
      worker_runs: spent.worker_runs,
      wall_clock_s: spent.wall_clock_s,
    });
    return {
      spent: nextSpent,
      ledger: {
        reserved: ledger.reserved,
        charged: { ...ledger.charged, [turnId]: usage },
        settledBy: { ...ledger.settledBy, [turnId]: "real" },
      },
      tokensExhausted: nextTokens >= budget.max_tokens,
    };
  }

  // Already settled (real), timer-closed, or superseded: never refund, only charge positive excess.
  if (source === "timer") {
    return { spent, ledger, tokensExhausted: false };
  }
  const already = ledger.charged[turnId] ?? 0;
  const extra = usage > already ? usage - already : 0;
  if (extra === 0) {
    return { spent, ledger, tokensExhausted: false };
  }
  const nextTokens = addSafeInt(spent.tokens, extra);
  const nextSpent = new Spent({
    tokens: nextTokens,
    agent_turns: spent.agent_turns,
    worker_runs: spent.worker_runs,
    wall_clock_s: spent.wall_clock_s,
  });
  return {
    spent: nextSpent,
    ledger: {
      reserved: ledger.reserved,
      charged: { ...ledger.charged, [turnId]: addSafeInt(already, extra) },
      settledBy: ledger.settledBy,
    },
    tokensExhausted: nextTokens >= budget.max_tokens,
  };
}

export function chargeWorkerStart(spent: SpentData): SpentData {
  return new Spent({
    tokens: spent.tokens,
    agent_turns: spent.agent_turns,
    worker_runs: addSafeInt(spent.worker_runs, 1),
    wall_clock_s: spent.wall_clock_s,
  });
}

const ISO_UTC_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|([+-])(\d{2}):(\d{2}))$/;

export function parseIsoUtcMs(ts: string): number {
  const m = ISO_UTC_RE.exec(ts);
  if (!m) return Number.NaN;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const fracRaw = m[7] ?? "";
  const ms = fracRaw.length === 0 ? 0 : Number(fracRaw.padEnd(3, "0").slice(0, 3));
  let utcMs = Date.UTC(year, month, day, hour, minute, second, ms);
  const tz = m[8];
  if (tz !== undefined && tz !== "Z") {
    const sign = m[9] === "-" ? -1 : 1;
    const offH = Number(m[10]);
    const offM = Number(m[11]);
    utcMs -= sign * (offH * 60 + offM) * 60_000;
  }
  return utcMs;
}

export function computeWallClockSeconds(
  firstTs: string,
  latestTs: string,
): number {
  const firstMs = parseIsoUtcMs(firstTs);
  const latestMs = parseIsoUtcMs(latestTs);
  if (!Number.isFinite(firstMs) || !Number.isFinite(latestMs)) return 0;
  return Math.max(0, Math.floor((latestMs - firstMs) / 1000));
}
