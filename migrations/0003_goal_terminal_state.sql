-- Forward additive migration for the goal terminal oneOf.
-- 0001 stays byte-for-byte the R16 baseline: a database that already
-- registered it must not be refused at startup (C2-MIG-01a [additive]).
-- The CHECK R17 had tried to add inside 0001 lands here instead, so the
-- constraint reaches databases created before this change.
-- The migrator runs each file in its own transaction, so this file carries no
-- BEGIN/COMMIT of its own.
--
-- Legacy repair (R19-05). R16's projection patch expansion kept only the
-- patch's own properties, so a goal row could inherit an outcome or a
-- stop_reason while its state was never the matching terminal one. ADD
-- CONSTRAINT validates every row already stored, so such a row would make
-- this file fail and roll back, and the new host would then refuse to start
-- because 0003 never registered (C2-MIG-01a, C2-MIG-02a). The state is
-- authoritative, so the field that state does not own is cleared first: a goal
-- that is not finished owns no outcome, and a goal that is not stopped owns no
-- stop_reason. The repair is deterministic, touches only `goals`, and never
-- rewrites `state`; a re-run finds no contradictory row and changes nothing.
-- A terminal row that is missing the field its own state requires cannot be
-- repaired without inventing data, so that database still fails loudly here.
-- The application role has UPDATE on `goals` and no DELETE or DDL anywhere
-- (C2-PRIV-01), and `appRoleCanMutateEvents()` only inspects `events` and
-- `operator_audit`, so this UPDATE does not trip the start-up privilege check.
--
-- Re-running the file directly is safe: the drop clears a half-applied attempt
-- before the add, and the add validates every row already stored.

SET LOCAL search_path TO public;

UPDATE goals
SET outcome = NULL
WHERE outcome IS NOT NULL AND state IS DISTINCT FROM 'finished';

UPDATE goals
SET stop_reason = NULL
WHERE stop_reason IS NOT NULL AND state IS DISTINCT FROM 'stopped';

ALTER TABLE goals
  DROP CONSTRAINT IF EXISTS goals_terminal_state_check;

ALTER TABLE goals
  ADD CONSTRAINT goals_terminal_state_check CHECK (
    (state = 'stopped' AND outcome IS NULL AND stop_reason IS NOT NULL)
    OR (state = 'finished' AND outcome IS NOT NULL AND stop_reason IS NULL)
    OR (state NOT IN ('stopped', 'finished') AND outcome IS NULL AND stop_reason IS NULL)
  );
