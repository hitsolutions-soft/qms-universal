-- ============================================================================
-- Local Migration: 003_triggers_functions.sql
-- Description: Automated Timestamp & Priority Triggers and Concurrency-Safe
--              Queue Management Stored Procedures (RPC Functions)
-- Adapted from Supabase migrations 20260824000003 and 20260914000001
-- ============================================================================

ALTER TABLE departments ADD COLUMN IF NOT EXISTS sequence_date DATE DEFAULT ((NOW() AT TIME ZONE 'Asia/Karachi')::DATE);

-- ============================================================================
-- 1. AUTOMATED TIMESTAMP TRIGGER
-- ============================================================================
CREATE OR REPLACE FUNCTION trigger_set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Attach triggers to all tables with updated_at column
DROP TRIGGER IF EXISTS trg_hospitals_updated_at ON hospitals;
CREATE TRIGGER trg_hospitals_updated_at BEFORE UPDATE ON hospitals FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_system_settings_updated_at ON system_settings;
CREATE TRIGGER trg_system_settings_updated_at BEFORE UPDATE ON system_settings FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_advertisements_updated_at ON advertisements;
CREATE TRIGGER trg_advertisements_updated_at BEFORE UPDATE ON advertisements FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_roles_updated_at ON roles;
CREATE TRIGGER trg_roles_updated_at BEFORE UPDATE ON roles FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_departments_updated_at ON departments;
CREATE TRIGGER trg_departments_updated_at BEFORE UPDATE ON departments FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_counters_updated_at ON counters;
CREATE TRIGGER trg_counters_updated_at BEFORE UPDATE ON counters FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_dispensers_updated_at ON dispensers;
CREATE TRIGGER trg_dispensers_updated_at BEFORE UPDATE ON dispensers FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_displays_updated_at ON displays;
CREATE TRIGGER trg_displays_updated_at BEFORE UPDATE ON displays FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_devices_updated_at ON devices;
CREATE TRIGGER trg_devices_updated_at BEFORE UPDATE ON devices FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_patients_updated_at ON patients;
CREATE TRIGGER trg_patients_updated_at BEFORE UPDATE ON patients FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_tickets_updated_at ON tickets;
CREATE TRIGGER trg_tickets_updated_at BEFORE UPDATE ON tickets FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_users_updated_at ON users;
CREATE TRIGGER trg_users_updated_at BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

DROP TRIGGER IF EXISTS trg_temporary_call_requests_updated_at ON temporary_call_requests;
CREATE TRIGGER trg_temporary_call_requests_updated_at BEFORE UPDATE ON temporary_call_requests FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();

-- ============================================================================
-- 2. AUTOMATED PRIORITY SCORE TRIGGER
-- ============================================================================
CREATE OR REPLACE FUNCTION trigger_calculate_priority_score()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.priority = 'emergency' THEN
        NEW.priority_score := 100;
    ELSIF NEW.priority = 'priority' THEN
        NEW.priority_score := 50;
    ELSIF NEW.priority = 'senior' THEN
        NEW.priority_score := 40;
    ELSIF NEW.priority = 'child' THEN
        NEW.priority_score := 30;
    ELSE
        NEW.priority_score := 10;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_tickets_priority_score ON tickets;
CREATE TRIGGER trg_tickets_priority_score
    BEFORE INSERT OR UPDATE OF priority ON tickets
    FOR EACH ROW EXECUTE FUNCTION trigger_calculate_priority_score();

