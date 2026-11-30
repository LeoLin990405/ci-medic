/** C3 state-machine effect `type` values C4's scheduler/turn fold must recognize. */
const MACHINE_EFFECT_TAGS = new Set([
  "emit",
  "enqueue",
  "schedule_timer",
  "cancel_timer",
  "need_decision",
]);

export function effectTagOf(record: Record<string, unknown>): string | undefined {
  if (typeof record.effect === "string") return record.effect;
  if (typeof record.kind === "string") {
    if (record.kind === "start_timer") return "schedule_timer";
    if (MACHINE_EFFECT_TAGS.has(record.kind)) return record.kind;
  }
  if (typeof record.type === "string" && MACHINE_EFFECT_TAGS.has(record.type)) return record.type;
  return undefined;
}
