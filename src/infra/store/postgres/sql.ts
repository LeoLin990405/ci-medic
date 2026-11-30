// SQL text for the production store. Lease and claim clocks come from Postgres.

export const SQL_NOW = "SELECT clock_timestamp() AS now";

export const SQL_LOCK_GOALS_TABLE = "LOCK TABLE goals IN SHARE ROW EXCLUSIVE MODE";

export const SQL_FIND_SUBMISSION = `SELECT id, request_hash, state, outcome, stop_reason, objective, target, last_seq, last_hash,
  kill_requested, needs_turn, projection_source, spent, budget, size, source, external_ref
FROM goals WHERE tenant_id = $1 AND source = $2 AND external_ref = $3`;

export const SQL_COUNT_ACTIVE = `SELECT count(*)::int AS n FROM goals
WHERE tenant_id = $1 AND state NOT IN ('finished', 'stopped')`;

export const SQL_LOCK_GOAL = `SELECT id, tenant_id, state, outcome, stop_reason, objective, last_seq, last_hash,
  kill_requested, needs_turn, projection_source, spent, budget, size, request_hash, source, external_ref
FROM goals WHERE id = $1 AND tenant_id = $2 FOR UPDATE`;

// An advance only changes non-key columns. A global kill can enroll this
// Goal through its foreign key while the advance still owns the row.
export const SQL_LOCK_GOAL_FOR_ADVANCE = SQL_LOCK_GOAL.replace("FOR UPDATE", "FOR NO KEY UPDATE");

// Public Goal reads need persisted target/budget and timestamps. Keep this
// projection separate from lease/transaction lock queries.
export const SQL_READ_GOAL_VIEW = `SELECT id, tenant_id, state, outcome, stop_reason, objective, target, budget, spent,
  size, source, external_ref, related_goal_id, last_seq, last_hash, kill_requested, needs_turn,
  projection_source, request_hash, created_at, updated_at
FROM goals WHERE id = $1 AND tenant_id = $2`;

export const SQL_LOCK_GOAL_NOWAIT = "SELECT id FROM goals WHERE id = $1 AND tenant_id = $2 FOR UPDATE NOWAIT";

export const SQL_LOCK_GOAL_SHARE = `SELECT id, tenant_id, state, outcome, stop_reason, objective, last_seq, last_hash,
  kill_requested, needs_turn, projection_source, spent, budget, size, request_hash, source, external_ref
FROM goals WHERE id = $1 AND tenant_id = $2 FOR SHARE`;

export const SQL_GOAL_EXISTS = "SELECT id FROM goals WHERE id = $1 AND tenant_id = $2";

export const SQL_LEASE = `SELECT holder, epoch, expires_at > clock_timestamp() AS live
FROM goal_leases WHERE goal_id = $1 AND tenant_id = $2`;

export const SQL_LEASE_SHARE = `SELECT holder, epoch, expires_at > clock_timestamp() AS live
FROM goal_leases WHERE goal_id = $1 AND tenant_id = $2 FOR SHARE`;

export const SQL_ACQUIRE_LEASE = `INSERT INTO goal_leases (tenant_id, goal_id, holder, epoch, expires_at)
VALUES ($1, $2, $3, 1, clock_timestamp() + ($4 * interval '1 millisecond'))
ON CONFLICT (goal_id) DO UPDATE
SET holder = EXCLUDED.holder,
    epoch = CASE WHEN goal_leases.expires_at <= clock_timestamp() THEN goal_leases.epoch + 1 ELSE goal_leases.epoch END,
    expires_at = clock_timestamp() + ($4 * interval '1 millisecond')
WHERE goal_leases.tenant_id = EXCLUDED.tenant_id
  AND (goal_leases.expires_at <= clock_timestamp() OR goal_leases.holder = EXCLUDED.holder)
RETURNING epoch`;

export const SQL_RENEW_LEASE = `UPDATE goal_leases
SET expires_at = clock_timestamp() + ($4 * interval '1 millisecond')
WHERE goal_id = $1 AND holder = $2 AND epoch = $3 AND tenant_id = $5 AND expires_at > clock_timestamp()
RETURNING epoch`;

export const SQL_RELEASE_LEASE = `UPDATE goal_leases
SET expires_at = clock_timestamp()
WHERE goal_id = $1 AND holder = $2 AND epoch = $3 AND tenant_id = $4
RETURNING epoch`;

export const SQL_REVOKE_LEASE = `UPDATE goal_leases
SET epoch = epoch + 1, expires_at = clock_timestamp()
WHERE goal_id = $1 AND holder = $2 AND epoch = $3 AND tenant_id = $4 AND expires_at > clock_timestamp()
RETURNING epoch`;

export const SQL_NOTIFY = "SELECT pg_notify($1, $2)";

export const SQL_INSERT_EVENT = `INSERT INTO events (
  tenant_id, goal_id, goal_seq, id, ts, task_id, causation_id, type, v, actor,
  payload, payload_sha256, idem_key, prev_hash, hash, fingerprint
) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`;

export const SQL_TOUCH_HEAD = `UPDATE goals
SET last_seq = $2, last_hash = $3, updated_at = clock_timestamp()
WHERE id = $1 AND tenant_id = $4`;

