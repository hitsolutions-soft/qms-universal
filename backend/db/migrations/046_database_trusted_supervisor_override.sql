-- ============================================================================
-- Migration: 046_database_trusted_supervisor_override.sql
-- Milestone: M2.3-H1 — Database-Trusted Supervisor Override Hardening
-- Finding: FINDING-M2.3-H-01 (Eliminate unauthenticated GUC override bypass)
-- Description:
--   1. Replaces fn_check_sequence_reset_active_tickets trigger function on departments:
--      - Completely removes any reliance on caller-controlled GUC settings (qms.supervisor_override).
--      - Directly executed SQL UPDATE statements against current_sequence = 0 are
--        UNCONDITIONALLY REJECTED when active consultation tickets (called/serving/hold) exist.
--      - Only permits sequence reset during active consultations when executed within
--        the trusted privileged SECURITY DEFINER function fn_supervisor_override_sequence_reset.
--   2. Creates ephemeral authorization ticket table: qms_supervisor_override_authorizations
--      - Enforces cryptographic single-use token binding between authenticated supervisor
--        and the privileged database reset operation.
--   3. Creates privileged SECURITY DEFINER function: fn_supervisor_override_sequence_reset
--      - Validates confirmation phrase ('OVERRIDE ACTIVE TICKETS').
--      - Validates justification reason (length >= 5).
--      - Validates supervisor account in users table (role = 'admin' AND is_active = true).
--      - Validates single-use ephemeral authorization token (unexpired, unconsumed).
--      - Atomically consumes token to prevent replay attacks.
--      - Atomically resets department sequence, updates reset state, and records audit log.
--      - Configured with secure fixed search_path = public, pg_temp.
-- ============================================================================

-- 0. Ensure pgcrypto extension is available for secure token hashing
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Ephemeral Supervisor Override Authorizations Table
CREATE TABLE IF NOT EXISTS qms_supervisor_override_authorizations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    admin_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    department_id UUID NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
    request_id UUID NOT NULL,
    auth_token_hash TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_qms_supervisor_override_auth_lookup
    ON qms_supervisor_override_authorizations(admin_id, department_id, request_id, auth_token_hash)
    WHERE consumed_at IS NULL;

-- 2. Hardened Database Trigger Function (Zero GUC Trust)
CREATE OR REPLACE FUNCTION fn_check_sequence_reset_active_tickets()
RETURNS TRIGGER AS $$
DECLARE
    v_active_count INT;
    v_context TEXT;
    v_is_privileged BOOLEAN := false;
BEGIN
    -- Only enforce when current_sequence is being reset to 0 from a positive sequence
    IF NEW.current_sequence = 0 AND OLD.current_sequence > 0 THEN
        SELECT COUNT(*) INTO v_active_count
        FROM tickets
        WHERE department_id = NEW.id
          AND status IN ('called', 'serving', 'hold');

        IF v_active_count > 0 THEN
            -- Check call stack execution context via PostgreSQL diagnostics
            GET DIAGNOSTICS v_context = PG_CONTEXT;
            IF v_context LIKE '%fn_supervisor_override_sequence_reset%' THEN
                v_is_privileged := true;
            END IF;

            IF NOT v_is_privileged THEN
                RAISE EXCEPTION 'Cannot reset ticket sequence for department %: % active consultation tickets in progress (called/serving/hold)', NEW.id, v_active_count
                USING ERRCODE = '23514'; -- check_violation
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_sequence_reset_on_active_tickets ON departments;
CREATE TRIGGER trg_prevent_sequence_reset_on_active_tickets
BEFORE UPDATE OF current_sequence ON departments
FOR EACH ROW
EXECUTE FUNCTION fn_check_sequence_reset_active_tickets();

-- 3. Privileged SECURITY DEFINER Override Function
CREATE OR REPLACE FUNCTION fn_supervisor_override_sequence_reset(
    p_department_id UUID,
    p_admin_id UUID,
    p_confirmation TEXT,
    p_reason TEXT,
    p_request_id UUID,
    p_auth_token TEXT
)
RETURNS JSONB AS $$
DECLARE
    v_user RECORD;
    v_dept RECORD;
    v_token_hash TEXT;
    v_auth_id UUID;
    v_active_tickets JSONB;
    v_details JSONB;
    v_reset_at TIMESTAMPTZ;
