-- ============================================================================
-- Migration: 051_automatic_branch_timezone_sequence_rollover.sql
-- Description: Authoritative Automatic Daily Ticket Sequence Rollover
--              1. Adds additive initial_sequence & last_sequence_reset metadata
--                 columns to departments (backward-compatible default = 1).
--              2. Adds fn_get_branch_timezone() reading configured IANA timezone
--                 from system_settings with fast native AT TIME ZONE validation
--                 and safe fallback to 'Asia/Karachi'.
--              3. Updates canonical 8-parameter fn_generate_ticket(...) so
--                 branch-local midnight rollover is enforced atomically inside
--                 the FOR UPDATE department transaction, starting from the
--                 configured initial_sequence without modifying existing tickets
--                 or history. Works 100% offline with zero Head Office dependency.
-- ============================================================================

-- 1. Additive department sequence configuration & reset telemetry columns
ALTER TABLE departments
    ADD COLUMN IF NOT EXISTS initial_sequence INT NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS last_sequence_reset_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_sequence_reset_type TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'departments_initial_sequence_positive'
    ) THEN
        ALTER TABLE departments
            ADD CONSTRAINT departments_initial_sequence_positive CHECK (initial_sequence >= 1);
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'departments_last_sequence_reset_type_check'
    ) THEN
        ALTER TABLE departments
            ADD CONSTRAINT departments_last_sequence_reset_type_check
            CHECK (last_sequence_reset_type IS NULL OR last_sequence_reset_type IN ('auto_daily', 'manual', 'supervisor_override'));
    END IF;
END $$;

-- 2. Authoritative Branch Timezone Resolver (fast native validation without disk scan)
CREATE OR REPLACE FUNCTION fn_get_branch_timezone()
RETURNS TEXT AS $$
DECLARE
    v_tz TEXT;
BEGIN
    SELECT NULLIF(TRIM(timezone), '')
      INTO v_tz
      FROM system_settings
     ORDER BY updated_at DESC NULLS LAST
     LIMIT 1;

    IF v_tz IS NOT NULL THEN
        BEGIN
            PERFORM NOW() AT TIME ZONE v_tz;
            RETURN v_tz;
        EXCEPTION WHEN OTHERS THEN
            RETURN 'Asia/Karachi';
        END;
    END IF;

    RETURN 'Asia/Karachi';
END;
$$ LANGUAGE plpgsql STABLE;

-- 3. Authoritative 8-Parameter fn_generate_ticket with Atomic Branch-Local Rollover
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
    v_branch_tz TEXT;
    v_today_local DATE;
    v_initial_seq INT;
    v_prev_sequence INT;
    v_prev_date DATE;
    v_rolled_over BOOLEAN := FALSE;
    v_rollover_at TIMESTAMPTZ;
    v_suppress_outbox TEXT;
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

    -- 3. Lock and increment/rollover department sequence atomically
    -- Row-level FOR UPDATE lock guarantees strict serialization across
    -- concurrent dispensers, counters, and backend processes.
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

    -- Resolve authoritative branch-local calendar date and configured initial sequence
    v_branch_tz := fn_get_branch_timezone();
    v_rollover_at := clock_timestamp();
    v_today_local := (v_rollover_at AT TIME ZONE v_branch_tz)::DATE;
    v_initial_seq := GREATEST(1, COALESCE(v_dept.initial_sequence, 1));
    v_prev_sequence := v_dept.current_sequence;
    v_prev_date := v_dept.sequence_date;

    -- Atomic branch-local midnight rollover:
    -- First eligible ticket on a new calendar date starts at v_initial_seq.
    -- Existing waiting, called, serving, held, skipped, blocked, and historical
    -- ticket records remain completely untouched.
    IF v_dept.sequence_date IS NULL OR v_dept.sequence_date < v_today_local THEN
        v_rolled_over := TRUE;
        UPDATE departments
        SET current_sequence = v_initial_seq,
            sequence_date = v_today_local,
            last_sequence_reset_at = v_rollover_at,
            last_sequence_reset_type = 'auto_daily',
            updated_at = NOW()
        WHERE id = p_department_id
        RETURNING * INTO v_dept;
    ELSIF v_dept.current_sequence < v_initial_seq THEN
        -- First ticket after manual reset (current_sequence = 0) or after daily maintenance pre-reset
        UPDATE departments
        SET current_sequence = v_initial_seq,
            sequence_date = v_today_local,
            updated_at = NOW()
        WHERE id = p_department_id
        RETURNING * INTO v_dept;
    ELSE
        UPDATE departments
        SET current_sequence = current_sequence + 1,
            sequence_date = v_today_local,
            updated_at = NOW()
        WHERE id = p_department_id
        RETURNING * INTO v_dept;
    END IF;

    -- Dynamic zero-padding (preserves minimum 3 digits, expands dynamically beyond 999)
    v_ticket_number := COALESCE(v_dept.prefix, 'A') || LPAD(v_dept.current_sequence::TEXT, GREATEST(3, LENGTH(v_dept.current_sequence::TEXT)), '0');

    -- Record automatic rollover audit & outbox event inside the same atomic transaction
    IF v_rolled_over THEN
        INSERT INTO activities (
            action,
            department_id,
            details,
            "user"
        ) VALUES (
            'TICKET_SEQUENCE_AUTO_ROLLOVER',
            p_department_id,
            json_build_object(
                'previousDate', v_prev_date,
                'newDate', v_today_local,
                'timezone', v_branch_tz,
                'previousSequence', v_prev_sequence,
                'initialSequence', v_initial_seq,
                'firstTicketNumber', v_ticket_number,
                'historyPreserved', true
            )::text,
            'System'
        );

        BEGIN
            v_suppress_outbox := current_setting('hospital_qms.suppress_outbox', true);
        EXCEPTION WHEN OTHERS THEN
            v_suppress_outbox := 'off';
        END;

        IF v_suppress_outbox IS DISTINCT FROM 'on' THEN
            INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
            VALUES (
                'system_settings',
                p_department_id,
                'SEQUENCE_RESET',
                json_build_object(
                    'department_id', p_department_id,
                    'department_name', v_dept.name,
                    'previous_sequence', v_prev_sequence,
                    'new_sequence', v_initial_seq - 1,
                    'initial_sequence', v_initial_seq,
                    'sequence_date', v_today_local,
                    'timezone', v_branch_tz,
                    'reset_boundary_at', v_rollover_at,
                    'reset_reason', 'Automatic branch-local midnight rollover',
                    'reset_by', 'system_auto_rollover'
                )::jsonb,
                NOW()
            );
        END IF;
    END IF;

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
            'hasQrTracking', (p_qr_token_hash IS NOT NULL),
            'autoRolledOver', v_rolled_over,
            'sequenceDate', v_today_local,
            'timezone', v_branch_tz
        )::text,
        'Kiosk Dispenser'
    );

    RETURN v_new_ticket;
END;
$$ LANGUAGE plpgsql;
