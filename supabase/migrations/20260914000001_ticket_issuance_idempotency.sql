BEGIN;

-- ============================================================================
-- Migration: 20260914000001_ticket_issuance_idempotency.sql
-- Description: Database-backed idempotency for ticket issuance.
--
-- ARCHITECTURAL NOTICE:
-- 1. Only `p_request_id` is a newly added function parameter to fn_generate_ticket.
--    The previous 6 parameters (p_department_id, p_patient_name, p_patient_phone,
--    p_priority, p_dispenser_id, p_patient_id) existed in the preceding schema.
-- 2. Function replacement and permission changes are NOT strictly additive:
--    Dropping legacy overloads and replacing the function modifies catalog metadata
--    and resets default privileges. Parameter defaults alone do not guarantee
--    uninterrupted compatibility across uncoordinated application and PostgREST states.
-- 3. Production baseline reconciled:
--    - Owner: postgres
--    - Execution mode: SECURITY INVOKER (prosecdef = false)
--    - Parameters: 6 original names, types, and defaults preserved; p_request_id appended
--    - Verified permissions preserved: Grants EXECUTE to PUBLIC, anon, authenticated, service_role
--      (provisional PUBLIC revocation reconciled to prevent breaking compatibility).
-- ============================================================================

-- 1. Ensure tickets.request_id column exists
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS request_id UUID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_request_id 
ON tickets (request_id) 
WHERE request_id IS NOT NULL;

-- 2. Explicitly verify and repair dispenser_id column type and foreign-key constraint
DO $$
DECLARE
    v_attnum int2;
    v_target_attnum int2;
    v_matching_fk record;
    v_incompatible_fk record;
BEGIN
    -- Check if column exists
    SELECT attnum INTO v_attnum 
    FROM pg_attribute 
    WHERE attrelid = 'public.tickets'::regclass AND attname = 'dispenser_id' AND NOT attisdropped;

    IF v_attnum IS NULL THEN
        -- Column does not exist: add it with exact single-column foreign key
        ALTER TABLE tickets ADD COLUMN dispenser_id UUID REFERENCES dispensers(id) ON DELETE SET NULL;
    ELSE
        -- Column exists: verify underlying data type is UUID
        IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'tickets' AND column_name = 'dispenser_id' AND udt_name = 'uuid'
        ) THEN
            RAISE EXCEPTION 'Column tickets.dispenser_id exists but has incompatible data type (expected uuid)';
        END IF;

        -- Get target attribute number for dispensers.id
        SELECT attnum INTO v_target_attnum 
        FROM pg_attribute 
        WHERE attrelid = 'public.dispensers'::regclass AND attname = 'id' AND NOT attisdropped;

        -- Check for exact matching FK:
        -- - conrelid: public.tickets
        -- - confrelid: public.dispensers
        -- - contype: 'f' (foreign key)
        -- - conkey: exactly ARRAY[v_attnum] (single-column tickets.dispenser_id)
        -- - confkey: exactly ARRAY[v_target_attnum] (single-column dispensers.id)
        -- - confdeltype: 'n' (ON DELETE SET NULL)
        -- - convalidated: TRUE
        SELECT c.conname, c.confdeltype, c.convalidated
        INTO v_matching_fk
        FROM pg_constraint c
        WHERE c.conrelid = 'public.tickets'::regclass
          AND c.confrelid = 'public.dispensers'::regclass
          AND c.contype = 'f'
          AND c.conkey = ARRAY[v_attnum]
          AND c.confkey = ARRAY[v_target_attnum]
          AND c.confdeltype = 'n'
          AND c.convalidated = TRUE;

        IF v_matching_fk.conname IS NOT NULL THEN
            -- Exact matching valid foreign key exists; retain it
            RAISE NOTICE 'Verified existing compatible foreign key: %', v_matching_fk.conname;
        ELSE
            -- Check if any foreign key on tickets touches dispenser_id
            SELECT c.conname, 
                   conf_rel.relname AS target_table,
                   c.confdeltype,
                   c.convalidated,
                   c.conkey,
                   c.confkey
            INTO v_incompatible_fk
            FROM pg_constraint c
            LEFT JOIN pg_class conf_rel ON conf_rel.oid = c.confrelid
            WHERE c.conrelid = 'public.tickets'::regclass
              AND c.contype = 'f'
              AND v_attnum = ANY(c.conkey);

            IF v_incompatible_fk.conname IS NOT NULL THEN
                -- Incompatible constraint exists: fail with detailed diagnostic
                RAISE EXCEPTION 'Incompatible foreign key constraint "%" exists on tickets.dispenser_id (target table: %, confdeltype: %, convalidated: %, conkey: %, confkey: %). Expected exact single-column mapping tickets.dispenser_id -> dispensers.id with ON DELETE SET NULL (confdeltype=''n'') and convalidated=true.',
                    v_incompatible_fk.conname,
                    v_incompatible_fk.target_table,
                    v_incompatible_fk.confdeltype,
                    v_incompatible_fk.convalidated,
                    v_incompatible_fk.conkey,
                    v_incompatible_fk.confkey;
            ELSE
                -- No constraint exists on dispenser_id; create exact constraint
                ALTER TABLE tickets 
                ADD CONSTRAINT fk_tickets_dispenser_id 
                FOREIGN KEY (dispenser_id) REFERENCES dispensers(id) ON DELETE SET NULL;
            END IF;
        END IF;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_tickets_dispenser_id 
