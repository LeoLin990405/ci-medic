-- C2 initial schema. The migrator runs each file in its own transaction.
-- C8 creates roles cimedic_owner and cimedic_app and the database. This file grants.
-- Extra columns beyond proposal deltas 1-8: cursors, goals.last_hash,
-- kill_requests.state, kill_requests.request_id, and the outbox claim bookkeeping
-- the command port stores. operator_audit.action has no SQL check.

SET LOCAL search_path TO public;

CREATE TABLE schema_migrations (
  version integer PRIMARY KEY,
  name text NOT NULL,
  sha256 text NOT NULL,
  applied_at timestamptz NOT NULL,
  tenant_id text NOT NULL DEFAULT 'default'
);

CREATE TABLE goals (
  tenant_id text NOT NULL DEFAULT 'default',
  id text PRIMARY KEY,
  source text NOT NULL,
  external_ref text NOT NULL,
  related_goal_id text,
  objective text NOT NULL,
  target jsonb NOT NULL,
  acceptance jsonb NOT NULL,
  size text,
  state text NOT NULL,
  outcome text,
  stop_reason text,
  budget jsonb NOT NULL,
  spent jsonb NOT NULL,
  last_seq bigint NOT NULL,
  last_hash text NOT NULL,
  kill_requested boolean NOT NULL DEFAULT false,
  projection_source text NOT NULL DEFAULT 'normal',
  needs_turn boolean NOT NULL DEFAULT false,
  request_hash text NOT NULL,
  limits_snapshot jsonb NOT NULL,
  flags_snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CHECK (projection_source IN ('normal', 'emergency'))
);

CREATE TABLE events (
  tenant_id text NOT NULL DEFAULT 'default',
  goal_id text NOT NULL REFERENCES goals (id),
  goal_seq bigint NOT NULL,
  id text NOT NULL UNIQUE,
  ts timestamptz NOT NULL,
  task_id text,
  causation_id text,
  type text NOT NULL,
  v integer NOT NULL,
  actor text NOT NULL,
  payload jsonb NOT NULL,
  payload_sha256 text NOT NULL,
  idem_key text NOT NULL,
  prev_hash text NOT NULL,
  hash text NOT NULL,
  fingerprint text NOT NULL,
  PRIMARY KEY (goal_id, goal_seq),
  UNIQUE (goal_id, idem_key)
);

CREATE INDEX events_goal_ts ON events (goal_id, ts);

CREATE TABLE tasks (
  tenant_id text NOT NULL DEFAULT 'default',
  id text PRIMARY KEY,
  goal_id text NOT NULL REFERENCES goals (id),
  role text NOT NULL,
  step_id text,
  plan_version integer NOT NULL,
  executor text NOT NULL,
  objective text NOT NULL,
  scope_globs jsonb NOT NULL,
  state text NOT NULL,
  attempt integer NOT NULL,
  retry_of text,
  result jsonb,
  failure text
);

