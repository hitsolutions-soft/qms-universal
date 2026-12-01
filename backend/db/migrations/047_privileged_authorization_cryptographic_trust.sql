-- ============================================================================
-- Migration: 047_privileged_authorization_cryptographic_trust.sql
-- Milestone: M2.3-H2 — Privileged Authorization & Cryptographic Trust Hardening
--
-- REMEDIATIONS:
-- 1. FINDING-M2.3-H1-01 [CRITICAL]:
--    Eliminate manufacturable supervisor authorizations by establishing
--    dedicated database security ownership (qms_security_owner) and cryptographic
--    HMAC-SHA256 signature verification inside PostgreSQL pgcrypto.
-- 2. FINDING-M2.3-H1-02 [MEDIUM]:
--    Revoke public execution rights on privileged supervisor override function;
--    grant EXECUTE exclusively to designated application roles.
-- 3. FINDING-M2.3-H1-03 [LOW]:
--    Implement safe automated retention cleanup for expired authorization nonces.
-- ============================================================================

-- 1. Ensure Required Extensions
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 2. Create Dedicated Non-Login Security Owner Role
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qms_security_owner') THEN
        CREATE ROLE qms_security_owner WITH NOLOGIN NOINHERIT;
    END IF;
END $$;

GRANT USAGE ON SCHEMA public TO qms_security_owner;
GRANT CREATE ON SCHEMA public TO qms_security_owner;

-- 3. Create Protected Keys Table (Verification Secret Store)
CREATE TABLE IF NOT EXISTS public.qms_supervisor_override_keys (
    key_id VARCHAR(64) PRIMARY KEY,
    key_secret BYTEA NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'active', -- 'active', 'retired'
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    activated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    retired_at TIMESTAMPTZ
);

ALTER TABLE public.qms_supervisor_override_keys OWNER TO qms_security_owner;
REVOKE ALL ON TABLE public.qms_supervisor_override_keys FROM PUBLIC;

-- 4. Create Protected Nonces Table (Single-Use Replay Prevention)
CREATE TABLE IF NOT EXISTS public.qms_supervisor_override_nonces (
    nonce UUID PRIMARY KEY,
    admin_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    department_id UUID NOT NULL REFERENCES public.departments(id) ON DELETE CASCADE,
    request_id UUID NOT NULL,
    consumed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_qms_override_nonces_expiry
    ON public.qms_supervisor_override_nonces (expires_at);

ALTER TABLE public.qms_supervisor_override_nonces OWNER TO qms_security_owner;
REVOKE ALL ON TABLE public.qms_supervisor_override_nonces FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.table_constraints
        WHERE constraint_name = 'qms_supervisor_override_nonces_admin_id_fkey'
    ) THEN
        ALTER TABLE public.qms_supervisor_override_nonces
            DROP CONSTRAINT qms_supervisor_override_nonces_admin_id_fkey,
            ADD CONSTRAINT qms_supervisor_override_nonces_admin_id_fkey
                FOREIGN KEY (admin_id) REFERENCES public.users(id) ON DELETE CASCADE;
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.table_constraints
        WHERE constraint_name = 'qms_supervisor_override_nonces_department_id_fkey'
    ) THEN
        ALTER TABLE public.qms_supervisor_override_nonces
            DROP CONSTRAINT qms_supervisor_override_nonces_department_id_fkey,
            ADD CONSTRAINT qms_supervisor_override_nonces_department_id_fkey
                FOREIGN KEY (department_id) REFERENCES public.departments(id) ON DELETE CASCADE;
    END IF;
END $$;

-- 5. Create Transaction-Scoped Active Overrides Table (Replaces DISABLE TRIGGER DDL)
CREATE TABLE IF NOT EXISTS public.qms_supervisor_override_active_overrides (
    txid BIGINT NOT NULL,
    department_id UUID NOT NULL REFERENCES public.departments(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (txid, department_id)
);

ALTER TABLE public.qms_supervisor_override_active_overrides OWNER TO qms_security_owner;
REVOKE ALL ON TABLE public.qms_supervisor_override_active_overrides FROM PUBLIC;

-- 6. Harden Existing Migration 046 Authorizations Table
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'qms_supervisor_override_authorizations') THEN
        ALTER TABLE public.qms_supervisor_override_authorizations OWNER TO qms_security_owner;
        REVOKE ALL ON TABLE public.qms_supervisor_override_authorizations FROM PUBLIC;
    END IF;
