-- ============================================================================
-- Local Migration: 052_fix_ticket_completion_service_duration.sql
-- Description: Preserve accurate ticket service duration when tickets complete
--              directly from 'called' state (manual completion or auto-complete
--              on Call Next) by setting served_at = COALESCE(served_at, called_at, NOW())
--              instead of COALESCE(served_at, NOW()) which collapsed
--              (completed_at - served_at) to 0 seconds.
--              Preserves all Migration 020/021 queue maintenance locks and behavior.
-- ============================================================================

CREATE OR REPLACE FUNCTION fn_call_next_ticket(
    p_counter_id UUID,
    p_department_id UUID DEFAULT NULL,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_prev_ticket tickets%ROWTYPE;
    v_claimed_ticket tickets%ROWTYPE;
    v_target_dept_id UUID;
    v_next_ticket_id UUID;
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

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Counter not found' USING ERRCODE = 'P0002';
    END IF;

    IF v_counter.enabled = FALSE OR v_counter.status = 'disabled' THEN
        RAISE EXCEPTION 'Counter is currently disabled' USING ERRCODE = '22000';
    END IF;

    IF v_counter.status IN ('offline', 'break') THEN
        RAISE EXCEPTION 'Counter is not active' USING ERRCODE = '22000';
    END IF;

    IF v_counter.current_ticket_id IS NOT NULL THEN
        SELECT * INTO v_prev_ticket
        FROM tickets
        WHERE id = v_counter.current_ticket_id;

        IF FOUND AND v_prev_ticket.status IN ('called', 'serving') THEN
            UPDATE tickets
            SET status = 'completed',
                completed_at = NOW(),
                served_at = COALESCE(served_at, called_at, NOW()),
                updated_at = NOW()
            WHERE id = v_prev_ticket.id;

            UPDATE counters
            SET tickets_served_today = tickets_served_today + 1,
                updated_at = NOW()
            WHERE id = p_counter_id;

            INSERT INTO activities (
                action, ticket_id, counter_id, department_id, details, "user"
            ) VALUES (
                'TICKET_AUTO_COMPLETED',
                v_prev_ticket.id,
                p_counter_id,
                v_prev_ticket.department_id,
                'Previous ticket auto-completed upon calling next ticket',
                p_actor_name
            );
        END IF;

        UPDATE counters
        SET current_ticket_id = NULL, updated_at = NOW()
        WHERE id = p_counter_id;
    END IF;

    v_target_dept_id := COALESCE(p_department_id, v_counter.department_id);
    IF v_target_dept_id IS NULL THEN
        RAISE EXCEPTION 'No department specified or assigned to this counter' USING ERRCODE = '22000';
    END IF;

    SELECT id INTO v_next_ticket_id
    FROM tickets
    WHERE department_id = v_target_dept_id
      AND status = 'waiting'
    ORDER BY priority_score DESC, generated_at ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED;

    IF v_next_ticket_id IS NULL THEN
        RETURN NULL;
    END IF;

    UPDATE tickets
    SET status = 'called',
        assigned_counter_id = p_counter_id,
        assigned_counter_number = v_counter.counter_number,
        called_at = NOW(),
        call_count = call_count + 1,
        updated_at = NOW()
    WHERE id = v_next_ticket_id
    RETURNING * INTO v_claimed_ticket;

    UPDATE counters
    SET current_ticket_id = v_claimed_ticket.id,
        status = 'busy',
        last_activity = NOW(),
        updated_at = NOW()
    WHERE id = p_counter_id;

    INSERT INTO activities (
        action, ticket_id, counter_id, department_id, details, "user"
    ) VALUES (
        'TICKET_CALLED',
        v_claimed_ticket.id,
        p_counter_id,
        v_claimed_ticket.department_id,
        'Ticket ' || v_claimed_ticket.ticket_number || ' called to Counter ' || v_counter.counter_number,
        p_actor_name
    );

    RETURN v_claimed_ticket;
END;
$$ LANGUAGE plpgsql;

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
        served_at = COALESCE(served_at, called_at, NOW()),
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
