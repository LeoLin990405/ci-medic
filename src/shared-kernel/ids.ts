import { InvalidValue } from "./invalid-value.js";

const BODY = "[0-9A-HJKMNP-TV-Z]{26}";

function defineId(pattern: RegExp, reason: string) {
  class ParsedId {
    readonly #value: string;

    private constructor(value: string) {
      this.#value = value;
    }

    static parse(input: unknown): ParsedId {
      if (typeof input !== "string" || !pattern.test(input)) throw new InvalidValue(reason);
      return new ParsedId(input);
    }

    toString(): string {
      return this.#value;
    }

    toJSON(): string {
      return this.#value;
    }
  }
  return ParsedId;
}

export const GoalId = defineId(new RegExp(`^g_${BODY}$`), "goal_id");
export const TaskId = defineId(new RegExp(`^t_${BODY}$`), "task_id");
export const EventId = defineId(new RegExp(`^e_${BODY}$`), "event_id");
export const OutboxId = defineId(new RegExp(`^o_${BODY}$`), "outbox_id");
export const RequestId = defineId(new RegExp(`^r_${BODY}$`), "request_id");
export const TurnId = defineId(new RegExp(`^turn_${BODY}$`), "turn_id");
export const KillId = defineId(/^kill-[0-9a-f]{32}$/, "kill_id");
