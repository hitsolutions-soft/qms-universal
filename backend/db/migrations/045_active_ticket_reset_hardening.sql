-- ============================================================================
-- Migration: 045_active_ticket_reset_hardening.sql
-- Milestone: M2.3-H — Active Ticket Protection & Sequence Reset Policy Hardening
-- Description:
--   1. Database Trigger: trg_prevent_sequence_reset_on_active_tickets
--      Enforces that departments.current_sequence cannot be reset to 0 while
--      active consultation tickets (status IN ('called', 'serving', 'hold'))
--      exist, unless an authorized transaction-local setting (qms.supervisor_override = 'true')
--      has been established.
--   2. Preserves ticket table indexing invariants: ticket_number remains non-unique
--      as required by historical audit logs, transfers, and daily sequence restarts.
-- ============================================================================

-- Database-Authoritative Trigger to Prevent Sequence Reset during Active Consultations
CREATE OR REPLACE FUNCTION fn_check_sequence_reset_active_tickets()
RETURNS TRIGGER AS $$
DECLARE
    v_active_count INT;
    v_override_flag TEXT;
BEGIN
    -- Only enforce when current_sequence is being reset to 0 from a positive sequence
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
                USING ERRCODE = '23514'; -- check_violation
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
