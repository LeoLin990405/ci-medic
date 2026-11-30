/** Read-only, allowlisted Goal diagnostics for the operator CLI. */

export interface GoalDiagnosticsLease {
  readonly epoch: number;
  readonly expires_at: string;
  readonly expired: boolean;
}

export interface GoalDiagnosticsOutboxItem {
  readonly id: string;
  readonly kind: string;
  readonly state: "pending" | "running";
  readonly attempts: number;
}

export interface GoalDiagnosticsTimerItem {
  readonly purpose: string;
  readonly generation: number;
  readonly due_at: string;
}

export interface GoalDiagnostics {
  readonly goal_id: string;
  readonly state: string;
  readonly lease: GoalDiagnosticsLease | null;
  readonly outbox: {
    readonly items: readonly GoalDiagnosticsOutboxItem[];
    readonly truncated: boolean;
  };
  readonly timers: {
    readonly items: readonly GoalDiagnosticsTimerItem[];
    readonly truncated: boolean;
  };
}

/**
 * One statement snapshot, scoped by tenant and Goal. The sampled CTEs cap work
 * at 51 rows so the response can show 50 entries plus an honest truncation bit.
 * It uses no locks and returns no holder, timer key/ref, payload, token, error,
 * or artifact path.
 */
export const SQL_GOAL_DIAGNOSTICS = `
WITH selected_goal AS (
  SELECT id, state
  FROM goals
  WHERE id = $1 AND tenant_id = $2
),
lease_view AS (
  SELECT jsonb_build_object(
    'epoch', l.epoch,
    'expires_at', to_char(l.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'expired', l.expires_at <= statement_timestamp()
  ) AS lease
  FROM goal_leases l
  JOIN selected_goal g ON g.id = l.goal_id
  WHERE l.tenant_id = $2
),
outbox_sample AS (
  SELECT o.id, o.kind, o.state, o.attempts,
         row_number() OVER (ORDER BY o.available_at NULLS FIRST, o.id) AS ordinal
  FROM outbox o
  JOIN selected_goal g ON g.id = o.goal_id
  WHERE o.tenant_id = $2 AND o.state IN ('pending', 'running')
  ORDER BY o.available_at NULLS FIRST, o.id
  LIMIT 51
),
outbox_view AS (
  SELECT COALESCE(
           jsonb_agg(jsonb_build_object('id', id, 'kind', kind, 'state', state, 'attempts', attempts) ORDER BY ordinal)
             FILTER (WHERE ordinal <= 50),
           '[]'::jsonb
         ) AS items,
         count(*) > 50 AS truncated
  FROM outbox_sample
),
timer_sample AS (
  SELECT t.purpose, t.generation, t.due_at,
         row_number() OVER (ORDER BY t.due_at, t.purpose, t.generation, t.key) AS ordinal
  FROM timers t
  JOIN selected_goal g ON g.id = t.goal_id
  WHERE t.tenant_id = $2 AND t.cancelled_at IS NULL AND t.fired_at IS NULL
  ORDER BY t.due_at, t.purpose, t.generation, t.key
  LIMIT 51
),
timer_view AS (
  SELECT COALESCE(
           jsonb_agg(jsonb_build_object(
             'purpose', purpose,
             'generation', generation,
             'due_at', to_char(due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
           ) ORDER BY ordinal) FILTER (WHERE ordinal <= 50),
           '[]'::jsonb
         ) AS items,
         count(*) > 50 AS truncated
  FROM timer_sample
)
SELECT g.id AS goal_id,
       g.state,
       (SELECT lease FROM lease_view) AS lease,
       outbox_view.items AS outbox_items,
       outbox_view.truncated AS outbox_truncated,
       timer_view.items AS timer_items,
       timer_view.truncated AS timer_truncated
FROM selected_goal g
CROSS JOIN outbox_view
CROSS JOIN timer_view`;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function safePositiveInt(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function safeNonNegativeInt(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function timestamp(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? value : null;
}

function bool(value: unknown): value is boolean {
  return typeof value === "boolean";
}

/** Reject malformed driver results and construct an allowlisted public view. */
export function decodeGoalDiagnosticsRow(row: Record<string, unknown>, requestedGoalId: string): GoalDiagnostics {
  if (row["goal_id"] !== requestedGoalId || typeof row["state"] !== "string") {
    throw new Error("invalid goal diagnostics row");
  }
  const leaseRow = row["lease"] === null ? null : record(row["lease"]);
  let lease: GoalDiagnosticsLease | null = null;
  if (leaseRow !== null) {
    const epoch = safePositiveInt(leaseRow["epoch"]);
    const expiresAt = timestamp(leaseRow["expires_at"]);
    const expired = leaseRow["expired"];
    if (epoch === null || expiresAt === null || !bool(expired)) throw new Error("invalid goal diagnostics row");
    lease = { epoch, expires_at: expiresAt, expired };
  } else if (row["lease"] !== null) {
    throw new Error("invalid goal diagnostics row");
  }

  const outboxRows = row["outbox_items"];
  const timerRows = row["timer_items"];
  if (!Array.isArray(outboxRows) || !Array.isArray(timerRows) || !bool(row["outbox_truncated"]) || !bool(row["timer_truncated"])) {
    throw new Error("invalid goal diagnostics row");
  }
  const outboxItems: GoalDiagnosticsOutboxItem[] = outboxRows.map((value) => {
    const item = record(value);
    const attempts = safeNonNegativeInt(item?.["attempts"]);
    if (
      item === null || typeof item["id"] !== "string" || typeof item["kind"] !== "string" ||
      (item["state"] !== "pending" && item["state"] !== "running") || attempts === null
    ) throw new Error("invalid goal diagnostics row");
    return { id: item["id"], kind: item["kind"], state: item["state"], attempts };
  });
  const timerItems: GoalDiagnosticsTimerItem[] = timerRows.map((value) => {
    const item = record(value);
    const generation = safePositiveInt(item?.["generation"]);
    const dueAt = timestamp(item?.["due_at"]);
    if (item === null || typeof item["purpose"] !== "string" || generation === null || dueAt === null) {
      throw new Error("invalid goal diagnostics row");
    }
    return { purpose: item["purpose"], generation, due_at: dueAt };
  });
  if (outboxItems.length > 50 || timerItems.length > 50) throw new Error("invalid goal diagnostics row");
  return {
    goal_id: requestedGoalId,
    state: row["state"],
    lease,
    outbox: { items: outboxItems, truncated: row["outbox_truncated"] },
    timers: { items: timerItems, truncated: row["timer_truncated"] },
  };
}