export const SQL_IDEMPOTENT_EVENT = `SELECT tenant_id, goal_id, goal_seq, id, ts, task_id, causation_id, type, v, actor,
  payload, payload_sha256, idem_key, prev_hash, hash, fingerprint
FROM events WHERE goal_id = $1 AND idem_key = $2 AND tenant_id = $3`;

export const SQL_TERMINAL_EVENT = `SELECT 1 FROM events
WHERE goal_id = $1 AND tenant_id = $2 AND type IN ('goal.stopped', 'goal.finished') LIMIT 1`;

export const SQL_LAST_EVENT_ID = `SELECT id FROM events WHERE goal_id = $1 AND tenant_id = $2 ORDER BY goal_seq DESC LIMIT 1`;

export const SQL_EVENT_SEQ = "SELECT 1 FROM events WHERE goal_id = $1 AND goal_seq = $2 AND tenant_id = $3";

export const SQL_SEEN_TYPE = `SELECT 1 FROM events
WHERE goal_id = $1 AND tenant_id = $4 AND type = $2 AND (task_id = $3 OR payload->>'task_id' = $3)
LIMIT 1`;

export const SQL_EXIT_REASON = `SELECT payload->>'reason' AS reason FROM events
WHERE goal_id = $1 AND tenant_id = $2 AND type = 'worker.exited'
  AND (task_id = $3 OR payload->>'task_id' = $3)
  AND payload->>'outbox_id' = $4`;

export const SQL_REAP_CANDIDATES = `SELECT DISTINCT goal_id FROM outbox
WHERE tenant_id = $1
  AND attempts >= 4
  AND state IN ('pending', 'running')
  AND NOT (state = 'running' AND claim_expires_at > clock_timestamp())
ORDER BY goal_id`;

export const SQL_REAP_RECHECK = `SELECT id, goal_id, task_id, kind, attempts, state, spawn_intent_at, slot_held,
  last_error, idem_key, payload, fingerprint, rearm_count, error_code,
  (state = 'running' AND claim_expires_at > clock_timestamp()) AS claim_open
FROM outbox
WHERE goal_id = $1
  AND tenant_id = $2
  AND attempts >= 4
  AND state IN ('pending', 'running')
  AND NOT (state = 'running' AND claim_expires_at > clock_timestamp())
FOR UPDATE`;

export const SQL_BULKHEAD_LOCK = "SELECT pg_advisory_xact_lock(hashtext($1)::bigint)";

export const SQL_RELEASE_SLOT = `UPDATE outbox SET slot_held = false
WHERE id = $1 AND tenant_id = $2 AND kind = 'start_worker'`;

export const SQL_SLOT_COUNT = "SELECT count(*)::int AS n FROM outbox WHERE kind = 'start_worker' AND slot_held";

export const SQL_CLAIM = `SELECT o.id, o.goal_id, o.kind, o.task_id, o.attempts, o.slot_held, o.payload, o.idem_key,
  o.rearm_count, o.spawn_intent_at, o.spawn_host, g.kill_requested,
  (SELECT e.id FROM events e
    WHERE e.tenant_id = o.tenant_id AND e.goal_id = o.goal_id AND e.type = 'outbox.enqueued'
      AND e.payload->>'outbox_id' = o.id
    ORDER BY e.goal_seq DESC
    LIMIT 1) AS enqueued_event_id
FROM outbox o
JOIN goals g ON g.id = o.goal_id AND g.tenant_id = o.tenant_id
WHERE o.tenant_id = $3
  AND o.attempts < 4
  AND o.kind = ANY($1::text[])
  AND (
    (o.state = 'pending' AND (o.available_at IS NULL OR o.available_at <= clock_timestamp()))
    OR (o.state = 'running' AND o.claim_expires_at <= clock_timestamp())
  )
  AND (o.kind <> 'start_worker' OR o.slot_held OR $4::boolean)
ORDER BY CASE WHEN o.kind = 'stop_worker' THEN 0 ELSE 1 END, o.created_at
LIMIT $2
FOR UPDATE OF o SKIP LOCKED`;

/** Rotate an unexpired, non-exhausted stop claim whose COMMIT ack never reached
 * a caller. Attempts stay put. A row locked by another transaction is skipped,
 * never waited on; an expired or over-4-attempts row falls through to the normal
 * claim/reap. Candidate tokens cover every ack-lost rotation. */
export const SQL_HANDOVER_STOP = `WITH target AS (
  SELECT o.id
  FROM outbox o
  WHERE o.id = $3
    AND o.tenant_id = $4
    AND o.kind = 'stop_worker'
    AND o.state = 'running'
    AND o.holder = $5
    AND o.claim_token = ANY($6::text[])
    AND o.attempts <= 4
    AND o.claim_expires_at > clock_timestamp()
  FOR UPDATE OF o SKIP LOCKED
)
UPDATE outbox AS o
SET claim_token = $1,
    claim_expires_at = clock_timestamp() + ($2 * interval '1 millisecond')
FROM target
WHERE o.id = target.id
RETURNING o.id, o.goal_id, o.kind, o.task_id, o.attempts, o.slot_held, o.payload, o.idem_key,
  o.rearm_count, o.spawn_intent_at, o.spawn_host,
  (SELECT g.kill_requested FROM goals g WHERE g.id = o.goal_id AND g.tenant_id = o.tenant_id) AS kill_requested,
  (SELECT e.id FROM events e
    WHERE e.tenant_id = o.tenant_id AND e.goal_id = o.goal_id AND e.type = 'outbox.enqueued'
      AND e.payload->>'outbox_id' = o.id
    ORDER BY e.goal_seq DESC
    LIMIT 1) AS enqueued_event_id,
  to_char(o.claimed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS claimed_at`;