END $$;

-- 6b. Revoke direct privileges on all override security tables from existing non-superuser app/owner roles
DO $$
DECLARE
    v_role TEXT;
BEGIN
    FOR v_role IN
        SELECT rolname
        FROM pg_roles
        WHERE NOT rolsuper
          AND rolname <> 'qms_security_owner'
          AND (
              rolname IN ('qms_app', 'qms_lahore_dev', 'qms_peshawar_dev')
              OR oid = (SELECT datdba FROM pg_database WHERE datname = current_database())
          )
    LOOP
        EXECUTE format('REVOKE ALL ON TABLE public.qms_supervisor_override_keys FROM %I', v_role);
        EXECUTE format('REVOKE ALL ON TABLE public.qms_supervisor_override_nonces FROM %I', v_role);
        EXECUTE format('REVOKE ALL ON TABLE public.qms_supervisor_override_active_overrides FROM %I', v_role);
        IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'qms_supervisor_override_authorizations') THEN
            EXECUTE format('REVOKE ALL ON TABLE public.qms_supervisor_override_authorizations FROM %I', v_role);
        END IF;
    END LOOP;
END $$;

-- 7. Grant Privileges on Dependent Tables to qms_security_owner
GRANT SELECT ON public.users TO qms_security_owner;
GRANT SELECT, UPDATE ON public.departments TO qms_security_owner;
GRANT SELECT ON public.tickets TO qms_security_owner;
GRANT SELECT, INSERT, UPDATE ON public.qms_sequence_reset_state TO qms_security_owner;
GRANT SELECT, INSERT, UPDATE ON public.qms_sequence_reset_requests TO qms_security_owner;
GRANT SELECT, INSERT ON public.activities TO qms_security_owner;
GRANT SELECT, INSERT ON public.sync_outbox TO qms_security_owner;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO qms_security_owner;

-- 8. Hardened Sequence Reset Trigger Function
CREATE OR REPLACE FUNCTION public.fn_check_sequence_reset_active_tickets()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_active_count INT;
    v_is_authorized BOOLEAN := FALSE;
BEGIN
    IF NEW.current_sequence = 0 AND OLD.current_sequence > 0 THEN
        -- Check if active operational consultation tickets exist
        SELECT COUNT(*) INTO v_active_count
        FROM public.tickets
        WHERE department_id = NEW.id
          AND status IN ('called', 'serving', 'hold');

        IF v_active_count > 0 THEN
            -- Check if current transaction has an active cryptographically verified supervisor override
            SELECT EXISTS (
                SELECT 1 FROM public.qms_supervisor_override_active_overrides
                WHERE txid = txid_current()
                  AND department_id = NEW.id
            ) INTO v_is_authorized;

            IF NOT v_is_authorized THEN
                RAISE EXCEPTION 'Cannot reset ticket sequence for department %: % active consultation tickets in progress (called/serving/hold)', NEW.id, v_active_count
                USING ERRCODE = '23514';
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

ALTER FUNCTION public.fn_check_sequence_reset_active_tickets() OWNER TO qms_security_owner;

DROP TRIGGER IF EXISTS trg_prevent_sequence_reset_on_active_tickets ON public.departments;
CREATE TRIGGER trg_prevent_sequence_reset_on_active_tickets
BEFORE UPDATE OF current_sequence ON public.departments
FOR EACH ROW
EXECUTE FUNCTION public.fn_check_sequence_reset_active_tickets();

-- 9. Drop Legacy Migration 046 Function Signature
DROP FUNCTION IF EXISTS public.fn_supervisor_override_sequence_reset(UUID, UUID, TEXT, TEXT, UUID, TEXT);

