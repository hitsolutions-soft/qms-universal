-- ============================================================================
-- Rollback for Migration 051: 051_automatic_branch_timezone_sequence_rollover.sql
--
-- Transactional-safe, non-destructive rollback:
--   1. Restores the complete canonical Migration 044 8-parameter
--      fn_generate_ticket(...) definition FIRST (preserving maintenance lock,
--      idempotency, dispenser/department FOR UPDATE locks, dynamic padding,
--      QR tracking, and audit logging).
--   2. Only after fn_generate_ticket no longer depends on Migration 051
--      objects, drops fn_get_branch_timezone() and Migration 051's additive
--      departments constraints/columns.
--   3. Preserves all existing tickets, departments.current_sequence,
--      departments.sequence_date, activities, sync_outbox, and Migration 047
--      qms_security_owner objects untouched.
--   4. Removes only Migration 051's tracking row from schema_migrations
--      (consistent with rollback_048 and rollback_049 conventions).
--
-- Safe to execute inside a single BEGIN ... COMMIT transaction.
-- ============================================================================

-- 1. Restore Canonical Migration 044 8-Parameter fn_generate_ticket FIRST
CREATE OR REPLACE FUNCTION fn_generate_ticket(
    p_department_id UUID,
    p_patient_name TEXT DEFAULT NULL,
    p_patient_phone TEXT DEFAULT NULL,
    p_priority TEXT DEFAULT 'normal',
    p_dispenser_id UUID DEFAULT NULL,
    p_patient_id UUID DEFAULT NULL,
    p_request_id UUID DEFAULT NULL,
    p_qr_token_hash TEXT DEFAULT NULL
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

    -- 2. Validate Dispenser if specified (acquire row lock to serialize dispenser pings)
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
    -- Authoritative row-level lock (FOR UPDATE) guarantees strict serialization across
    -- concurrent requests and multiple backend processes.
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

    -- Dynamic zero-padding (preserves minimum 3 digits, expands dynamically beyond 999)
    v_ticket_number := COALESCE(v_dept.prefix, 'A') || LPAD(v_dept.current_sequence::TEXT, GREATEST(3, LENGTH(v_dept.current_sequence::TEXT)), '0');

    -- 4. Insert Ticket with request_id and qr_token_hash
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
        qr_token_hash,
        qr_token_created_at,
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
        p_qr_token_hash,
        CASE WHEN p_qr_token_hash IS NOT NULL THEN NOW() ELSE NULL END,
        NOW()
    ) RETURNING * INTO v_new_ticket;

    -- 5. Audit Log Entry
    INSERT INTO activities (
        action,
        ticket_id,
        department_id,
        counter_id,
        details,
        "user"
    ) VALUES (
        'TICKET_GENERATED',
        v_new_ticket.id,
        p_department_id,
        NULL,
        json_build_object(
            'ticketNumber', v_ticket_number,
            'department', v_dept.name,
            'sequence', v_dept.current_sequence,
            'priority', COALESCE(p_priority, 'normal'),
            'requestId', p_request_id,
            'hasQrTracking', (p_qr_token_hash IS NOT NULL)
        )::text,
        'Kiosk Dispenser'
    );

    RETURN v_new_ticket;
END;
$$ LANGUAGE plpgsql;

-- 2. Drop Migration 051 helper function (no longer referenced by fn_generate_ticket)
DROP FUNCTION IF EXISTS fn_get_branch_timezone();

-- 3. Drop Migration 051 additive constraints & columns (non-destructive to sequence/ticket data)
ALTER TABLE departments
    DROP CONSTRAINT IF EXISTS departments_last_sequence_reset_type_check,
    DROP CONSTRAINT IF EXISTS departments_initial_sequence_positive,
    DROP COLUMN IF EXISTS last_sequence_reset_type,
    DROP COLUMN IF EXISTS last_sequence_reset_at,
    DROP COLUMN IF EXISTS initial_sequence;

-- 4. Remove Migration 051 ledger row cleanly (matching rollback_048 / rollback_049 conventions)
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_tables
        WHERE schemaname = 'public' AND tablename = 'schema_migrations'
    ) THEN
        DELETE FROM schema_migrations
        WHERE filename = '051_automatic_branch_timezone_sequence_rollover.sql';
    END IF;
END $$;
