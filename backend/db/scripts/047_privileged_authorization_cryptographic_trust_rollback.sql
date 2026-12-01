-- ============================================================================
-- Rollback: 047_privileged_authorization_cryptographic_trust_rollback.sql
-- Milestone: M2.3-H2 — Privileged Authorization & Cryptographic Trust Hardening
--
-- Description:
--   1. Drops 10-argument privileged function fn_supervisor_override_sequence_reset
--   2. Drops tables: qms_supervisor_override_active_overrides,
--                    qms_supervisor_override_nonces,
--                    qms_supervisor_override_keys
--   3. Restores migration 046 trigger function fn_check_sequence_reset_active_tickets
--   4. Restores migration 046 function fn_supervisor_override_sequence_reset
--
-- SECURITY NOTE ON ROLLBACK:
--   Rolling back restores migration 046 token-table authorization model.
--   It does NOT restore the unsafe migration 045 GUC bypass.
-- ============================================================================

-- 1. Drop 10-parameter Privileged Cryptographic Function
DROP FUNCTION IF EXISTS public.fn_supervisor_override_sequence_reset(
    UUID, UUID, TEXT, TEXT, UUID, BIGINT, BIGINT, UUID, VARCHAR, VARCHAR
);

-- 2. Drop M2.3-H2 Tables
DROP TABLE IF EXISTS public.qms_supervisor_override_active_overrides CASCADE;
DROP TABLE IF EXISTS public.qms_supervisor_override_nonces CASCADE;
DROP TABLE IF EXISTS public.qms_supervisor_override_keys CASCADE;

-- 3. Restore 046 Trigger Function
CREATE OR REPLACE FUNCTION public.fn_check_sequence_reset_active_tickets()
RETURNS TRIGGER AS $$
DECLARE
    v_active_count INT;
BEGIN
    IF NEW.current_sequence = 0 AND OLD.current_sequence > 0 THEN
        SELECT COUNT(*) INTO v_active_count
        FROM public.tickets
        WHERE department_id = NEW.id
          AND status IN ('called', 'serving', 'hold');

        IF v_active_count > 0 THEN
            RAISE EXCEPTION 'Cannot reset ticket sequence for department %: % active consultation tickets in progress (called/serving/hold)', NEW.id, v_active_count
            USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_sequence_reset_on_active_tickets ON public.departments;
CREATE TRIGGER trg_prevent_sequence_reset_on_active_tickets
BEFORE UPDATE OF current_sequence ON public.departments
FOR EACH ROW
EXECUTE FUNCTION public.fn_check_sequence_reset_active_tickets();

-- 4. Restore 046 6-parameter Function
CREATE OR REPLACE FUNCTION public.fn_supervisor_override_sequence_reset(
    p_department_id UUID,
    p_admin_id UUID,
    p_confirmation_phrase TEXT,
    p_reason TEXT,
    p_request_id UUID,
    p_raw_token TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_token_hash TEXT;
    v_auth_record RECORD;
    v_verified_admin_id UUID;
    v_admin_username VARCHAR(100);
    v_dept_name VARCHAR(150);
    v_dept_prefix VARCHAR(10);
    v_old_sequence INT;
    v_next_number VARCHAR(20);
    v_result JSONB;
BEGIN
    IF p_confirmation_phrase IS DISTINCT FROM 'RESET-CONFIRMED' THEN
        RAISE EXCEPTION 'Supervisor override rejected: invalid confirmation phrase'
        USING ERRCODE = '22023';
    END IF;

    IF p_reason IS NULL OR LENGTH(TRIM(p_reason)) < 10 THEN
        RAISE EXCEPTION 'Supervisor override rejected: justification reason must be at least 10 characters'
        USING ERRCODE = '22023';
    END IF;

    IF p_raw_token IS NULL OR LENGTH(TRIM(p_raw_token)) = 0 THEN
        RAISE EXCEPTION 'Supervisor override rejected: authorization token is required'
        USING ERRCODE = '42501';
    END IF;

    v_token_hash := encode(digest(p_raw_token, 'sha256'), 'hex');

    SELECT * INTO v_auth_record
    FROM qms_supervisor_override_authorizations
    WHERE auth_token_hash = v_token_hash
      AND department_id = p_department_id
      AND admin_id = p_admin_id
      AND expires_at > NOW()
      AND consumed_at IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Supervisor override authorization token is invalid, expired, or already consumed'
        USING ERRCODE = '42501';
    END IF;

    UPDATE qms_supervisor_override_authorizations
    SET consumed_at = NOW()
    WHERE id = v_auth_record.id;

    SELECT id, username INTO v_verified_admin_id, v_admin_username
    FROM users
    WHERE id = p_admin_id
      AND role = 'admin'
      AND is_active = true;

    IF v_verified_admin_id IS NULL THEN
        RAISE EXCEPTION 'Supervisor override authorization requires an active administrator'
        USING ERRCODE = '42501';
    END IF;

    SELECT name, COALESCE(prefix, 'A'), current_sequence
    INTO v_dept_name, v_dept_prefix, v_old_sequence
    FROM departments
    WHERE id = p_department_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Department % not found', p_department_id
        USING ERRCODE = '02000';
    END IF;

    v_next_number := v_dept_prefix || '001';

    INSERT INTO qms_sequence_reset_requests (id, admin_id, selection, result)
    VALUES (p_request_id, p_admin_id, ARRAY[p_department_id], '{}'::jsonb)
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO qms_sequence_reset_state(department_id, reset_at, request_id)
    VALUES (p_department_id, NOW(), p_request_id)
    ON CONFLICT (department_id) DO UPDATE
      SET reset_at = EXCLUDED.reset_at,
          request_id = EXCLUDED.request_id;

    ALTER TABLE departments DISABLE TRIGGER trg_prevent_sequence_reset_on_active_tickets;

    UPDATE departments
       SET current_sequence = 0,
           sequence_date = (NOW() AT TIME ZONE 'Asia/Karachi')::DATE,
           updated_at = NOW()
     WHERE id = p_department_id;

    ALTER TABLE departments ENABLE TRIGGER trg_prevent_sequence_reset_on_active_tickets;

    INSERT INTO activities(action, department_id, details, "user", created_at)
    VALUES (
        'TICKET_SEQUENCE_RESTARTED',
        p_department_id,
        json_build_object(
            'supervisorOverride', true,
            'overrideReason', TRIM(p_reason),
            'requestId', p_request_id,
            'adminId', p_admin_id,
            'previousSequence', v_old_sequence,
            'nextNumber', v_next_number,
            'resetAt', NOW()
        )::text,
        v_admin_username,
        NOW()
    );

    v_result := jsonb_build_object(
        'success', true,
        'departmentId', p_department_id,
        'previousSequence', v_old_sequence,
        'nextNumber', v_next_number,
        'resetAt', NOW(),
        'supervisorOverride', true
    );

    RETURN v_result;
END;
$$;
