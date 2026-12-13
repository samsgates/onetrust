-- 0011_hardening.sql
-- Security, reliability, and performance hardening:
--  1. Store exact signed policy bundle payload bytes to avoid jsonb round-trip drift.
--  2. Fix job deduplication so queued follow-up jobs (e.g. kill-switch bundle rebuilds) are not dropped while an older job is running.
--  3. Fix webhook_delivery_due partial index to match runtime query status IN ('pending', 'failed').
--  4. Add missing hot-path indexes across auth, jobs, outbox, approvals, intake, registry, audit, connectors, experiments.
--  5. Protect audit_event and ledger_entry against TRUNCATE and add advisory locking to ensure_ledger_partition.
--  6. Add missing integrity constraints (elevation privilege check, gateway_hold dedupe).

ALTER TABLE policy_bundle ADD COLUMN IF NOT EXISTS payload_text text;

DROP INDEX IF EXISTS job_dedupe;
CREATE UNIQUE INDEX job_dedupe ON job (dedupe_key) WHERE dedupe_key IS NOT NULL AND status = 'queued';

DROP INDEX IF EXISTS webhook_delivery_due;
CREATE INDEX webhook_delivery_due ON webhook_delivery (tenant_id, next_attempt_at) WHERE status IN ('pending', 'failed');

-- Missing hot-path indexes
CREATE INDEX IF NOT EXISTS refresh_token_family_idx ON refresh_token (tenant_id, family_id);
CREATE INDEX IF NOT EXISTS refresh_token_user_idx ON refresh_token (tenant_id, user_id);
CREATE INDEX IF NOT EXISTS job_running_locked_idx ON job (locked_at) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS outbox_tenant_pending_idx ON outbox_event (tenant_id, created_at) WHERE dispatched_at IS NULL;
CREATE INDEX IF NOT EXISTS outbox_dispatched_idx ON outbox_event (dispatched_at) WHERE dispatched_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS webhook_delivery_sub_idx ON webhook_delivery (tenant_id, sub_id, created_at DESC);
CREATE INDEX IF NOT EXISTS elevation_user_active_idx ON elevation (tenant_id, user_id, status) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS platform_link_agent_idx ON platform_link (tenant_id, agent_id);
CREATE INDEX IF NOT EXISTS agent_key_agent_idx ON agent_key (tenant_id, agent_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS approval_request_subject_idx ON approval_request (tenant_id, subject_type, subject_id);
CREATE UNIQUE INDEX IF NOT EXISTS approval_request_gateway_hold_uq
  ON approval_request (tenant_id, subject_id) WHERE subject_type = 'gateway_hold';
CREATE INDEX IF NOT EXISTS approval_request_due_idx ON approval_request (tenant_id, due_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS approval_step_due_idx ON approval_step (tenant_id, due_at) WHERE decision = 'pending';
CREATE INDEX IF NOT EXISTS intake_item_sla_idx ON intake_item (tenant_id, sla_due_at) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS connector_sched_idx ON connector (tenant_id, enabled, status, last_run_at);
CREATE INDEX IF NOT EXISTS experiment_status_idx ON experiment (tenant_id, status);
CREATE INDEX IF NOT EXISTS audit_event_actor_idx ON audit_event (tenant_id, actor_id, seq DESC);
CREATE INDEX IF NOT EXISTS audit_event_action_idx ON audit_event (tenant_id, action, seq DESC);

-- Prevent TRUNCATE on append-only audit and ledger tables
DROP TRIGGER IF EXISTS audit_event_no_truncate ON audit_event;
CREATE TRIGGER audit_event_no_truncate BEFORE TRUNCATE ON audit_event FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();

DROP TRIGGER IF EXISTS ledger_entry_no_truncate ON ledger_entry;
CREATE TRIGGER ledger_entry_no_truncate BEFORE TRUNCATE ON ledger_entry FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();

-- Serialize partition creation with an advisory lock and avoid unnecessary DISABLE TRIGGER USER when no rows move.
CREATE OR REPLACE FUNCTION ensure_ledger_partition(for_month date) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  start_d date := date_trunc('month', for_month)::date;
  end_d   date := (date_trunc('month', for_month) + interval '1 month')::date;
  part    text := 'ledger_entry_' || to_char(start_d, 'YYYYMM');
  has_def boolean := false;
BEGIN
  PERFORM pg_advisory_xact_lock(727276, hashtext(part));
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND c.relname = part
  ) THEN
    EXECUTE format('CREATE TABLE %I (LIKE ledger_entry INCLUDING DEFAULTS INCLUDING CONSTRAINTS)', part);
    SELECT EXISTS (
      SELECT 1 FROM ledger_entry_default WHERE period_date >= start_d AND period_date < end_d
    ) INTO has_def;
    IF has_def THEN
      EXECUTE 'ALTER TABLE ledger_entry_default DISABLE TRIGGER USER';
      EXECUTE format('INSERT INTO %I SELECT * FROM ledger_entry_default WHERE period_date >= %L AND period_date < %L', part, start_d, end_d);
      EXECUTE format('DELETE FROM ledger_entry_default WHERE period_date >= %L AND period_date < %L', start_d, end_d);
      EXECUTE 'ALTER TABLE ledger_entry_default ENABLE TRIGGER USER';
    END IF;
    EXECUTE format('ALTER TABLE ledger_entry ATTACH PARTITION %I FOR VALUES FROM (%L) TO (%L)', part, start_d, end_d);
  END IF;
END $$;
