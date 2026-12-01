-- ============================================================================
-- Rollback: 046_database_trusted_supervisor_override_rollback.sql
-- Milestone: M2.3-H1 — Database-Trusted Supervisor Override Hardening
-- Description:
--   1. Drops privileged function fn_supervisor_override_sequence_reset
--   2. Drops authorization table qms_supervisor_override_authorizations
--   3. Restores trigger function fn_check_sequence_reset_active_tickets to 045 state
-- ============================================================================

-- 1. Drop Privileged Function
DROP FUNCTION IF EXISTS fn_supervisor_override_sequence_reset(UUID, UUID, TEXT, TEXT, UUID, TEXT);

-- 2. Drop Ephemeral Authorization Table
DROP TABLE IF EXISTS qms_supervisor_override_authorizations CASCADE;

-- 3. Restore 045 Trigger Function
CREATE OR REPLACE FUNCTION fn_check_sequence_reset_active_tickets()
RETURNS TRIGGER AS $$
DECLARE
    v_active_count INT;
    v_override_flag TEXT;
BEGIN
    IF NEW.current_sequence = 0 AND OLD.current_sequence > 0 THEN
        BEGIN
            v_override_flag := current_setting('qms.supervisor_override', true);
        EXCEPTION WHEN OTHERS THEN
            v_override_flag := 'false';
        END;

        IF v_override_flag IS DISTINCT FROM 'true' THEN
            SELECT COUNT(*) INTO v_active_count
            FROM tickets
            WHERE department_id = NEW.id
              AND status IN ('called', 'serving', 'hold');

            IF v_active_count > 0 THEN
                RAISE EXCEPTION 'Cannot reset ticket sequence for department %: % active consultation tickets in progress (called/serving/hold)', NEW.id, v_active_count
                USING ERRCODE = '23514';
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_sequence_reset_on_active_tickets ON departments;
CREATE TRIGGER trg_prevent_sequence_reset_on_active_tickets
BEFORE UPDATE OF current_sequence ON departments
FOR EACH ROW
EXECUTE FUNCTION fn_check_sequence_reset_active_tickets();