-- ============================================================================
-- 3. ATOMIC RPC FUNCTION: fn_generate_ticket (Idempotent with Request ID)
-- ============================================================================
DROP FUNCTION IF EXISTS fn_generate_ticket(UUID, TEXT, TEXT, TEXT, UUID, UUID);
DROP FUNCTION IF EXISTS fn_generate_ticket(UUID, VARCHAR, VARCHAR, VARCHAR, UUID, UUID);
DROP FUNCTION IF EXISTS fn_generate_ticket(UUID, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS fn_generate_ticket(UUID, VARCHAR, VARCHAR, VARCHAR);

CREATE OR REPLACE FUNCTION fn_generate_ticket(
    p_department_id UUID,
    p_patient_name TEXT DEFAULT NULL,
    p_patient_phone TEXT DEFAULT NULL,
    p_priority TEXT DEFAULT 'normal',
    p_dispenser_id UUID DEFAULT NULL,
    p_patient_id UUID DEFAULT NULL,
    p_request_id UUID DEFAULT NULL
)
RETURNS tickets AS $$
DECLARE
    v_dept departments%ROWTYPE;
    v_dispenser dispensers%ROWTYPE;
    v_new_ticket tickets%ROWTYPE;
    v_existing_ticket tickets%ROWTYPE;
    v_ticket_number TEXT;
BEGIN
    -- 1. Idempotency Check via Advisory Lock & Request ID
    IF p_request_id IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtext('ticket_issuance_' || p_request_id::text));

        SELECT * INTO v_existing_ticket 
        FROM tickets 
        WHERE request_id = p_request_id;

        IF FOUND THEN
            IF v_existing_ticket.department_id <> p_department_id 
               OR COALESCE(v_existing_ticket.patient_name, '') <> COALESCE(p_patient_name, '')
               OR COALESCE(v_existing_ticket.patient_phone, '') <> COALESCE(p_patient_phone, '')
               OR COALESCE(v_existing_ticket.priority, 'normal') <> COALESCE(p_priority, 'normal')
               OR (v_existing_ticket.patient_id IS DISTINCT FROM p_patient_id)
               OR (v_existing_ticket.dispenser_id IS DISTINCT FROM p_dispenser_id) THEN
                RAISE EXCEPTION 'Request ID % reused with conflicting parameters', p_request_id USING ERRCODE = '23505';
            END IF;

            RETURN v_existing_ticket;
        END IF;
    END IF;

    -- 2. Validate Dispenser if specified
    IF p_dispenser_id IS NOT NULL THEN
        SELECT * INTO v_dispenser 
        FROM dispensers 
        WHERE id = p_dispenser_id AND is_deleted = FALSE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Dispenser not found' USING ERRCODE = 'P0002';
        END IF;

        IF v_dispenser.enabled = FALSE THEN
            RAISE EXCEPTION 'Ticket Dispenser is currently disabled' USING ERRCODE = '42501';
        END IF;

        UPDATE dispensers 
        SET last_ping = NOW(), status = 'online', updated_at = NOW() 
        WHERE id = p_dispenser_id;
    END IF;

    -- 3. Lock and increment department sequence atomically
    SELECT * INTO v_dept 
    FROM departments 
    WHERE id = p_department_id 
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Department not found' USING ERRCODE = 'P0002';
    END IF;

    IF v_dept.queue_status = 'paused' THEN
        RAISE EXCEPTION 'Queue for % is currently paused.', v_dept.name USING ERRCODE = '22000';
    END IF;

    IF v_dept.queue_status = 'ended' THEN
        RAISE EXCEPTION 'Queue for % has ended for the day.', v_dept.name USING ERRCODE = '22000';
    END IF;

    -- Check Karachi date rollover (UTC+5)
    IF v_dept.sequence_date IS NULL OR v_dept.sequence_date < (NOW() AT TIME ZONE 'Asia/Karachi')::DATE THEN
        UPDATE departments 
        SET current_sequence = 1,
            sequence_date = (NOW() AT TIME ZONE 'Asia/Karachi')::DATE,
            updated_at = NOW()
        WHERE id = p_department_id
        RETURNING * INTO v_dept;
    ELSE
        UPDATE departments 
        SET current_sequence = current_sequence + 1,
            sequence_date = (NOW() AT TIME ZONE 'Asia/Karachi')::DATE,
            updated_at = NOW()
        WHERE id = p_department_id
        RETURNING * INTO v_dept;
    END IF;

    v_ticket_number := COALESCE(v_dept.prefix, 'A') || LPAD(v_dept.current_sequence::TEXT, 3, '0');

    -- 4. Insert Ticket with request_id
    INSERT INTO tickets (
        request_id,
        dispenser_id,
        ticket_number,
        department_id,
        patient_id,
        patient_name,
        patient_phone,
        priority,
        estimated_wait_time,
        status,
        generated_at
    ) VALUES (
        p_request_id,
        p_dispenser_id,
        v_ticket_number,
        p_department_id,
        p_patient_id,
        p_patient_name,
        p_patient_phone,
        COALESCE(p_priority, 'normal'),
        v_dept.estimated_wait_time,
        'waiting',
        NOW()
    ) RETURNING * INTO v_new_ticket;

    -- 5. Audit Log Entry
    INSERT INTO activities (
        action,
        ticket_id,
        department_id,
        details,
        "user"
    ) VALUES (
        'TICKET_GENERATED',
        v_new_ticket.id,
        p_department_id,
        'Ticket ' || v_ticket_number || ' generated for ' || v_dept.name,
        'system'
    );

    RETURN v_new_ticket;