ON tickets (dispenser_id);

-- 3. Drop legacy overloads to ensure unambiguous function resolution (avoids 42725 / PGRST202 error)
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
    -- ------------------------------------------------------------------------
    -- 1. Idempotency Check via Advisory Lock & Request ID
    -- ------------------------------------------------------------------------
    IF p_request_id IS NOT NULL THEN
        -- Transaction-level advisory lock serializes concurrent requests with the identical request ID
        PERFORM pg_advisory_xact_lock(hashtext('ticket_issuance_' || p_request_id::text));

        SELECT * INTO v_existing_ticket 
        FROM tickets 
        WHERE request_id = p_request_id;

        IF FOUND THEN
            -- Verify parameter consistency: reject reuse of the same request_id with different issuance parameters
            IF v_existing_ticket.department_id <> p_department_id 
               OR COALESCE(v_existing_ticket.patient_name, '') <> COALESCE(p_patient_name, '')
               OR COALESCE(v_existing_ticket.patient_phone, '') <> COALESCE(p_patient_phone, '')
               OR COALESCE(v_existing_ticket.priority, 'normal') <> COALESCE(p_priority, 'normal')
               OR (v_existing_ticket.patient_id IS DISTINCT FROM p_patient_id)
               OR (v_existing_ticket.dispenser_id IS DISTINCT FROM p_dispenser_id) THEN
                RAISE EXCEPTION 'Request ID % reused with conflicting parameters', p_request_id USING ERRCODE = '23505';
            END IF;

            -- Return the previously generated ticket without incrementing department sequence
            RETURN v_existing_ticket;
        END IF;
    END IF;

    -- ------------------------------------------------------------------------
    -- 2. Validate Dispenser if specified
    -- ------------------------------------------------------------------------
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

    -- ------------------------------------------------------------------------
    -- 3. Lock and increment department sequence atomically
    -- ------------------------------------------------------------------------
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

    -- Format ticket number: minimum 3 digits, expanding gracefully beyond 999 without truncation
    v_ticket_number := COALESCE(v_dept.prefix, 'A') || LPAD(v_dept.current_sequence::TEXT, GREATEST(3, LENGTH(v_dept.current_sequence::TEXT)), '0');

    -- ------------------------------------------------------------------------
    -- 4. Insert Ticket with request_id
    -- ------------------------------------------------------------------------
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

    -- ------------------------------------------------------------------------
    -- 5. Audit Log Entry
    -- ------------------------------------------------------------------------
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
        'Ticket ' || v_ticket_number || ' generated for ' || v_dept.name || COALESCE(' (Req: ' || p_request_id::text || ')', ''),
        'system'
    );

    RETURN v_new_ticket;
END;
$$ LANGUAGE plpgsql SECURITY INVOKER;

-- 5. Preserve verified ownership
ALTER FUNCTION fn_generate_ticket(UUID, TEXT, TEXT, TEXT, UUID, UUID, UUID) OWNER TO postgres;

-- 6. Reconcile verified production baseline permissions:
-- Production ACL grants EXECUTE to PUBLIC, postgres, anon, authenticated, and service_role.
-- For this compatibility release, preserve verified permissions to guarantee zero client disruption.
GRANT EXECUTE ON FUNCTION fn_generate_ticket(UUID, TEXT, TEXT, TEXT, UUID, UUID, UUID) TO PUBLIC, anon, authenticated, service_role;

-- 7. Notify PostgREST schema cache reload
NOTIFY pgrst, 'reload schema';

COMMIT;

