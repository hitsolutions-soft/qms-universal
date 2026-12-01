-- ============================================================================
-- Local Migration: 043_qr_tracking_and_feedback.sql
-- Description: Phase 06 — Public QR Queue Tracking & Feedback Management
-- Target: HitzQMS IBCC Lahore Local PostgreSQL Database
-- ============================================================================

-- 1. Extend tickets table with QR tracking token columns
ALTER TABLE tickets 
    ADD COLUMN IF NOT EXISTS qr_token_hash VARCHAR(64),
    ADD COLUMN IF NOT EXISTS qr_token_created_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS qr_token_revoked_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_tickets_qr_token_hash 
    ON tickets(qr_token_hash) 
    WHERE qr_token_hash IS NOT NULL;

-- 2. Update fn_generate_ticket to accept optional p_qr_token_hash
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

    -- Dynamic padding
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
$$ LANGUAGE plpgsql;

-- 3. Create local feedback table
CREATE TABLE IF NOT EXISTS feedback (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ticket_id UUID REFERENCES tickets(id) ON DELETE SET NULL,
    ticket_number VARCHAR(30),
    department_id UUID,
    rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
    categories JSONB NOT NULL DEFAULT '[]'::jsonb,
    comments TEXT,
    channel VARCHAR(30) NOT NULL DEFAULT 'dispenser_kiosk',
    dispenser_id UUID,
    idempotency_key UUID NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_feedback_created_at ON feedback(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedback_rating ON feedback(rating);

-- 4. Automatic sync_outbox capture for feedback
CREATE OR REPLACE FUNCTION trg_feedback_sync_outbox()
RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO sync_outbox (
        entity_type,
        entity_id,
        operation,
        payload,
        created_at
    ) VALUES (
        'feedback',
        NEW.id,
        'INSERT',
        row_to_json(NEW),
        NOW()
    );
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_feedback_outbox ON feedback;
CREATE TRIGGER trg_feedback_outbox
AFTER INSERT ON feedback
FOR EACH ROW
EXECUTE FUNCTION trg_feedback_sync_outbox();
