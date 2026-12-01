-- ============================================================================
-- Migration: 021_queue_maintenance_operations.sql
-- Description: Serialize ticket state operations against queue maintenance
-- ============================================================================

-- 5. Update fn_transfer_ticket to serialize against queue maintenance
CREATE OR REPLACE FUNCTION fn_transfer_ticket(
    p_counter_id UUID,
    p_new_department_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_old_ticket tickets%ROWTYPE;
    v_new_dept departments%ROWTYPE;
    v_new_ticket tickets%ROWTYPE;
    v_new_ticket_number TEXT;
BEGIN
    -- 0. Database maintenance serialization check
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

    UPDATE tickets 
    SET status = 'transferred',
        transferred_at = NOW(),
        updated_at = NOW()
    WHERE id = v_counter.current_ticket_id 
      AND status IN ('called', 'serving')
    RETURNING * INTO v_old_ticket;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ticket is not in a transferable state' USING ERRCODE = '22000';
    END IF;

    SELECT * INTO v_new_dept 
    FROM departments 
    WHERE id = p_new_department_id 
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Destination department not found' USING ERRCODE = 'P0002';
    END IF;

    IF v_new_dept.sequence_date IS NULL OR v_new_dept.sequence_date < (NOW() AT TIME ZONE 'Asia/Karachi')::DATE THEN
        UPDATE departments 
        SET current_sequence = 1,
            sequence_date = (NOW() AT TIME ZONE 'Asia/Karachi')::DATE,
            updated_at = NOW()
        WHERE id = p_new_department_id
        RETURNING * INTO v_new_dept;
    ELSE
        UPDATE departments 
        SET current_sequence = current_sequence + 1,
            sequence_date = (NOW() AT TIME ZONE 'Asia/Karachi')::DATE,
            updated_at = NOW()
        WHERE id = p_new_department_id
        RETURNING * INTO v_new_dept;
    END IF;

    v_new_ticket_number := COALESCE(v_new_dept.prefix, 'A') || LPAD(v_new_dept.current_sequence::TEXT, GREATEST(3, LENGTH(v_new_dept.current_sequence::TEXT)), '0');

    INSERT INTO tickets (
        ticket_number,
        department_id,
        patient_id,
        patient_name,
        patient_phone,
        priority,
        priority_score,
        estimated_wait_time,
        status,
        transferred_from_id,
        original_ticket_id,
        generated_at
    ) VALUES (
        v_new_ticket_number,
        p_new_department_id,
        v_old_ticket.patient_id,
        v_old_ticket.patient_name,
        v_old_ticket.patient_phone,
        COALESCE(v_old_ticket.priority, 'normal'),
        COALESCE(v_old_ticket.priority_score, 0),
        v_new_dept.estimated_wait_time,
        'waiting',
        v_old_ticket.id,
        COALESCE(v_old_ticket.original_ticket_id, v_old_ticket.id),
        NOW()
    ) RETURNING * INTO v_new_ticket;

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
        v_new_ticket.id,
        p_counter_id,
        p_new_department_id,
        'Ticket ' || v_old_ticket.ticket_number || ' transferred to ' || v_new_dept.name || ' as ' || v_new_ticket_number,
        p_actor_name
    );

    RETURN v_new_ticket;
END;
$$ LANGUAGE plpgsql;

