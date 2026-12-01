-- ============================================================================
-- Migration: 035_transfer_preserve_ticket_number.sql
-- Description: fn_transfer_ticket must retain the complete issued ticket number
--              and the same ticket row identity (matches localDAL.transferTicket).
--              Example: O1001 transferred to Dentist remains O1001.
-- ============================================================================

CREATE OR REPLACE FUNCTION fn_transfer_ticket(
    p_counter_id UUID,
    p_new_department_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_ticket tickets%ROWTYPE;
    v_source_dept departments%ROWTYPE;
    v_new_dept departments%ROWTYPE;
    v_retained_number TEXT;
BEGIN
    -- Serialize against queue maintenance
    PERFORM pg_advisory_xact_lock_shared(hashtext('qms_queue_maintenance_lock'));
    IF EXISTS (SELECT 1 FROM queue_maintenance_state WHERE id = 1 AND is_maintenance_active = TRUE) THEN
        RAISE EXCEPTION 'Queue maintenance in progress: Ticket transfer temporarily paused' USING ERRCODE = '55P03';
    END IF;

    SELECT * INTO v_counter
    FROM counters
    WHERE id = p_counter_id AND is_deleted = FALSE
    FOR UPDATE;

    IF NOT FOUND OR v_counter.current_ticket_id IS NULL THEN
        RAISE EXCEPTION 'No active ticket to transfer on this counter' USING ERRCODE = 'P0002';
    END IF;

    SELECT * INTO v_ticket
    FROM tickets
    WHERE id = v_counter.current_ticket_id
    FOR UPDATE;

    IF NOT FOUND OR v_ticket.status NOT IN ('called', 'serving') THEN
        RAISE EXCEPTION 'Ticket is not in a transferable state' USING ERRCODE = '22000';
    END IF;

    IF v_ticket.assigned_counter_id IS DISTINCT FROM p_counter_id THEN
        RAISE EXCEPTION 'Ticket is not active at this counter' USING ERRCODE = '22000';
    END IF;

    SELECT * INTO v_new_dept
    FROM departments
    WHERE id = p_new_department_id
      AND COALESCE(active, TRUE) = TRUE
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Destination department not found or inactive' USING ERRCODE = 'P0002';
    END IF;

    IF v_ticket.department_id = p_new_department_id THEN
        RAISE EXCEPTION 'Cannot transfer to the same department' USING ERRCODE = '22000';
    END IF;

    SELECT * INTO v_source_dept FROM departments WHERE id = v_ticket.department_id;
    v_retained_number := v_ticket.ticket_number;

    -- Retain issued identity; route by department_id only. Do NOT allocate a new number.
    -- Do NOT bump destination department sequence for transfers.
    UPDATE tickets
    SET department_id = p_new_department_id,
        status = 'waiting',
        assigned_counter_id = NULL,
        assigned_counter_number = NULL,
        called_at = NULL,
        served_at = NULL,
        completed_at = NULL,
        transferred_at = NOW(),
        transferred_from_id = COALESCE(transferred_from_id, id),
        original_ticket_id = COALESCE(original_ticket_id, id),
        updated_at = NOW()
    WHERE id = v_ticket.id
      AND ticket_number = v_retained_number
    RETURNING * INTO v_ticket;

    IF NOT FOUND OR v_ticket.ticket_number IS DISTINCT FROM v_retained_number THEN
        RAISE EXCEPTION 'Transfer identity validation failed: ticket number must be retained' USING ERRCODE = '22000';
    END IF;

    UPDATE counters
    SET current_ticket_id = NULL,
        status = CASE
          WHEN NOT enabled THEN 'disabled'
          WHEN status IN ('busy', 'serving') THEN 'active'
          ELSE status
        END,
        last_activity = NOW(),
        updated_at = NOW()
    WHERE id = p_counter_id;

    INSERT INTO activities (
        action, ticket_id, counter_id, department_id, details, "user"
    ) VALUES (
        'TICKET_TRANSFERRED',
        v_ticket.id,
        p_counter_id,
        p_new_department_id,
        'Ticket ' || v_retained_number || ' transferred from '
          || COALESCE(v_source_dept.name, 'source') || ' to ' || v_new_dept.name
          || '; issued number retained',
        p_actor_name
    );

    RETURN v_ticket;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION fn_transfer_ticket(UUID, UUID, TEXT) IS
  'Transfers the active counter ticket to another department while preserving the complete issued ticket_number and ticket id.';
