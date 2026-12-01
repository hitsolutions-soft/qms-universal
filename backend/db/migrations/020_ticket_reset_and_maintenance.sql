-- ============================================================================
-- Migration: 020_ticket_reset_and_maintenance.sql
-- Description: Idempotent Ticket Reset & Database-Backed Maintenance Synchronization
-- ============================================================================

-- 1. Idempotency tracking for administrative ticket reset operations
CREATE TABLE IF NOT EXISTS ticket_reset_idempotency (
    request_id TEXT PRIMARY KEY,
    admin_id UUID NOT NULL,
    admin_username TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'failed')),
    tickets_cleared INT NOT NULL DEFAULT 0,
    departments_reset INT NOT NULL DEFAULT 0,
    counters_reset INT NOT NULL DEFAULT 0,
    backup_file TEXT,
    backup_checksum TEXT,
    response_payload JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_ticket_reset_idempotency_admin ON ticket_reset_idempotency(admin_id);
CREATE INDEX IF NOT EXISTS idx_ticket_reset_idempotency_status ON ticket_reset_idempotency(status);

-- 2. Database-backed maintenance lock and state indicator
CREATE TABLE IF NOT EXISTS queue_maintenance_state (
    id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    is_maintenance_active BOOLEAN NOT NULL DEFAULT FALSE,
    operation TEXT,
    started_at TIMESTAMPTZ,
    started_by TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO queue_maintenance_state (id, is_maintenance_active) 
VALUES (1, FALSE) 
ON CONFLICT (id) DO NOTHING;

-- 3. Update fn_generate_ticket to serialize against queue maintenance via shared advisory lock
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
    -- 0. Database maintenance serialization check
    PERFORM pg_advisory_xact_lock_shared(hashtext('qms_queue_maintenance_lock'));
    IF EXISTS (SELECT 1 FROM queue_maintenance_state WHERE id = 1 AND is_maintenance_active = TRUE) THEN
        RAISE EXCEPTION 'Queue maintenance in progress: Ticket generation temporarily paused' USING ERRCODE = '55P03';
    END IF;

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
        WHERE id = p_dispenser_id AND is_deleted = FALSE
        FOR UPDATE;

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

    IF v_dept.active = FALSE THEN
        RAISE EXCEPTION 'Department % is currently inactive.', v_dept.name USING ERRCODE = '22000';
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

    -- Dynamic padding: ensures 3 leading zeros minimum, expanding naturally beyond 999
    v_ticket_number := COALESCE(v_dept.prefix, 'A') || LPAD(v_dept.current_sequence::TEXT, GREATEST(3, LENGTH(v_dept.current_sequence::TEXT)), '0');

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
        details,
        user_name,
        created_at
    ) VALUES (
        'TICKET_GENERATED',
        v_new_ticket.id,
        'Ticket ' || v_ticket_number || ' issued for ' || v_dept.name,
        COALESCE(v_dispenser.name, 'Kiosk System'),
        NOW()
    );

    RETURN v_new_ticket;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 4. Update fn_call_next_ticket to serialize against queue maintenance via shared advisory lock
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
