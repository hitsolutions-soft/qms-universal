-- ============================================================================
-- Local Migration: 007_sync_outbox.sql
-- Description: Transactional Outbox Pattern for Asynchronous Cloud Synchronization
-- ============================================================================

CREATE TABLE IF NOT EXISTS sync_outbox (
    id BIGSERIAL PRIMARY KEY,
    operation_id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
    entity_type TEXT NOT NULL,        -- 'ticket', 'counter', 'department', etc.
    entity_id UUID NOT NULL,
    operation TEXT NOT NULL,           -- 'INSERT', 'UPDATE', 'DELETE'
    payload JSONB NOT NULL,           -- Full row snapshot
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    synced_at TIMESTAMPTZ,            -- NULL = pending sync
    sync_attempts INT NOT NULL DEFAULT 0,
    last_sync_error TEXT,
    last_sync_attempt_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending ON sync_outbox (synced_at) WHERE synced_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_outbox_operation_id ON sync_outbox (operation_id);
CREATE INDEX IF NOT EXISTS idx_outbox_entity ON sync_outbox (entity_type, entity_id);

CREATE TABLE IF NOT EXISTS sync_progress (
    id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    last_synced_outbox_id BIGINT NOT NULL DEFAULT 0,
    last_sync_at TIMESTAMPTZ,
    sync_state TEXT NOT NULL DEFAULT 'idle',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO sync_progress (id) VALUES (1) ON CONFLICT DO NOTHING;

-- ============================================================================
-- Automated Transactional Outbox Capture Triggers
-- Ensures EVERY row inserted, updated, or deleted on operational queue tables
-- (including rows modified deep inside stored procedures like fn_call_next_ticket
-- and fn_transfer_ticket) is atomically recorded in sync_outbox within the
-- SAME database transaction. Rollbacks cleanly revert outbox records.
-- ============================================================================

CREATE OR REPLACE FUNCTION fn_capture_sync_outbox()
RETURNS TRIGGER AS $$
DECLARE
    v_entity_type TEXT;
    v_entity_id UUID;
    v_operation TEXT;
    v_payload JSONB;
BEGIN
    -- Check if outbox capture is suppressed in this session/transaction
    -- Unprivileged setting: works for normal database users without superuser role
    IF current_setting('hospital_qms.suppress_outbox', true) = 'on' THEN
        IF TG_OP = 'DELETE' THEN
            RETURN OLD;
        ELSE
            RETURN NEW;
        END IF;
    END IF;

    v_entity_type := TG_TABLE_NAME;

    IF TG_OP = 'DELETE' THEN
        v_operation := 'DELETE';
        v_entity_id := OLD.id;
        v_payload := jsonb_build_object('id', OLD.id);
    ELSIF TG_OP = 'UPDATE' THEN
        v_operation := 'UPDATE';
        v_entity_id := NEW.id;
        v_payload := to_jsonb(NEW);
    ELSE
        v_operation := 'INSERT';
        v_entity_id := NEW.id;
        v_payload := to_jsonb(NEW);
    END IF;

    INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
    VALUES (v_entity_type, v_entity_id, v_operation, v_payload, NOW());

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    ELSE
        RETURN NEW;
    END IF;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_outbox_tickets ON tickets;
CREATE TRIGGER trg_outbox_tickets
    AFTER INSERT OR UPDATE OR DELETE ON tickets
    FOR EACH ROW EXECUTE FUNCTION fn_capture_sync_outbox();

DROP TRIGGER IF EXISTS trg_outbox_counters ON counters;
CREATE TRIGGER trg_outbox_counters
    AFTER INSERT OR UPDATE OR DELETE ON counters
    FOR EACH ROW EXECUTE FUNCTION fn_capture_sync_outbox();

DROP TRIGGER IF EXISTS trg_outbox_departments ON departments;
CREATE TRIGGER trg_outbox_departments
    AFTER INSERT OR UPDATE OR DELETE ON departments
    FOR EACH ROW EXECUTE FUNCTION fn_capture_sync_outbox();

DROP TRIGGER IF EXISTS trg_outbox_dispensers ON dispensers;
CREATE TRIGGER trg_outbox_dispensers
    AFTER INSERT OR UPDATE OR DELETE ON dispensers
    FOR EACH ROW EXECUTE FUNCTION fn_capture_sync_outbox();

DROP TRIGGER IF EXISTS trg_outbox_displays ON displays;
CREATE TRIGGER trg_outbox_displays
    AFTER INSERT OR UPDATE OR DELETE ON displays
    FOR EACH ROW EXECUTE FUNCTION fn_capture_sync_outbox();

DROP TRIGGER IF EXISTS trg_outbox_users ON users;
CREATE TRIGGER trg_outbox_users
    AFTER INSERT OR UPDATE OR DELETE ON users
    FOR EACH ROW EXECUTE FUNCTION fn_capture_sync_outbox();

DROP TRIGGER IF EXISTS trg_outbox_system_settings ON system_settings;
CREATE TRIGGER trg_outbox_system_settings
    AFTER INSERT OR UPDATE OR DELETE ON system_settings
    FOR EACH ROW EXECUTE FUNCTION fn_capture_sync_outbox();

DROP TRIGGER IF EXISTS trg_outbox_activities ON activities;
CREATE TRIGGER trg_outbox_activities
    AFTER INSERT ON activities
    FOR EACH ROW EXECUTE FUNCTION fn_capture_sync_outbox();