export const SQL_STOP_CANDIDATE_STATUS = `SELECT state, holder, claim_token,
  (claim_expires_at > clock_timestamp()) AS live, attempts
FROM outbox WHERE id = $1 AND tenant_id = $2`;

export const SQL_MARK_CLAIMED = `UPDATE outbox
SET state = 'running',
    attempts = attempts + 1,
    claim_token = $1,
    holder = $2,
    claim_expires_at = clock_timestamp() + ($3 * interval '1 millisecond'),
    claimed_at = clock_timestamp(),
    last_params_sha256 = NULL,
    last_outcome = NULL,
    last_claim_token = NULL,
    slot_held = $4
WHERE id = $5 AND tenant_id = $6
RETURNING to_char(claimed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS claimed_at`;

export const SQL_LOCK_COMMAND = `SELECT id, goal_id, task_id, kind, state, claim_token, attempts, slot_held,
  spawn_intent_at, spawn_host, last_error, error_code, last_outcome, last_params_sha256,
  last_claim_token, idem_key, payload, fingerprint, rearm_count,
  (state = 'running' AND claim_token IS NOT NULL AND claim_expires_at > clock_timestamp()) AS fresh
FROM outbox WHERE id = $1 AND tenant_id = $2 FOR UPDATE`;

export const SQL_PEEK_GOAL = "SELECT goal_id FROM outbox WHERE id = $1 AND tenant_id = $2";

export const SQL_STOP_EXISTS = `SELECT 1 FROM outbox
WHERE goal_id = $1 AND task_id = $2 AND tenant_id = $3 AND kind = 'stop_worker' LIMIT 1`;

export const SQL_COMMAND_BY_KIND = `SELECT id, goal_id, task_id, kind, state, error_code, spawn_intent_at, idem_key
FROM outbox WHERE goal_id = $1 AND task_id = $2 AND kind = $3 AND tenant_id = $4 LIMIT 1`;

export const SQL_COMMAND_BY_IDEM = `SELECT id, goal_id, task_id, kind, state, attempts, rearm_count, fingerprint, idem_key, slot_held
FROM outbox WHERE tenant_id = $1 AND idem_key = $2`;

// Enqueue locks the idempotency row so a second kill cannot re-arm a claim that is still live.
export const SQL_LOCK_COMMAND_BY_IDEM = `SELECT id, goal_id, task_id, kind, state, claim_token, attempts, slot_held,
  spawn_intent_at, spawn_host, last_error, error_code, last_outcome, last_params_sha256,
  last_claim_token, idem_key, payload, fingerprint, rearm_count,
  (state = 'running' AND claim_token IS NOT NULL AND claim_expires_at > clock_timestamp()) AS fresh
FROM outbox WHERE tenant_id = $1 AND idem_key = $2 FOR UPDATE`;

export const SQL_GOAL_COMMANDS = `SELECT id, goal_id, task_id, kind, state, claim_token, attempts, slot_held,
  spawn_intent_at, spawn_host, last_error, error_code, last_outcome, last_params_sha256,
  last_claim_token, idem_key, payload, fingerprint, rearm_count,
  (state = 'running' AND claim_token IS NOT NULL AND claim_expires_at > clock_timestamp()) AS fresh
FROM outbox WHERE goal_id = $1 AND tenant_id = $2 FOR UPDATE`;

export const SQL_ROOT_EVENT = `SELECT id FROM events
WHERE goal_id = $1 AND tenant_id = $2 AND type = 'goal.received' AND goal_seq = 1
ORDER BY goal_seq DESC
LIMIT 1`;

export const SQL_MARK_DEAD = `UPDATE outbox
SET state = 'dead', error_code = $2, last_error = $3, claim_expires_at = clock_timestamp(),
    last_outcome = 'fail', last_params_sha256 = $4, slot_held = $5
WHERE id = $1 AND tenant_id = $6
  AND state = 'running' AND claim_token = $7 AND claim_expires_at > clock_timestamp()
RETURNING id`;

// Reap and an exhausted stop re-arm have no live token. A token predicate would match zero rows.
// R11-06: the store wrote this dead letter itself, so no caller may replay it.
// Clearing both tokens invalidates replay-token matching: a later caller with
// an old token gets stale_claim, never a false replayed:true.
export const SQL_MARK_DEAD_REAP = `UPDATE outbox
SET state = 'dead', error_code = $2, last_error = $3, claim_expires_at = clock_timestamp(),
    last_outcome = 'fail', last_params_sha256 = $4, slot_held = $5,
    claim_token = NULL, last_claim_token = NULL
WHERE id = $1 AND tenant_id = $6
  AND attempts >= 4
  AND NOT (state = 'running' AND claim_expires_at > clock_timestamp())`;