-- 10. Privileged Cryptographically Verified Supervisor Reset Function
CREATE OR REPLACE FUNCTION public.fn_supervisor_override_sequence_reset(
    p_department_id UUID,
    p_admin_id UUID,
    p_confirmation_phrase TEXT,
    p_reason TEXT,
    p_request_id UUID,
    p_issued_at BIGINT,
    p_expires_at BIGINT,
    p_nonce UUID,
    p_key_id VARCHAR(64),
    p_hmac_signature VARCHAR(64)
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_key_secret BYTEA;
    v_key_status VARCHAR(20);
    v_reason_hash TEXT;
    v_canonical_payload TEXT;
    v_calculated_signature TEXT;
    v_verified_admin_id UUID;
    v_admin_username VARCHAR(100);
    v_admin_role VARCHAR(50);
    v_dept_name VARCHAR(150);
    v_dept_prefix VARCHAR(10);
    v_old_sequence INT;
    v_next_number VARCHAR(20);
    v_active_tickets JSONB;
    v_now_epoch BIGINT;
    v_rows_affected INT;
    v_result JSONB;
BEGIN
    -- 1. Input Sanity Checks
    IF p_department_id IS NULL OR p_admin_id IS NULL OR p_request_id IS NULL OR p_nonce IS NULL THEN
        RAISE EXCEPTION 'All UUID parameters (department, admin, request, nonce) are required'
        USING ERRCODE = '22023';
    END IF;

    IF p_confirmation_phrase IS DISTINCT FROM 'OVERRIDE ACTIVE TICKETS' THEN
        RAISE EXCEPTION 'Supervisor override rejected: invalid confirmation phrase'
        USING ERRCODE = '22023';
    END IF;

    IF p_reason IS NULL OR LENGTH(TRIM(p_reason)) < 5 THEN
        RAISE EXCEPTION 'Supervisor override rejected: reason must be at least 5 characters'
        USING ERRCODE = '22023';
    END IF;

    IF p_key_id IS NULL OR p_hmac_signature IS NULL OR LENGTH(p_hmac_signature) != 64 THEN
        RAISE EXCEPTION 'Supervisor override rejected: invalid key ID or HMAC signature format'
        USING ERRCODE = '22023';
    END IF;

    -- 2. Timestamp & Expiry Validation
    v_now_epoch := EXTRACT(EPOCH FROM clock_timestamp())::BIGINT;
    IF p_expires_at <= v_now_epoch THEN
        RAISE EXCEPTION 'Supervisor override rejected: authorization signature has expired'
        USING ERRCODE = '42501';
    END IF;

    -- Reject if issued in the future beyond 15-second clock skew tolerance
    IF p_issued_at > (v_now_epoch + 15) THEN
        RAISE EXCEPTION 'Supervisor override rejected: authorization signature issued in the future'
        USING ERRCODE = '42501';
    END IF;

    -- 3. Retrieve Verification Secret from Protected Object
    SELECT key_secret, status INTO v_key_secret, v_key_status
      FROM public.qms_supervisor_override_keys
     WHERE key_id = p_key_id;

    IF v_key_secret IS NULL THEN
        RAISE EXCEPTION 'Supervisor override rejected: unknown or invalid key ID'
        USING ERRCODE = '42501';
    END IF;

    IF v_key_status IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION 'Supervisor override rejected: signing key is retired'
        USING ERRCODE = '42501';
    END IF;

    -- 4. Reconstruct Canonical Payload & Verify Cryptographic HMAC
    v_reason_hash := encode(digest(TRIM(p_reason), 'sha256'), 'hex');
    v_canonical_payload := 'QMS-SUPERVISOR-AUTH-V1' || E'\n' ||
      'admin_id:' || LOWER(p_admin_id::text) || E'\n' ||
      'department_id:' || LOWER(p_department_id::text) || E'\n' ||
      'request_id:' || LOWER(p_request_id::text) || E'\n' ||
      'confirmation:' || p_confirmation_phrase || E'\n' ||
      'reason_sha256:' || v_reason_hash || E'\n' ||
      'issued_at:' || p_issued_at::text || E'\n' ||
      'expires_at:' || p_expires_at::text || E'\n' ||
      'nonce:' || LOWER(p_nonce::text);

    v_calculated_signature := encode(hmac(v_canonical_payload::bytea, v_key_secret, 'sha256'), 'hex');

    -- Constant-time comparison using sha256 digests
    IF digest(LOWER(v_calculated_signature), 'sha256') IS DISTINCT FROM digest(LOWER(p_hmac_signature), 'sha256') THEN
        RAISE EXCEPTION 'Supervisor override rejected: invalid cryptographic authorization signature'
        USING ERRCODE = '42501';
    END IF;

    -- 5. Atomic Nonce Consumption (Replay Prevention)
    INSERT INTO public.qms_supervisor_override_nonces (
        nonce, admin_id, department_id, request_id, consumed_at, expires_at
    ) VALUES (
        p_nonce, p_admin_id, p_department_id, p_request_id, clock_timestamp(), to_timestamp(p_expires_at)
    ) ON CONFLICT (nonce) DO NOTHING;

    GET DIAGNOSTICS v_rows_affected = ROW_COUNT;
    IF v_rows_affected = 0 THEN
        RAISE EXCEPTION 'Supervisor override rejected: authorization nonce has already been consumed'
        USING ERRCODE = '42501';
    END IF;

    -- 6. Independent Database Verification of Administrator Role & Status
    SELECT id, username, role INTO v_verified_admin_id, v_admin_username, v_admin_role
      FROM public.users
     WHERE id = p_admin_id
       AND role = 'admin'
       AND is_active = true;

    IF v_verified_admin_id IS NULL THEN
        RAISE EXCEPTION 'Supervisor override authorization requires an active administrator'
        USING ERRCODE = '42501';
    END IF;

    -- 7. Lock Department & Acquire Sequence State
    SELECT name, COALESCE(prefix, 'A'), current_sequence
      INTO v_dept_name, v_dept_prefix, v_old_sequence
      FROM public.departments
     WHERE id = p_department_id
       FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Department % not found', p_department_id
        USING ERRCODE = '02000';
    END IF;

    v_next_number := v_dept_prefix || '001';

    -- 8. Record State in Sequence Reset State & Requests
    INSERT INTO public.qms_sequence_reset_requests (id, admin_id, selection, result)
    VALUES (p_request_id, p_admin_id, ARRAY[p_department_id], '{}'::jsonb)
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.qms_sequence_reset_state(department_id, reset_at, request_id)
    VALUES (p_department_id, clock_timestamp(), p_request_id)
    ON CONFLICT (department_id) DO UPDATE
      SET reset_at = EXCLUDED.reset_at,
          request_id = EXCLUDED.request_id;

    -- 9. Authorize Active Overrides in this Transaction and Execute Update
    INSERT INTO public.qms_supervisor_override_active_overrides (txid, department_id)
    VALUES (txid_current(), p_department_id)
    ON CONFLICT (txid, department_id) DO NOTHING;

    UPDATE public.departments
       SET current_sequence = 0,
           sequence_date = (clock_timestamp() AT TIME ZONE 'Asia/Karachi')::DATE,
           updated_at = clock_timestamp()
     WHERE id = p_department_id;

    DELETE FROM public.qms_supervisor_override_active_overrides
     WHERE txid = txid_current() AND department_id = p_department_id;

    -- 10. Query Active Consultation Tickets for Audit Evidence
    SELECT jsonb_agg(jsonb_build_object('id', id, 'ticket_number', ticket_number, 'status', status))
      INTO v_active_tickets
      FROM public.tickets
     WHERE department_id = p_department_id
       AND status IN ('called', 'serving', 'hold');

    -- 11. Write Authoritative Audit Log to Activities Table
    INSERT INTO public.activities(
        action, department_id, details, "user", created_at
    ) VALUES (
        'TICKET_SEQUENCE_RESTARTED_SUPERVISOR_OVERRIDE',
        p_department_id,
        json_build_object(
            'requestId', p_request_id,
            'previousSequence', v_old_sequence,
            'nextNumber', v_next_number,
            'historyPreserved', true,
            'liveTicketsDoNotBlock', true,
            'waitingTicketsDoNotBlock', true,
            'skippedTicketsDoNotBlock', true,
            'activeTicketsBlocked', false,
            'supervisorOverride', true,
            'supervisorId', p_admin_id,
            'supervisorName', v_admin_username,
            'supervisorReason', TRIM(p_reason),
            'keyId', p_key_id,
            'resetAt', clock_timestamp(),
            'activeTicketsAtReset', COALESCE(v_active_tickets, '[]'::jsonb)
        )::text,
        v_admin_username,
        clock_timestamp()
    );

    -- 12. Retention Cleanup of Expired Nonces Older than 7 Days (FINDING-M2.3-H1-03)
    DELETE FROM public.qms_supervisor_override_nonces
     WHERE expires_at < (clock_timestamp() - INTERVAL '7 days');

    v_result := jsonb_build_object(
        'success', true,
        'departmentId', p_department_id,
        'previousSequence', v_old_sequence,
        'nextNumber', v_next_number,
        'resetAt', clock_timestamp(),
        'supervisorOverride', true
    );

    RETURN v_result;
END;
$$;

-- Function Privileges Hardening (FINDING-M2.3-H1-02)
ALTER FUNCTION public.fn_supervisor_override_sequence_reset(
    UUID, UUID, TEXT, TEXT, UUID, BIGINT, BIGINT, UUID, VARCHAR, VARCHAR
) OWNER TO qms_security_owner;

REVOKE ALL ON FUNCTION public.fn_supervisor_override_sequence_reset(
    UUID, UUID, TEXT, TEXT, UUID, BIGINT, BIGINT, UUID, VARCHAR, VARCHAR
) FROM PUBLIC;

DO $$
DECLARE
    v_designated_role TEXT;
    v_other_role TEXT;
BEGIN
    v_designated_role := CASE current_database()
        WHEN 'hospital_qms' THEN 'qms_app'
        WHEN 'hospital_qms_lahore_dev' THEN 'qms_lahore_dev'
        WHEN 'hospital_qms_peshawar_dev' THEN 'qms_peshawar_dev'
        ELSE NULL
    END;

    -- Explicitly revoke EXECUTE from all non-superuser roles (including DB owner and other branch roles)
    -- before granting solely to the designated application role for current_database().
    FOR v_other_role IN
        SELECT rolname
        FROM pg_roles
        WHERE NOT rolsuper
          AND rolname <> 'qms_security_owner'
          AND (
              rolname IN ('qms_app', 'qms_lahore_dev', 'qms_peshawar_dev')
              OR oid = (SELECT datdba FROM pg_database WHERE datname = current_database())
          )
    LOOP
        EXECUTE format(
            'REVOKE ALL ON FUNCTION public.fn_supervisor_override_sequence_reset(UUID, UUID, TEXT, TEXT, UUID, BIGINT, BIGINT, UUID, VARCHAR, VARCHAR) FROM %I',
            v_other_role
        );
    END LOOP;

    IF v_designated_role IS NULL THEN
        RAISE NOTICE 'No designated application role mapped for database %; fn_supervisor_override_sequence_reset EXECUTE remains revoked for all non-superuser roles', current_database();
        RETURN;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_roles
        WHERE rolname = v_designated_role
          AND NOT rolsuper
          AND rolcanlogin
          AND NOT rolcreaterole
          AND NOT rolbypassrls
          AND rolname <> 'qms_security_owner'
    ) THEN
        RAISE EXCEPTION 'Designated application role % for database % does not exist or violates least-privilege requirements',
            v_designated_role, current_database();
    END IF;

    EXECUTE format(
        'GRANT EXECUTE ON FUNCTION public.fn_supervisor_override_sequence_reset(UUID, UUID, TEXT, TEXT, UUID, BIGINT, BIGINT, UUID, VARCHAR, VARCHAR) TO %I',
        v_designated_role
    );
END $$;