CREATE TABLE goal_leases (
  tenant_id text NOT NULL DEFAULT 'default',
  goal_id text PRIMARY KEY REFERENCES goals (id),
  holder text NOT NULL,
  epoch bigint NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE timers (
  tenant_id text NOT NULL DEFAULT 'default',
  goal_id text NOT NULL REFERENCES goals (id),
  key text NOT NULL,
  generation bigint NOT NULL,
  due_at timestamptz NOT NULL,
  purpose text NOT NULL,
  ref text NOT NULL,
  cancelled_at timestamptz,
  fired_at timestamptz,
  PRIMARY KEY (goal_id, key)
);

CREATE TABLE outbox (
  tenant_id text NOT NULL DEFAULT 'default',
  id text PRIMARY KEY,
  goal_id text NOT NULL REFERENCES goals (id),
  task_id text NOT NULL,
  kind text NOT NULL,
  state text NOT NULL,
  payload jsonb NOT NULL,
  idem_key text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  claim_token text,
  claim_expires_at timestamptz,
  claimed_at timestamptz,
  holder text,
  available_at timestamptz,
  last_claim_token text,
  last_outcome text,
  last_params_sha256 text,
  fingerprint text,
  slot_held boolean NOT NULL DEFAULT false,
  spawn_intent_at timestamptz,
  spawn_host text,
  error_code text,
  last_error text,
  rearm_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL,
  UNIQUE (tenant_id, idem_key),
  CHECK (kind IN ('start_worker', 'stop_worker', 'run_review')),
  CHECK (state IN ('pending', 'running', 'done', 'dead'))
);

CREATE TABLE cursors (
  tenant_id text NOT NULL DEFAULT 'default',
  goal_id text NOT NULL REFERENCES goals (id),
  consumer text NOT NULL,
  seq bigint NOT NULL,
  PRIMARY KEY (goal_id, consumer)
);

CREATE TABLE artifacts (
  tenant_id text NOT NULL DEFAULT 'default',
  sha256 text PRIMARY KEY,
  byte_size bigint NOT NULL,
  written_at timestamptz NOT NULL
);

CREATE TABLE artifact_refs (
  tenant_id text NOT NULL DEFAULT 'default',
  goal_id text NOT NULL REFERENCES goals (id),
  sha256 text NOT NULL REFERENCES artifacts (sha256),
  kind text NOT NULL CHECK (kind IN ('ci_log', 'diff', 'argv', 'context', 'trace', 'worker_output')),
  PRIMARY KEY (goal_id, sha256, kind)
);

CREATE TABLE operator_audit (
  tenant_id text NOT NULL DEFAULT 'default',
  id text PRIMARY KEY,
  role text NOT NULL,
  action text NOT NULL,
  target text NOT NULL,
  request_id text NOT NULL,
  kill_id text,
  ts timestamptz NOT NULL
);

CREATE TABLE kill_requests (
  tenant_id text NOT NULL DEFAULT 'default',
  kill_id text PRIMARY KEY,
  scope text NOT NULL,
  target text,
  actor text NOT NULL,
  state text NOT NULL,
  request_id text,
  created_at timestamptz NOT NULL,
  completed_at timestamptz,
  CHECK (scope IN ('goal', 'global'))
);

CREATE TABLE kill_request_goals (
  tenant_id text NOT NULL DEFAULT 'default',
  kill_id text NOT NULL REFERENCES kill_requests (kill_id),
  goal_id text NOT NULL REFERENCES goals (id),
  processed_at timestamptz,
  PRIMARY KEY (kill_id, goal_id)
);

CREATE TABLE event_deliveries (
  tenant_id text NOT NULL DEFAULT 'default',
  goal_id text NOT NULL REFERENCES goals (id),
  consumer text NOT NULL,
  goal_seq bigint NOT NULL,
  count integer NOT NULL,
  first_at timestamptz NOT NULL,
  last_at timestamptz NOT NULL,
  PRIMARY KEY (goal_id, consumer, goal_seq)
);

CREATE TABLE dead_letters (
  tenant_id text NOT NULL DEFAULT 'default',
  goal_id text NOT NULL REFERENCES goals (id),
  consumer text NOT NULL,
  goal_seq bigint NOT NULL,
  detector text NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (goal_id, consumer, goal_seq)
);

CREATE TABLE blob_leases (
  tenant_id text NOT NULL DEFAULT 'default',
  sha256 text PRIMARY KEY,
  leased_until timestamptz NOT NULL,
  byte_size bigint NOT NULL,
  reclaimed boolean NOT NULL DEFAULT false
);

CREATE TABLE host_heartbeats (
  tenant_id text NOT NULL DEFAULT 'default',
  host_id text PRIMARY KEY,
  beat_at timestamptz NOT NULL
);

REVOKE ALL ON TABLE schema_migrations FROM PUBLIC;
REVOKE ALL ON TABLE goals FROM PUBLIC;
REVOKE ALL ON TABLE events FROM PUBLIC;
REVOKE ALL ON TABLE tasks FROM PUBLIC;
REVOKE ALL ON TABLE goal_leases FROM PUBLIC;
REVOKE ALL ON TABLE timers FROM PUBLIC;
REVOKE ALL ON TABLE outbox FROM PUBLIC;
REVOKE ALL ON TABLE cursors FROM PUBLIC;
REVOKE ALL ON TABLE artifacts FROM PUBLIC;
REVOKE ALL ON TABLE artifact_refs FROM PUBLIC;
REVOKE ALL ON TABLE operator_audit FROM PUBLIC;
REVOKE ALL ON TABLE kill_requests FROM PUBLIC;
REVOKE ALL ON TABLE kill_request_goals FROM PUBLIC;
REVOKE ALL ON TABLE event_deliveries FROM PUBLIC;
REVOKE ALL ON TABLE dead_letters FROM PUBLIC;
REVOKE ALL ON TABLE blob_leases FROM PUBLIC;
REVOKE ALL ON TABLE host_heartbeats FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO cimedic_app;
GRANT SELECT, INSERT ON TABLE events TO cimedic_app;
GRANT SELECT, INSERT ON TABLE operator_audit TO cimedic_app;
GRANT SELECT ON TABLE schema_migrations TO cimedic_app;
GRANT SELECT, INSERT, UPDATE ON TABLE goals TO cimedic_app;
GRANT SELECT, INSERT, UPDATE ON TABLE tasks TO cimedic_app;
GRANT SELECT, INSERT, UPDATE ON TABLE goal_leases TO cimedic_app;
GRANT SELECT, INSERT, UPDATE ON TABLE timers TO cimedic_app;
GRANT SELECT, INSERT, UPDATE ON TABLE outbox TO cimedic_app;
GRANT SELECT, INSERT, UPDATE ON TABLE cursors TO cimedic_app;
GRANT SELECT, INSERT, UPDATE ON TABLE artifacts TO cimedic_app;
GRANT SELECT, INSERT, UPDATE ON TABLE artifact_refs TO cimedic_app;
GRANT SELECT, INSERT, UPDATE ON TABLE kill_requests TO cimedic_app;
GRANT SELECT, INSERT, UPDATE ON TABLE kill_request_goals TO cimedic_app;
GRANT SELECT, INSERT, UPDATE ON TABLE event_deliveries TO cimedic_app;
GRANT SELECT, INSERT ON TABLE dead_letters TO cimedic_app;
GRANT SELECT, INSERT, UPDATE ON TABLE blob_leases TO cimedic_app;
GRANT SELECT, INSERT, UPDATE ON TABLE host_heartbeats TO cimedic_app;