export const SQL_MARK_RETRY = `UPDATE outbox
SET state = 'pending',
    available_at = clock_timestamp() + ($2 * interval '1 millisecond'),
    last_error = $3, last_outcome = 'fail', last_params_sha256 = $4,
    last_claim_token = claim_token, claim_token = NULL, holder = NULL
WHERE id = $1 AND tenant_id = $5
  AND state = 'running' AND claim_token = $6 AND claim_expires_at > clock_timestamp()
RETURNING id`;

export const SQL_MARK_DONE = `UPDATE outbox
SET state = 'done', last_outcome = 'complete', last_params_sha256 = $2, slot_held = $3,
    claim_expires_at = clock_timestamp()
WHERE id = $1 AND tenant_id = $4
  AND state = 'running' AND claim_token = $5 AND claim_expires_at > clock_timestamp()
RETURNING id`;

export const SQL_MARK_SPAWN = `UPDATE outbox
SET spawn_intent_at = clock_timestamp(), spawn_host = $2
WHERE id = $1 AND tenant_id = $3 AND spawn_intent_at IS NULL
  AND state = 'running' AND claim_token = $4 AND claim_expires_at > clock_timestamp()
RETURNING id`;

export const SQL_INSERT_COMMAND = `INSERT INTO outbox (
  tenant_id, id, goal_id, task_id, kind, state, payload, idem_key, attempts,
  claim_token, claim_expires_at, claimed_at, holder, available_at, last_claim_token,
  last_outcome, last_params_sha256, fingerprint, slot_held, spawn_intent_at, spawn_host,
  error_code, last_error, rearm_count, created_at
) VALUES (
  $1,$2,$3,$4,$5,'pending',$6,$7,0,
  NULL,NULL,NULL,NULL,NULL,NULL,
  NULL,NULL,$8,false,NULL,NULL,
  NULL,NULL,0,clock_timestamp()
)`;

export const SQL_REARM_STOP = `UPDATE outbox
SET state = 'pending', attempts = 0, rearm_count = rearm_count + 1,
    available_at = clock_timestamp(), claim_token = NULL, holder = NULL,
    claim_expires_at = NULL, last_outcome = NULL, last_params_sha256 = NULL
WHERE id = $1 AND tenant_id = $2`;

export const SQL_WORKER_TASKS = `SELECT DISTINCT task_id FROM outbox
WHERE goal_id = $1 AND tenant_id = $2 AND kind = 'start_worker'`;

export const SQL_STOP_TASKS = `SELECT id, goal_id, task_id, kind, state, attempts, claim_expires_at,
  slot_held, spawn_intent_at, last_error, error_code, idem_key, payload, fingerprint, rearm_count,
  (claim_expires_at > clock_timestamp()) AS lease_live
FROM outbox
WHERE goal_id = $1 AND tenant_id = $2 AND kind = 'stop_worker'
FOR UPDATE`;

export const SQL_KILL_LOOKUP = `SELECT kill_id, scope, target, actor, state, request_id,
  request_role, request_action, created_at
FROM kill_requests WHERE kill_id = $1 AND tenant_id = $2`;

export const SQL_KILL_LOCK = `${SQL_KILL_LOOKUP} FOR UPDATE`;

export const SQL_KILL_INSERT = `INSERT INTO kill_requests (
  tenant_id, kill_id, scope, target, actor, state, request_id, request_role, request_action, created_at
) VALUES ($1, $2, $3, $4, $5, 'registered', $6, $7, $8, clock_timestamp())
ON CONFLICT (kill_id) DO NOTHING`;

export const SQL_KILL_CONTEXT_FILL = `UPDATE kill_requests
SET request_id = COALESCE(request_id, $3),
    request_role = COALESCE(request_role, $4),
    request_action = COALESCE(request_action, $5)
WHERE tenant_id = $1 AND kill_id = $2 AND state = 'registered'
  AND (request_id IS NULL OR request_role IS NULL OR request_action IS NULL)
RETURNING request_id, request_role, request_action`;

export const SQL_KILL_CONTEXT_RESTORE = `UPDATE kill_requests
SET request_id = COALESCE(request_id, $3),
    request_role = COALESCE(request_role, $4),
    request_action = COALESCE(request_action, $5)
WHERE tenant_id = $1 AND kill_id = $2 AND state = 'members_fixed'
RETURNING request_id, request_role, request_action`;

export const SQL_KILL_AUDIT_LOOKUP = `SELECT role, action, target, request_id
FROM operator_audit
WHERE tenant_id = $1 AND kill_id = $2 AND target = $3
ORDER BY ts DESC, id DESC LIMIT 1`;

export const SQL_KILL_COMPLETE = `UPDATE kill_requests
SET state = 'completed', completed_at = clock_timestamp()
WHERE kill_id = $1 AND tenant_id = $2 AND scope = 'goal' AND state = 'registered'`;

