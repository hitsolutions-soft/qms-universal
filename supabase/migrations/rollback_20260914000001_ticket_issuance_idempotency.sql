-- ============================================================================
-- ROLLBACK BASELINE: fn_generate_ticket
-- Verified Production State (Pre-Idempotency Compatibility Baseline)
-- ============================================================================
-- Baseline Characteristics:
-- - Name: fn_generate_ticket
-- - Signature: 6 parameters (p_department_id UUID, p_patient_name TEXT, p_patient_phone TEXT,
--                            p_priority TEXT, p_dispenser_id UUID, p_patient_id UUID)
-- - Return Type: tickets
-- - Execution Context: SECURITY INVOKER (prosecdef = false)
-- - Ownership: postgres
-- - Behavior Note: Validates dispenser_id and updates dispenser status/last_ping,
--                   but DOES NOT persist dispenser_id in the tickets table.
-- - Production ACL: EXECUTE granted to PUBLIC, postgres, anon, authenticated, service_role
-- ============================================================================

BEGIN;

-- 1. Drop 7-parameter idempotency function overload
DROP FUNCTION IF EXISTS fn_generate_ticket(UUID, TEXT, TEXT, TEXT, UUID, UUID, UUID);

-- 2. Restore verified legacy 6-parameter function
CREATE OR REPLACE FUNCTION fn_generate_ticket(
    p_department_id UUID,
    p_patient_name TEXT DEFAULT NULL,
    p_patient_phone TEXT DEFAULT NULL,
    p_priority TEXT DEFAULT 'normal',
    p_dispenser_id UUID DEFAULT NULL,
    p_patient_id UUID DEFAULT NULL
)
RETURNS tickets AS $$
DECLARE
    v_dept departments%ROWTYPE;
    v_dispenser dispensers%ROWTYPE;
    v_new_ticket tickets%ROWTYPE;
    v_ticket_number TEXT;
BEGIN
    -- Validate Dispenser if specified
    -- (NOTE: Validates dispenser and updates last_ping, but does not persist dispenser_id in tickets)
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

    -- Lock and increment department sequence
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

    UPDATE departments 
    SET current_sequence = current_sequence + 1, updated_at = NOW()
    WHERE id = p_department_id
    RETURNING * INTO v_dept;

    v_ticket_number := COALESCE(v_dept.prefix, 'A') || LPAD(v_dept.current_sequence::TEXT, 3, '0');

    -- Insert Ticket (Legacy: dispenser_id was not inserted)
    INSERT INTO tickets (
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

    -- Audit Log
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
$$ LANGUAGE plpgsql SECURITY INVOKER;

-- 3. Restore verified ownership
ALTER FUNCTION fn_generate_ticket(UUID, TEXT, TEXT, TEXT, UUID, UUID) OWNER TO postgres;

-- 4. Restore verified production ACL
GRANT EXECUTE ON FUNCTION fn_generate_ticket(UUID, TEXT, TEXT, TEXT, UUID, UUID) TO PUBLIC, anon, authenticated, service_role;

-- 5. Notify PostgREST schema cache reload
NOTIFY pgrst, 'reload schema';

COMMIT;
