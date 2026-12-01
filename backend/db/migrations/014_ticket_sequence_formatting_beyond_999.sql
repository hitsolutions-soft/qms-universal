-- ============================================================================
-- Migration: 014_ticket_sequence_formatting_beyond_999.sql
-- Description: Dynamic Ticket Sequence Formatting Beyond 999 (Prevent Truncation).
--
-- ARCHITECTURAL REQUIREMENTS:
-- 1. Format ticket numbers dynamically without truncation:
--    LPAD(sequence, 3, '0') truncated strings when current_sequence exceeded 999
--    (e.g., sequence 1000 produced 'A100' instead of 'A1000').
--    Using GREATEST(3, LENGTH(current_sequence::TEXT)) ensures numbers 1..999 are padded
--    to 3 digits ('A001', 'A999') while numbers >= 1000 retain all digits ('A1000', 'A10500').
-- 2. Preserve strict idempotency via pg_advisory_xact_lock and unique request_id.
-- 3. Preserve dispenser validation, active status check, and Karachi midnight date rollover.
-- 4. Preserve queue status enforcement (rejection of paused or ended department queues).
-- ============================================================================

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