export const SQL_KILL_GLOBAL_GOALS = `SELECT g.id
FROM goals g
WHERE g.tenant_id = $1
  AND (
    g.state NOT IN ('finished', 'stopped')
    OR EXISTS (
      SELECT 1 FROM outbox o
      WHERE o.tenant_id = g.tenant_id AND o.goal_id = g.id AND o.kind = 'start_worker'
        AND NOT EXISTS (
          SELECT 1 FROM events e
          WHERE e.tenant_id = o.tenant_id AND e.goal_id = o.goal_id
            AND e.task_id = o.task_id AND e.type = 'worker.exited'
        )
    )
  )
ORDER BY g.id`;

export const SQL_KILL_GLOBAL_MEMBERS_FIXED = `UPDATE kill_requests SET state = 'members_fixed'
WHERE tenant_id = $1 AND kill_id = $2 AND scope = 'global' AND state = 'registered'`;

export const SQL_KILL_GLOBAL_ADMISSION_PENDING = `SELECT 1 FROM kill_requests
WHERE tenant_id = $1 AND scope = 'global' AND state = 'members_fixed' LIMIT 1`;

export const SQL_KILL_MEMBER_INSERT = `INSERT INTO kill_request_goals (tenant_id, kill_id, goal_id)
VALUES ($1, $2, $3) ON CONFLICT (kill_id, goal_id) DO NOTHING`;

export const SQL_KILL_FLAG_MANY = `UPDATE goals SET kill_requested = true, updated_at = clock_timestamp()
WHERE tenant_id = $1 AND id = ANY($2::text[])`;

export const SQL_KILL_GLOBAL_EFFECTIVE = `UPDATE kill_requests
SET state = 'effective', completed_at = NULL
WHERE tenant_id = $1 AND kill_id = $2 AND scope = 'global' AND state IN ('registered', 'members_fixed')`;

export const SQL_KILL_LOCK_GOALS = `SELECT id FROM goals
WHERE tenant_id = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE`;

export const SQL_KILL_TAKEOVER_AUTH = `SELECT 1 AS authorized
FROM kill_requests k
WHERE k.tenant_id = $1 AND k.kill_id = $2 AND (
  (k.scope = 'goal' AND k.target = $3)
  OR (k.scope = 'global' AND k.state IN ('members_fixed', 'effective', 'completed') AND EXISTS (
    SELECT 1 FROM kill_request_goals g
    WHERE g.tenant_id = k.tenant_id AND g.kill_id = k.kill_id AND g.goal_id = $3
  ))
)`;

export const SQL_KILL_TAKEOVER_LEASE = `INSERT INTO goal_leases (tenant_id, goal_id, holder, epoch, expires_at)
VALUES ($1, $2, $3, 1, clock_timestamp() + ($4 * interval '1 millisecond'))
ON CONFLICT (goal_id) DO UPDATE
SET holder = EXCLUDED.holder, epoch = goal_leases.epoch + 1, expires_at = EXCLUDED.expires_at
WHERE goal_leases.tenant_id = EXCLUDED.tenant_id
RETURNING epoch`;

export const SQL_KILL_MEMBER_ROWS = `SELECT goal_id, processed_at FROM kill_request_goals
WHERE tenant_id = $1 AND kill_id = $2 ORDER BY goal_id`;

export const SQL_KILL_MEMBER_LOCK = `SELECT goal_id, processed_at FROM kill_request_goals
WHERE tenant_id = $1 AND kill_id = $2 AND goal_id = $3 FOR UPDATE`;

export const SQL_KILL_MEMBERS = `SELECT goal_id FROM kill_request_goals
WHERE tenant_id = $1 AND kill_id = $2 ORDER BY goal_id`;

export const SQL_KILL_PENDING_MEMBERS = `SELECT goal_id FROM kill_request_goals
WHERE tenant_id = $1 AND kill_id = $2 AND processed_at IS NULL ORDER BY goal_id`;

export const SQL_KILL_MEMBER_COMPLETE = `UPDATE kill_request_goals
SET processed_at = clock_timestamp()
WHERE tenant_id = $1 AND kill_id = $2 AND goal_id = $3 AND processed_at IS NULL
RETURNING goal_id`;

export const SQL_KILL_GLOBAL_COMPLETE = `UPDATE kill_requests k
SET state = 'completed', completed_at = clock_timestamp()
WHERE k.tenant_id = $1 AND k.kill_id = $2 AND k.scope = 'global' AND k.state = 'effective'
  AND NOT EXISTS (
    SELECT 1 FROM kill_request_goals g
    WHERE g.tenant_id = k.tenant_id AND g.kill_id = k.kill_id AND g.processed_at IS NULL
  )`;

export const SQL_LIST_INCOMPLETE_KILLS = `SELECT k.kill_id, k.scope, k.state, k.created_at,
  CASE WHEN k.scope = 'goal' THEN ARRAY[k.target]::text[]
       ELSE COALESCE(array_agg(g.goal_id ORDER BY g.goal_id) FILTER (WHERE g.processed_at IS NULL), ARRAY[]::text[])
  END AS pending_goal_ids
FROM kill_requests k
LEFT JOIN kill_request_goals g ON g.tenant_id = k.tenant_id AND g.kill_id = k.kill_id
WHERE k.tenant_id = $1 AND k.state <> 'completed'
GROUP BY k.kill_id, k.scope, k.target, k.state, k.created_at
ORDER BY k.created_at, k.kill_id`;

