// Effect normalisation (state-machine.md「Effect」). The spec names five effect variants and
// the fields of each, but not the field that discriminates them (`enqueue` itself carries a
// `kind`, which is the command kind). So a variant is recognised by an explicit tag when one
// of the common tag fields carries a variant name, otherwise by its fields. An explicit tag
// always wins (tester report QUESTION Q-T-01).

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export type EffectVariant = "need_decision" | "emit" | "enqueue" | "schedule_timer" | "cancel_timer";
const VARIANTS: readonly EffectVariant[] = ["need_decision", "emit", "enqueue", "schedule_timer", "cancel_timer"];
const TAG_FIELDS = ["effect", "type", "op", "tag", "variant", "_tag", "kind"] as const;

export function variantOf(e: Any): EffectVariant {
  for (const tag of TAG_FIELDS) {
    const v = e?.[tag];
    if (VARIANTS.includes(v)) return v as EffectVariant;
  }
  if (e && typeof e === "object") {
    if ("draft" in e) return "emit";
    if ("allowed_tools" in e) return "need_decision";
    if ("idem_key" in e && "payload" in e) return "enqueue";
    if ("due_in_ms" in e) return "schedule_timer";
    if ("key" in e) return "cancel_timer";
  }
  throw new Error(`unrecognised effect ${JSON.stringify(e)}`);
}

/**
 * One readable line per effect with the fields C3-SM-03a compares by hand:
 *   need_decision <phase> a<attempt> s<awaiting_seq> [<allowed_tools sorted>]
 *   emit <type>[:<reason | dimension | failure kind | role | outcome>]
 *   enqueue <idem_key>[{<reason>,<grace_ms>}]
 *   schedule <key> <due_in_ms> <purpose>
 *   cancel <key>
 */
export function summarize(e: Any): string {
  switch (variantOf(e)) {
    case "need_decision":
      return `need_decision ${e.phase} a${e.attempt} s${e.awaiting_seq} [${[...(e.allowed_tools ?? [])].sort().join(",")}]`;
    case "emit": {
      const d = e.draft ?? {};
      const p = d.payload ?? {};
      const extra = d.type === "goal.stopped" ? `:${p.reason}`
        : d.type === "budget.exhausted" ? `:${p.dimension}`
          : d.type === "agent.turn.failed" ? `:${p.kind}`
            : d.type === "task.created" ? `:${p.role}`
              : d.type === "goal.finished" ? `:${p.outcome}` : "";
      return `emit ${d.type}${extra}`;
    }
    case "enqueue": {
      const p = e.payload ?? {};
      const extra = commandKind(e) === "stop_worker" ? `{${p.reason},${p.grace_ms}}` : "";
      return `enqueue ${e.idem_key}${extra}`;
    }
    case "schedule_timer":
      return `schedule ${e.key} ${e.due_in_ms} ${e.purpose}`;
    case "cancel_timer":
      return `cancel ${e.key}`;
  }
}

/**
 * Summaries with every run of consecutive `cancel_timer` effects sorted: the order among
 * several active timers is not specified except in C3-SM-04a/04b, where goal.stopped and the
 * stop commands come first and the cancels last (QUESTION Q-T-02).
 */
export function summarizeAll(effects: readonly Any[]): string[] {
  const out: string[] = [];
  let run: string[] = [];
  const flush = () => {
    out.push(...run.sort());
    run = [];
  };
  for (const e of effects) {
    const s = summarize(e);
    if (s.startsWith("cancel ")) run.push(s);
    else {
      flush();
      out.push(s);
    }
  }
  flush();
  return out;
}

/** The command kind of an `enqueue` (its idempotency key starts with it, R2). */
export const commandKind = (e: Any): string => String(e?.idem_key ?? "").split(":")[0] || e?.kind;

export const ofVariant = (effects: readonly Any[], v: EffectVariant): Any[] => effects.filter((e) => variantOf(e) === v);
export const needDecisions = (effects: readonly Any[]): Any[] => ofVariant(effects, "need_decision");
export const drafts = (effects: readonly Any[], type?: string): Any[] =>
  ofVariant(effects, "emit").map((e) => e.draft).filter((d) => type === undefined || d?.type === type);
export const enqueues = (effects: readonly Any[], kind?: string): Any[] =>
  ofVariant(effects, "enqueue").filter((e) => kind === undefined || commandKind(e) === kind);
export const scheduled = (effects: readonly Any[], key?: string): Any[] =>
  ofVariant(effects, "schedule_timer").filter((e) => key === undefined || e.key === key);
export const cancelled = (effects: readonly Any[], key?: string): Any[] =>
  ofVariant(effects, "cancel_timer").filter((e) => key === undefined || e.key === key);

/** `goal.stopped` / `budget.exhausted` / `task.created` payloads of a draft list, by type. */
export const draftPayloads = (effects: readonly Any[], type: string): Any[] => drafts(effects, type).map((d) => d.payload);

/**
 * `side_effects` of a `goal.stopped` draft as a multiset of `kind:final_state` strings, with
 * the `ref` added for the `pending:<task_id>` rows C3-SM-04 requires for tasks without handle.
 */
export function sideEffectLines(draft: Any): string[] {
  const list: Any[] = draft?.payload?.side_effects ?? [];
  return list
    .map((s: Any) => (s.kind === "process_group" && String(s.ref ?? "").startsWith("pending:") ? `process_group:${s.ref}:${s.final_state}` : `${s.kind}:${s.final_state}`))
    .sort();
}