END;
$$ LANGUAGE plpgsql;

-- ============================================================================
-- 4. ATOMIC RPC FUNCTION: fn_call_next_ticket (FOR UPDATE SKIP LOCKED)
-- ============================================================================
CREATE OR REPLACE FUNCTION fn_call_next_ticket(
    p_counter_id UUID,
    p_department_id UUID DEFAULT NULL,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_target_dept_id UUID;
    v_prev_ticket tickets%ROWTYPE;
    v_claimed_ticket tickets%ROWTYPE;
    v_next_ticket_id UUID;
BEGIN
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
                served_at = COALESCE(served_at, NOW()),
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

-- ============================================================================
-- 5. ATOMIC RPC FUNCTION: fn_serve_ticket
-- ============================================================================
CREATE OR REPLACE FUNCTION fn_serve_ticket(
    p_counter_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_ticket tickets%ROWTYPE;
BEGIN
    SELECT * INTO v_counter 
    FROM counters 
    WHERE id = p_counter_id AND is_deleted = FALSE 
    FOR UPDATE;

    IF NOT FOUND OR v_counter.current_ticket_id IS NULL THEN
        RAISE EXCEPTION 'No active ticket to serve on this counter' USING ERRCODE = 'P0002';
    END IF;

    UPDATE tickets 
    SET status = 'serving',
        served_at = COALESCE(served_at, NOW()),
        updated_at = NOW()
    WHERE id = v_counter.current_ticket_id 
      AND status IN ('called', 'serving')
    RETURNING * INTO v_ticket;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ticket is not in a serviceable state' USING ERRCODE = '22000';
    END IF;

    UPDATE counters 
    SET status = 'serving',
        last_activity = NOW(),
        updated_at = NOW()
    WHERE id = p_counter_id;

    INSERT INTO activities (
        action, ticket_id, counter_id, department_id, details, "user"
    ) VALUES (
        'TICKET_SERVING',
        v_ticket.id,
        p_counter_id,
        v_ticket.department_id,
        'Ticket ' || v_ticket.ticket_number || ' is now being served at Counter ' || v_counter.counter_number,
        p_actor_name
    );

    RETURN v_ticket;
END;
$$ LANGUAGE plpgsql;

-- ============================================================================
-- 6. ATOMIC RPC FUNCTION: fn_complete_ticket
-- ============================================================================
CREATE OR REPLACE FUNCTION fn_complete_ticket(
    p_counter_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_ticket tickets%ROWTYPE;
BEGIN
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
        status = CASE WHEN enabled THEN 'active' ELSE 'disabled' END,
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

-- ============================================================================
-- 7. ATOMIC RPC FUNCTION: fn_skip_ticket
-- ============================================================================
CREATE OR REPLACE FUNCTION fn_skip_ticket(
    p_counter_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_ticket tickets%ROWTYPE;
BEGIN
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
        status = CASE WHEN enabled THEN 'active' ELSE 'disabled' END,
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

-- ============================================================================
-- 8. ATOMIC RPC FUNCTION: fn_cancel_ticket
-- ============================================================================
CREATE OR REPLACE FUNCTION fn_cancel_ticket(
    p_counter_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_ticket tickets%ROWTYPE;
BEGIN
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
        status = CASE WHEN enabled THEN 'active' ELSE 'disabled' END,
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

-- ============================================================================
-- 9. ATOMIC RPC FUNCTION: fn_transfer_ticket
-- ============================================================================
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

    v_new_ticket_number := COALESCE(v_new_dept.prefix, 'A') || LPAD(v_new_dept.current_sequence::TEXT, 3, '0');

    INSERT INTO tickets (
        ticket_number,
        department_id,
        patient_id,
        patient_name,
        patient_phone,
        priority,
        priority_score,
        status,
        transferred_from_id,
        original_ticket_id,
        estimated_wait_time,
        generated_at
    ) VALUES (
        v_new_ticket_number,
        p_new_department_id,
        v_old_ticket.patient_id,
        v_old_ticket.patient_name,
        v_old_ticket.patient_phone,
        v_old_ticket.priority,
        v_old_ticket.priority_score,
        'waiting',
        v_old_ticket.id,
        COALESCE(v_old_ticket.original_ticket_id, v_old_ticket.id),
        v_new_dept.estimated_wait_time,
        NOW()
    ) RETURNING * INTO v_new_ticket;

    UPDATE counters 
    SET current_ticket_id = NULL,
        status = CASE WHEN enabled THEN 'active' ELSE 'disabled' END,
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

-- ============================================================================
-- 10. ATOMIC RPC FUNCTION: fn_recall_ticket
-- ============================================================================
CREATE OR REPLACE FUNCTION fn_recall_ticket(
    p_counter_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_ticket tickets%ROWTYPE;
BEGIN
    SELECT * INTO v_counter 
    FROM counters 
    WHERE id = p_counter_id AND is_deleted = FALSE 
    FOR UPDATE;

    IF NOT FOUND OR v_counter.current_ticket_id IS NULL THEN
        RAISE EXCEPTION 'No active ticket to recall on this counter' USING ERRCODE = 'P0002';
    END IF;

    UPDATE tickets 
    SET call_count = call_count + 1,
        called_at = NOW(),
        updated_at = NOW()
    WHERE id = v_counter.current_ticket_id 
      AND status IN ('called', 'serving')
    RETURNING * INTO v_ticket;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ticket is not in a recallable state' USING ERRCODE = '22000';
    END IF;

    UPDATE counters 
    SET last_activity = NOW(),
        updated_at = NOW()
    WHERE id = p_counter_id;

    INSERT INTO activities (
        action, ticket_id, counter_id, department_id, details, "user"
    ) VALUES (
        'TICKET_RECALLED',
        v_ticket.id,
        p_counter_id,
        v_ticket.department_id,
        'Ticket ' || v_ticket.ticket_number || ' recalled (Call #' || v_ticket.call_count || ') to Counter ' || v_counter.counter_number,
        p_actor_name
    );

    RETURN v_ticket;
END;
$$ LANGUAGE plpgsql;

-- ============================================================================
-- 11. ATOMIC RPC FUNCTION: fn_hold_ticket
-- ============================================================================
CREATE OR REPLACE FUNCTION fn_hold_ticket(
    p_counter_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_counter counters%ROWTYPE;
    v_ticket tickets%ROWTYPE;
BEGIN
    SELECT * INTO v_counter 
    FROM counters 
    WHERE id = p_counter_id AND is_deleted = FALSE 
    FOR UPDATE;

    IF NOT FOUND OR v_counter.current_ticket_id IS NULL THEN
        RAISE EXCEPTION 'No active ticket to hold on this counter' USING ERRCODE = 'P0002';
    END IF;

    UPDATE tickets 
    SET status = 'hold',
        hold_at = NOW(),
        assigned_counter_id = NULL,
        assigned_counter_number = NULL,
        updated_at = NOW()
    WHERE id = v_counter.current_ticket_id 
      AND status IN ('called', 'serving')
    RETURNING * INTO v_ticket;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ticket is not in a holdable state' USING ERRCODE = '22000';
    END IF;

    UPDATE counters 
    SET current_ticket_id = NULL,
        status = CASE WHEN enabled THEN 'active' ELSE 'disabled' END,
        last_activity = NOW(),
        updated_at = NOW()
    WHERE id = p_counter_id;

    INSERT INTO activities (
        action, ticket_id, counter_id, department_id, details, "user"
    ) VALUES (
        'TICKET_HELD',
        v_ticket.id,
        p_counter_id,
        v_ticket.department_id,
        'Ticket ' || v_ticket.ticket_number || ' placed on hold from Counter ' || v_counter.counter_number,
        p_actor_name
    );

    RETURN v_ticket;
END;
$$ LANGUAGE plpgsql;

-- ============================================================================
-- 12. ATOMIC RPC FUNCTION: fn_resume_ticket
-- ============================================================================
CREATE OR REPLACE FUNCTION fn_resume_ticket(
    p_ticket_id UUID,
    p_actor_name TEXT DEFAULT 'system'
)
RETURNS tickets AS $$
DECLARE
    v_ticket tickets%ROWTYPE;
BEGIN
    UPDATE tickets 
    SET status = 'waiting',
        hold_at = NULL,
        updated_at = NOW()
    WHERE id = p_ticket_id 
      AND status = 'hold'
    RETURNING * INTO v_ticket;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ticket not found or not in hold state' USING ERRCODE = 'P0002';
    END IF;

    INSERT INTO activities (
        action, ticket_id, department_id, details, "user"
    ) VALUES (
        'TICKET_RESUMED',
        v_ticket.id,
        v_ticket.department_id,
        'Held Ticket ' || v_ticket.ticket_number || ' resumed back to waiting queue',
        p_actor_name
    );

    RETURN v_ticket;
END;
$$ LANGUAGE plpgsql;