export const SQL_KILL_FLAG = `UPDATE goals
SET kill_requested = true, updated_at = clock_timestamp()
WHERE id = $1 AND tenant_id = $2`;

export const SQL_LOCK_TIMEOUT = "SELECT set_config('lock_timeout', '500ms', true)";

export const SQL_KILL_MEMBER_WAIT_TIMEOUT = "SELECT set_config('lock_timeout', $1 || 'ms', true)";

export const SQL_TAKEOVER_LOCK_TIMEOUT = "SELECT set_config('lock_timeout', $1 || 'ms', true)";

export const SQL_ADVANCE_TX_GUARD = "SELECT set_config('application_name', $1, true)";

/** The candidate lookup and signal run together, outside the waiting transaction. */
export const SQL_INTERRUPT_KILL_BLOCKER = `SELECT pg_terminate_backend(blocker.pid) AS terminated
FROM pg_stat_activity blocker
WHERE blocker.pid = ANY(pg_blocking_pids($4::integer))
  AND blocker.datname = current_database()
  AND blocker.usename = current_user
  AND starts_with(blocker.application_name, $5)
  AND blocker.xact_start <= clock_timestamp() - ($6::double precision * interval '1 millisecond')
  AND EXISTS (${SQL_KILL_TAKEOVER_AUTH})`;

export const SQL_APP_NAME = "SELECT set_config('application_name', $1, false)";

export const SQL_STATEMENT_TIMEOUT = "SELECT set_config('statement_timeout', '5000', false)";

export const SQL_CANCEL_BACKEND = "SELECT pg_cancel_backend($1) AS cancelled";

export const SQL_IDLE_TX_TIMEOUT = "SELECT set_config('idle_in_transaction_session_timeout', '10000', false)";

export const SQL_BLOB_LOCK = "SELECT pg_advisory_xact_lock(hashtext($1)::bigint)";

// blob_leases and artifacts are keyed only by sha256. The shared disk cap and
// reclaim stay global. A goal sees a blob only through artifact_refs.tenant_id.
export const SQL_RECLAIM_CANDIDATES = `SELECT sha256, byte_size FROM blob_leases
WHERE reclaimed = false
  AND leased_until <= clock_timestamp()
  AND NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.sha256 = blob_leases.sha256)
ORDER BY sha256`;

export const SQL_RECLAIM_ONE = `UPDATE blob_leases
SET reclaimed = true
WHERE sha256 = $1
  AND reclaimed = false
  AND leased_until <= clock_timestamp()
  AND NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.sha256 = blob_leases.sha256)
RETURNING sha256`;

export const SQL_UNREF_BYTES = `SELECT COALESCE(SUM(byte_size), 0)::bigint AS n FROM blob_leases l
WHERE l.reclaimed = false
  AND l.byte_size > 0
  AND NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.sha256 = l.sha256)`;

export const SQL_LEASE_SIZE = "SELECT byte_size FROM blob_leases WHERE sha256 = $1 AND reclaimed = false";

export const SQL_LEASE_PRESENT = "SELECT reclaimed FROM blob_leases WHERE sha256 = $1";

// Publish checks the database clock while the quota and per-sha locks are held.
// Reclaim keeps SQL_LEASE_PRESENT: an expired row that is not yet reclaimed
// must not be deleted just because this filtered read matches nothing.
export const SQL_BLOB_LEASE_LIVE = `SELECT sha256 FROM blob_leases
WHERE sha256 = $1
  AND reclaimed = false
  AND leased_until > clock_timestamp()`;

export const SQL_INSERT_ARTIFACT = `INSERT INTO artifacts (tenant_id, sha256, byte_size, written_at)
VALUES ($1, $2, $3, clock_timestamp())
ON CONFLICT (sha256) DO NOTHING`;

// putBlob proved possession of the bytes, so the lease row's tenant_id follows
// the last uploader. It authorizes nothing: one row per sha256 cannot speak for
// every tenant that uploaded it.
export const SQL_BLOB_LEASE = `INSERT INTO blob_leases (tenant_id, sha256, leased_until, byte_size, reclaimed)
VALUES ($1, $2, clock_timestamp() + interval '10 minutes', $3, false)
ON CONFLICT (sha256) DO UPDATE SET
  tenant_id = EXCLUDED.tenant_id,
  leased_until = clock_timestamp() + interval '10 minutes',
  byte_size = EXCLUDED.byte_size,
  reclaimed = false`;

// One row per (tenant, sha256). A new upload reactivates a row that reclaim retired.
export const SQL_BLOB_UPLOAD = `INSERT INTO blob_tenant_uploads (tenant_id, sha256)
VALUES ($1, $2)
ON CONFLICT (tenant_id, sha256) DO UPDATE SET reclaimed = false, uploaded_at = clock_timestamp()`;

// Physical reclaim ends every tenant's authorization for that sha. The
// application role has no DELETE on any table (C2-PRIV-01), so the rows are
// retired in place, the way blob_leases.reclaimed retires the lease.
export const SQL_BLOB_UPLOAD_RECLAIM = `UPDATE blob_tenant_uploads
SET reclaimed = true
WHERE sha256 = $1 AND reclaimed = false`;