-- 6. Update fn_complete_ticket to serialize against queue maintenance
CREATE OR REPLACE FUNCTION fn_complete_ticket(
    p_counter_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_ticket tickets%ROWTYPE;
BEGIN
    -- 0. Database maintenance serialization check
    PERFORM pg_advisory_xact_lock_shared(hashtext('qms_queue_maintenance_lock'));
    IF EXISTS (SELECT 1 FROM queue_maintenance_state WHERE id = 1 AND is_maintenance_active = TRUE) THEN
        RAISE EXCEPTION 'Queue maintenance in progress: Queue operations temporarily paused' USING ERRCODE = '55P03';
    END IF;

    SELECT * INTO v_counter 
    FROM counters 
    WHERE id = p_counter_id AND is_deleted = FALSE 
    FOR UPDATE;

    IF NOT FOUND OR v_counter.current_ticket_id IS NULL THEN
        RAISE EXCEPTION 'No active ticket to complete on this counter' USING ERRCODE = 'P0002';
    END IF;

    UPDATE tickets 
    SET status = 'completed',
        completed_at = NOW(),
        served_at = COALESCE(served_at, NOW()),
        updated_at = NOW()
    WHERE id = v_counter.current_ticket_id 
      AND status IN ('called', 'serving')
    RETURNING * INTO v_ticket;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ticket is not in a completable state' USING ERRCODE = '22000';
    END IF;

    UPDATE counters 
    SET current_ticket_id = NULL,
        status = CASE 
          WHEN NOT enabled THEN 'disabled' 
          WHEN status IN ('busy', 'serving') THEN 'active' 
          ELSE status 
        END,
        tickets_served_today = tickets_served_today + 1,
        last_activity = NOW(),
        updated_at = NOW()
    WHERE id = p_counter_id;

    INSERT INTO activities (
        action, ticket_id, counter_id, department_id, details, "user"
    ) VALUES (
        'TICKET_COMPLETED',
        v_ticket.id,
        p_counter_id,
        v_ticket.department_id,
        'Ticket ' || v_ticket.ticket_number || ' completed at Counter ' || v_counter.counter_number,
        p_actor_name
    );

    RETURN v_ticket;
END;
$$ LANGUAGE plpgsql;

-- 7. Update fn_skip_ticket to serialize against queue maintenance
CREATE OR REPLACE FUNCTION fn_skip_ticket(
    p_counter_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_ticket tickets%ROWTYPE;
BEGIN
    -- 0. Database maintenance serialization check
    PERFORM pg_advisory_xact_lock_shared(hashtext('qms_queue_maintenance_lock'));
    IF EXISTS (SELECT 1 FROM queue_maintenance_state WHERE id = 1 AND is_maintenance_active = TRUE) THEN
        RAISE EXCEPTION 'Queue maintenance in progress: Queue operations temporarily paused' USING ERRCODE = '55P03';
    END IF;

    SELECT * INTO v_counter 
    FROM counters 
    WHERE id = p_counter_id AND is_deleted = FALSE 
    FOR UPDATE;

    IF NOT FOUND OR v_counter.current_ticket_id IS NULL THEN
        RAISE EXCEPTION 'No active ticket to skip on this counter' USING ERRCODE = 'P0002';
    END IF;

    UPDATE tickets 
    SET status = 'skipped',
        skipped_at = NOW(),
        updated_at = NOW()
    WHERE id = v_counter.current_ticket_id 
      AND status IN ('called', 'serving')
    RETURNING * INTO v_ticket;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ticket is not in a skippable state' USING ERRCODE = '22000';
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
        'TICKET_SKIPPED',
        v_ticket.id,
        p_counter_id,
        v_ticket.department_id,
        'Ticket ' || v_ticket.ticket_number || ' skipped at Counter ' || v_counter.counter_number,
        p_actor_name
    );

    RETURN v_ticket;
END;
$$ LANGUAGE plpgsql;

-- 8. Update fn_cancel_ticket to serialize against queue maintenance
CREATE OR REPLACE FUNCTION fn_cancel_ticket(
    p_counter_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_ticket tickets%ROWTYPE;
BEGIN
    -- 0. Database maintenance serialization check
    PERFORM pg_advisory_xact_lock_shared(hashtext('qms_queue_maintenance_lock'));
    IF EXISTS (SELECT 1 FROM queue_maintenance_state WHERE id = 1 AND is_maintenance_active = TRUE) THEN
        RAISE EXCEPTION 'Queue maintenance in progress: Queue operations temporarily paused' USING ERRCODE = '55P03';
    END IF;

    SELECT * INTO v_counter 
    FROM counters 
    WHERE id = p_counter_id AND is_deleted = FALSE 
    FOR UPDATE;

    IF NOT FOUND OR v_counter.current_ticket_id IS NULL THEN
        RAISE EXCEPTION 'No active ticket to cancel on this counter' USING ERRCODE = 'P0002';
    END IF;

    UPDATE tickets 
    SET status = 'cancelled',
        cancelled_at = NOW(),
        updated_at = NOW()
    WHERE id = v_counter.current_ticket_id 
      AND status IN ('called', 'serving')
    RETURNING * INTO v_ticket;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ticket is not in a cancellable state' USING ERRCODE = '22000';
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
        'TICKET_CANCELLED',
        v_ticket.id,
        p_counter_id,
        v_ticket.department_id,
        'Ticket ' || v_ticket.ticket_number || ' cancelled at Counter ' || v_counter.counter_number,
        p_actor_name
    );

    RETURN v_ticket;
END;
$$ LANGUAGE plpgsql;
