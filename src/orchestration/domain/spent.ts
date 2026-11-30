// C3-VO-01: Immutable Spent value object (non-negative safe integers).
import { InvalidValue } from "../../shared-kernel/index.js";

export interface SpentData {
  readonly tokens: number;
  readonly agent_turns: number;
  readonly worker_runs: number;
  readonly wall_clock_s: number;
}

export type SpentInput = Partial<Record<keyof SpentData, unknown>>;

export interface SpentConstructor {
  new (input?: SpentInput): SpentData;
  (input?: SpentInput): SpentData;
}

function validateNonNegInt(raw: unknown): number {
  if (raw === undefined) return 0;
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isSafeInteger(raw)) {
    throw new InvalidValue("non_integer");
  }
  if (raw < 0) {
    throw new InvalidValue("negative");
  }
  return raw;
}

class SpentImpl implements SpentData {
  readonly tokens: number;
  readonly agent_turns: number;
  readonly worker_runs: number;
  readonly wall_clock_s: number;

  constructor(input: SpentInput = {}) {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new InvalidValue("non_integer");
    }
    this.tokens = validateNonNegInt(input.tokens);
    this.agent_turns = validateNonNegInt(input.agent_turns);
    this.worker_runs = validateNonNegInt(input.worker_runs);
    this.wall_clock_s = validateNonNegInt(input.wall_clock_s);
    Object.freeze(this);
  }
}

function createSpent(input?: SpentInput): SpentData {
  return new SpentImpl(input);
}
createSpent.prototype = SpentImpl.prototype;

export const Spent: SpentConstructor = createSpent as unknown as SpentConstructor;