// GC recheck under the per-sha lock (R12-03): a live upload means a re-upload
// owns these bytes again, even before its artifacts row commits.
export const SQL_BLOB_UPLOAD_LIVE = "SELECT tenant_id FROM blob_tenant_uploads WHERE sha256 = $1 AND reclaimed = false LIMIT 1";

// Read under the per-sha lock. An upload whose lease is not reclaimed may seal
// even after the lease expired: reclaim has not run, so the file is still on
// disk and verifiedSize() checks it ([gc-vs-create], commit first). artifacts
// keeps one row per sha256 with its first tenant, so only a ref of this
// tenant counts.
export const SQL_BLOB_TENANT = `SELECT 1 FROM blob_tenant_uploads u
JOIN blob_leases l ON l.sha256 = u.sha256
WHERE u.sha256 = $1 AND u.tenant_id = $2 AND u.reclaimed = false AND l.reclaimed = false
UNION ALL
SELECT 1 FROM artifact_refs WHERE sha256 = $1 AND tenant_id = $2
LIMIT 1`;

export const SQL_ARTIFACT_ROW = "SELECT byte_size FROM artifacts WHERE sha256 = $1";

export const SQL_INSERT_REF = `INSERT INTO artifact_refs (tenant_id, goal_id, sha256, kind)
VALUES ($1, $2, $3, $4)
ON CONFLICT DO NOTHING`;

export const SQL_FIND_REF = `SELECT 1 FROM artifact_refs WHERE goal_id = $1 AND sha256 = $2 AND kind = $3 AND tenant_id = $4`;

export const SQL_FIND_REF_ANY = "SELECT 1 FROM artifact_refs WHERE goal_id = $1 AND sha256 = $2 AND tenant_id = $3";

export const SQL_HEARTBEAT = `INSERT INTO host_heartbeats (tenant_id, host_id, beat_at)
VALUES ($1, $2, clock_timestamp())
ON CONFLICT (host_id) DO UPDATE SET beat_at = clock_timestamp()
WHERE host_heartbeats.tenant_id = EXCLUDED.tenant_id`;

export const SQL_SCHEDULER_ALIVE = `SELECT 1 FROM host_heartbeats
WHERE tenant_id = $1 AND beat_at > clock_timestamp() - ($2 * interval '1 second')
LIMIT 1`;

export const SQL_RECENT_EVENTS = `SELECT count(*)::int AS n FROM events
WHERE goal_id = $1
  AND tenant_id = $4
  AND ts >= clock_timestamp() - ($2 * interval '1 second')
  AND NOT (type = ANY($3::text[]))`;

export const SQL_CURSOR = "SELECT seq FROM cursors WHERE goal_id = $1 AND consumer = $2 AND tenant_id = $3";

export const SQL_ADVANCE_CURSOR = `INSERT INTO cursors (tenant_id, goal_id, consumer, seq)
VALUES ($1, $2, $3, $4)
ON CONFLICT (goal_id, consumer) DO UPDATE SET seq = EXCLUDED.seq
WHERE cursors.seq < EXCLUDED.seq AND cursors.tenant_id = EXCLUDED.tenant_id`;

export const SQL_DEAD_LETTER = `INSERT INTO dead_letters (
  tenant_id, goal_id, consumer, goal_seq, detector, created_at
) VALUES ($1, $2, $3, $4, $5, clock_timestamp())
ON CONFLICT DO NOTHING`;

export const SQL_DEAD_LETTER_EXISTS = `SELECT 1 FROM dead_letters
WHERE goal_id = $1 AND consumer = $2 AND goal_seq = $3 AND tenant_id = $4`;

export const SQL_DELIVERY = `INSERT INTO event_deliveries (
  tenant_id, goal_id, consumer, goal_seq, count, first_at, last_at
) VALUES ($1, $2, $3, $4, 1, clock_timestamp(), clock_timestamp())
ON CONFLICT (goal_id, consumer, goal_seq) DO UPDATE
SET count = event_deliveries.count + 1, last_at = clock_timestamp()
WHERE event_deliveries.tenant_id = EXCLUDED.tenant_id
RETURNING count`;

export const SQL_DELIVERY_COUNT = `SELECT count FROM event_deliveries
WHERE goal_id = $1 AND consumer = $2 AND goal_seq = $3 AND tenant_id = $4`;

export const SQL_INSERT_AUDIT = `INSERT INTO operator_audit (
  tenant_id, id, role, action, target, request_id, kill_id, ts
) VALUES ($1,$2,$3,$4,$5,$6,$7, clock_timestamp())`;

export const SQL_TASK_OWNER = `SELECT goal_id FROM tasks WHERE id = $1 AND tenant_id = $2 FOR UPDATE`;

export const SQL_UPSERT_TASK = `INSERT INTO tasks (
  tenant_id, id, goal_id, role, step_id, plan_version, executor, objective,
  scope_globs, state, attempt, retry_of, result, failure
) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13::jsonb,$14)
ON CONFLICT (id) DO UPDATE SET
  role = EXCLUDED.role, step_id = EXCLUDED.step_id, plan_version = EXCLUDED.plan_version,
  executor = EXCLUDED.executor, objective = EXCLUDED.objective, scope_globs = EXCLUDED.scope_globs,
  state = EXCLUDED.state, attempt = EXCLUDED.attempt, retry_of = EXCLUDED.retry_of,
  result = EXCLUDED.result, failure = EXCLUDED.failure
WHERE tasks.tenant_id = EXCLUDED.tenant_id AND tasks.goal_id = EXCLUDED.goal_id
RETURNING id`;