BEGIN
    -- 1. Confirmation phrase validation
    IF p_confirmation IS DISTINCT FROM 'OVERRIDE ACTIVE TICKETS' THEN
        RAISE EXCEPTION 'Invalid confirmation phrase. Type OVERRIDE ACTIVE TICKETS to confirm.'
        USING ERRCODE = '22023'; -- invalid_parameter_value
    END IF;

    -- 2. Justification reason validation
    IF p_reason IS NULL OR length(trim(p_reason)) < 5 THEN
        RAISE EXCEPTION 'Supervisor override requires a valid justification of at least 5 characters.'
        USING ERRCODE = '22023'; -- invalid_parameter_value
    END IF;

    -- 3. Authoritative database user role & account status validation
    SELECT id, username, role, is_active INTO v_user
    FROM users
    WHERE id = p_admin_id;

    IF NOT FOUND OR v_user.is_active IS NOT TRUE THEN
        RAISE EXCEPTION 'Supervisor account not found or inactive.'
        USING ERRCODE = '42501'; -- insufficient_privilege
    END IF;

    IF v_user.role <> 'admin' THEN
        RAISE EXCEPTION 'Supervisor override rejected: administrative role required.'
        USING ERRCODE = '42501'; -- insufficient_privilege
    END IF;

    -- 4. Single-use ephemeral authorization token validation
    IF p_auth_token IS NULL OR length(trim(p_auth_token)) < 32 THEN
        RAISE EXCEPTION 'Unauthorized supervisor override: missing, invalid, or expired authorization token.'
        USING ERRCODE = '42501'; -- insufficient_privilege
    END IF;

    v_token_hash := encode(digest(p_auth_token, 'sha256'), 'hex');

    SELECT id INTO v_auth_id
    FROM qms_supervisor_override_authorizations
    WHERE admin_id = p_admin_id
      AND department_id = p_department_id
      AND request_id = p_request_id
      AND auth_token_hash = v_token_hash
      AND consumed_at IS NULL
      AND expires_at > clock_timestamp()
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Unauthorized supervisor override: missing, invalid, or expired authorization token.'
        USING ERRCODE = '42501'; -- insufficient_privilege
    END IF;

    -- Atomically consume the token to prevent replay attacks
    UPDATE qms_supervisor_override_authorizations
    SET consumed_at = clock_timestamp()
    WHERE id = v_auth_id;

    -- 5. Lock department row FOR UPDATE
    SELECT * INTO v_dept
    FROM departments
    WHERE id = p_department_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Department not found' USING ERRCODE = 'P0002';
    END IF;

    -- 6. Collect active tickets for audit trail
    SELECT jsonb_agg(jsonb_build_object('id', id, 'ticketNumber', ticket_number, 'status', status))
    INTO v_active_tickets
    FROM tickets
    WHERE department_id = p_department_id
      AND status IN ('called', 'serving', 'hold');

    v_reset_at := clock_timestamp();

    -- 7. Reset department sequence
    UPDATE departments
    SET current_sequence = 0,
        sequence_date = (NOW() AT TIME ZONE 'Asia/Karachi')::DATE,
        updated_at = NOW()
    WHERE id = p_department_id;

    -- 8. Update sequence reset state (ensure request idempotency record exists)
    INSERT INTO qms_sequence_reset_requests(id, admin_id, selection, result)
    VALUES(p_request_id, p_admin_id, ARRAY[p_department_id], jsonb_build_object('success', true, 'supervisorOverride', true))
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO qms_sequence_reset_state(department_id, reset_at, request_id)
    VALUES(p_department_id, v_reset_at, p_request_id)
    ON CONFLICT(department_id) DO UPDATE
        SET reset_at = EXCLUDED.reset_at,
            request_id = EXCLUDED.request_id;

    -- 9. Record audit event in activities table
    v_details := jsonb_build_object(
        'requestId', p_request_id,
        'previousSequence', v_dept.current_sequence,
        'nextNumber', COALESCE(v_dept.prefix, 'A') || '001',
        'historyPreserved', true,
        'liveTicketsDoNotBlock', true,
        'waitingTicketsDoNotBlock', true,
        'skippedTicketsDoNotBlock', true,
        'activeTicketsBlocked', false,
        'supervisorOverride', true,
        'supervisorId', p_admin_id,
        'supervisorName', v_user.username,
        'supervisorReason', trim(p_reason),
        'activeTicketsAtReset', COALESCE(v_active_tickets, '[]'::jsonb)
    );

    INSERT INTO activities(action, department_id, details, "user")
    VALUES('TICKET_SEQUENCE_RESTARTED_SUPERVISOR_OVERRIDE', p_department_id, v_details, v_user.username);

    RETURN jsonb_build_object(
        'success', true,
        'departmentId', p_department_id,
        'previousSequence', v_dept.current_sequence,
        'nextNumber', COALESCE(v_dept.prefix, 'A') || '001',
        'resetAt', v_reset_at,
        'supervisorOverride', true
    );
END;
$$ LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp;

-- 4. Explicit Function Execution Privileges
REVOKE ALL ON FUNCTION fn_supervisor_override_sequence_reset(UUID, UUID, TEXT, TEXT, UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fn_supervisor_override_sequence_reset(UUID, UUID, TEXT, TEXT, UUID, TEXT) TO CURRENT_USER;