export const SQL_TIMER = `SELECT generation, cancelled_at, fired_at FROM timers WHERE goal_id = $1 AND key = $2 AND tenant_id = $3`;

export const SQL_UPSERT_TIMER = `INSERT INTO timers (tenant_id, goal_id, key, generation, due_at, purpose, ref)
VALUES ($1, $2, $3, 1, clock_timestamp() + ($4 * interval '1 millisecond'), $5, $6)
ON CONFLICT (goal_id, key) DO UPDATE SET
  generation = timers.generation + 1,
  due_at = EXCLUDED.due_at,
  purpose = EXCLUDED.purpose,
  ref = EXCLUDED.ref,
  cancelled_at = NULL,
  fired_at = NULL
WHERE timers.tenant_id = EXCLUDED.tenant_id
RETURNING generation`;

export const SQL_CANCEL_TIMER = `UPDATE timers SET cancelled_at = clock_timestamp()
WHERE goal_id = $1 AND key = $2 AND tenant_id = $3 AND cancelled_at IS NULL`;

export const SQL_FIRE_TIMER = `UPDATE timers SET fired_at = clock_timestamp()
WHERE goal_id = $1 AND key = $2 AND generation = $3 AND tenant_id = $4 AND cancelled_at IS NULL AND fired_at IS NULL`;

export const SQL_DUE_TIMERS = `SELECT key, generation, purpose, ref FROM timers
WHERE goal_id = $1 AND tenant_id = $2 AND cancelled_at IS NULL AND fired_at IS NULL AND due_at <= clock_timestamp()`;

export const SQL_LIST_ADVANCE = `SELECT g.id FROM goals g
LEFT JOIN goal_leases l ON l.goal_id = g.id AND l.tenant_id = g.tenant_id
LEFT JOIN cursors c ON c.goal_id = g.id AND c.consumer = 'scheduler' AND c.tenant_id = g.tenant_id
WHERE g.tenant_id = $1
  AND g.state NOT IN ('finished', 'stopped')
  AND (l.goal_id IS NULL OR l.expires_at <= clock_timestamp() OR l.holder = $2)
  AND (
    COALESCE(c.seq, 0) < g.last_seq
    OR g.kill_requested
    OR g.needs_turn
    OR EXISTS (
      SELECT 1 FROM timers t
      WHERE t.goal_id = g.id AND t.tenant_id = g.tenant_id AND t.cancelled_at IS NULL AND t.fired_at IS NULL
        AND t.due_at <= clock_timestamp()
    )
  )
ORDER BY g.updated_at, g.id
LIMIT $3`;

export const SQL_LIST_KILL_PENDING = `SELECT g.id FROM goals g
WHERE g.tenant_id = $1
  AND (
    (
      g.kill_requested
      AND NOT EXISTS (
        SELECT 1 FROM events e WHERE e.goal_id = g.id AND e.tenant_id = g.tenant_id AND e.type = 'goal.stopped'
      )
    )
    OR EXISTS (
      SELECT 1 FROM kill_requests k
      WHERE k.tenant_id = g.tenant_id
        AND k.scope = 'goal'
        AND k.target = g.id
        AND k.state = 'registered'
    )
    OR EXISTS (
      SELECT 1 FROM kill_request_goals kg
      JOIN kill_requests k ON k.tenant_id = kg.tenant_id AND k.kill_id = kg.kill_id
      WHERE kg.tenant_id = g.tenant_id AND kg.goal_id = g.id AND k.state <> 'completed'
    )
  )`;

export const SQL_READ_EVENTS = `SELECT tenant_id, goal_id, goal_seq, id, ts, task_id, causation_id, type, v, actor,
  payload, payload_sha256, idem_key, prev_hash, hash, fingerprint
FROM events WHERE goal_id = $1 AND goal_seq > $2 AND tenant_id = $4 ORDER BY goal_seq LIMIT $3`;

export const SQL_READ_ALL_EVENTS = `SELECT tenant_id, goal_id, goal_seq, id, ts, task_id, causation_id, type, v, actor,
  payload, payload_sha256, idem_key, prev_hash, hash, fingerprint
FROM events WHERE goal_id = $1 AND tenant_id = $2 ORDER BY goal_seq`;

export const SQL_HEAD = "SELECT last_seq, last_hash FROM goals WHERE id = $1 AND tenant_id = $2";

export const SQL_LIVE = `SELECT o.claim_token, o.state, o.goal_id, o.task_id,
  (o.state = 'running' AND o.claim_token IS NOT NULL AND o.claim_expires_at > clock_timestamp()) AS fresh,
  g.kill_requested, g.state AS goal_state
FROM outbox o JOIN goals g ON g.id = o.goal_id AND g.tenant_id = o.tenant_id
WHERE o.id = $1 AND o.tenant_id = $2`;
