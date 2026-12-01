-- Migration: 024_branch_identity_and_ingestion_safety.sql
-- Purpose: 
-- 1. Correct branch-identity handling by removing all shared fallback UUIDs across reset and trigger functions.
-- 2. Use installation's permanent, persisted branch identity directly from system_settings.branch_uuid.
-- 3. Fail with an actionable error if branch identity is unavailable when local ticket insertion is attempted.
-- 4. Backfill local ticket records only when their ownership is established (i.e. system_settings.branch_uuid is configured).
-- 5. Explicitly separate single-branch local behavior from multi-branch cloud ingestion:
--    - Single-branch local issuance: stamps installation's permanent branch_uuid.
--    - Multi-branch cloud ingestion: preserves supplied branch_uuid; never silently overwrites it.
-- 6. Enforce reset boundaries and shared transactional advisory locks strictly per target branch UUID.

-- 1. Backfill local tickets only when local branch ownership is established
DO $$
DECLARE
    v_local_branch UUID;
BEGIN
    SELECT branch_uuid INTO v_local_branch FROM system_settings WHERE branch_uuid IS NOT NULL LIMIT 1;

    IF v_local_branch IS NOT NULL THEN
        UPDATE tickets
        SET branch_uuid = v_local_branch
        WHERE branch_uuid IS NULL;
    ELSE
        RAISE NOTICE 'Local branch identity not yet established in system_settings; existing tickets left unstamped until ownership is established.';
    END IF;
END $$;

-- 2. Update fn_record_branch_ticket_reset to remove fallback UUIDs and fail actionably if unavailable
CREATE OR REPLACE FUNCTION fn_record_branch_ticket_reset(
    p_branch_uuid UUID,
    p_hospital_id UUID,
    p_reset_at TIMESTAMPTZ
) RETURNS TIMESTAMPTZ AS $$
DECLARE
    v_effective_reset TIMESTAMPTZ;
    v_target_branch UUID;
BEGIN
    v_target_branch := p_branch_uuid;
    IF v_target_branch IS NULL THEN
        SELECT branch_uuid INTO v_target_branch FROM system_settings WHERE branch_uuid IS NOT NULL LIMIT 1;
    END IF;

    IF v_target_branch IS NULL THEN
        RAISE EXCEPTION 'BRANCH_IDENTITY_UNAVAILABLE: Cannot record ticket reset boundary without a permanent branch identity configured in system_settings.branch_uuid.'
            USING ERRCODE = '23502'; -- not_null_violation
    END IF;

    -- Acquire exclusive transactional advisory lock for this branch to serialize concurrent ticket operations
    PERFORM pg_advisory_xact_lock(hashtext('qms_branch_reset_' || v_target_branch::text));

    -- Upsert boundary record; takes row-level exclusive lock on branch_uuid
    INSERT INTO branch_reset_boundaries (branch_uuid, hospital_id, last_ticket_reset_at, reset_count, updated_at)
    VALUES (v_target_branch, p_hospital_id, p_reset_at, 1, NOW())
    ON CONFLICT (branch_uuid) DO UPDATE
    SET 
        last_ticket_reset_at = GREATEST(branch_reset_boundaries.last_ticket_reset_at, EXCLUDED.last_ticket_reset_at),
        reset_count = branch_reset_boundaries.reset_count + 1,
        hospital_id = COALESCE(EXCLUDED.hospital_id, branch_reset_boundaries.hospital_id),
        updated_at = NOW()
    RETURNING last_ticket_reset_at INTO v_effective_reset;

    -- Also keep system_settings in sync if it matches this branch
    UPDATE system_settings
    SET last_ticket_reset_at = v_effective_reset,
        updated_at = NOW()
    WHERE (branch_uuid IS NOT DISTINCT FROM v_target_branch);

    RETURN v_effective_reset;
END;
$$ LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public;

-- 3. Update fn_execute_branch_ticket_reset to remove fallback UUIDs and fail actionably if unavailable
CREATE OR REPLACE FUNCTION fn_execute_branch_ticket_reset(
    p_branch_uuid UUID,
    p_hospital_id UUID,
    p_reset_at TIMESTAMPTZ
) RETURNS TABLE(effective_reset TIMESTAMPTZ, deleted_count INTEGER) AS $$
DECLARE
    v_del_count INTEGER;
    v_effective_reset TIMESTAMPTZ;
    v_target_branch UUID;
BEGIN
    v_target_branch := p_branch_uuid;
    IF v_target_branch IS NULL THEN
        SELECT branch_uuid INTO v_target_branch FROM system_settings WHERE branch_uuid IS NOT NULL LIMIT 1;
    END IF;

    IF v_target_branch IS NULL THEN
        RAISE EXCEPTION 'BRANCH_IDENTITY_UNAVAILABLE: Cannot execute ticket reset without a permanent branch identity configured in system_settings.branch_uuid.'
            USING ERRCODE = '23502'; -- not_null_violation
    END IF;

    -- 1. Acquire exclusive transactional advisory lock for this target branch
    PERFORM pg_advisory_xact_lock(hashtext('qms_branch_reset_' || v_target_branch::text));

    -- 2. Upsert boundary record atomically
    v_effective_reset := fn_record_branch_ticket_reset(v_target_branch, p_hospital_id, p_reset_at);

    -- 3. Atomically delete tickets for this target branch up to effective_reset within the exact same lock
    DELETE FROM tickets 
    WHERE (branch_uuid IS NOT DISTINCT FROM v_target_branch)
      AND created_at <= v_effective_reset;
    GET DIAGNOSTICS v_del_count = ROW_COUNT;

    RETURN QUERY SELECT v_effective_reset, v_del_count;
END;
$$ LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public;

-- 4. Replacement trigger function with explicit separation of local issuance vs. cloud ingestion
CREATE OR REPLACE FUNCTION fn_enforce_ticket_reset_boundary()
RETURNS TRIGGER AS $$
DECLARE
    v_boundary_time TIMESTAMPTZ;
    v_ticket_branch UUID;
    v_ticket_created TIMESTAMPTZ;
    v_local_branch UUID;
BEGIN
    -- Explicit separation: Single-branch local behavior vs. Multi-branch cloud ingestion
    IF NEW.branch_uuid IS NULL THEN
        -- Case A: Single-branch local ticket creation (no branch_uuid supplied by caller)
        SELECT branch_uuid INTO v_local_branch FROM system_settings WHERE branch_uuid IS NOT NULL LIMIT 1;

        IF v_local_branch IS NULL THEN
            RAISE EXCEPTION 'BRANCH_IDENTITY_UNAVAILABLE: Cannot issue local ticket because no permanent branch identity is configured in system_settings.branch_uuid.'
                USING ERRCODE = '23502'; -- not_null_violation
        END IF;

        -- Permanently stamp the installation's permanent branch UUID onto the newly issued ticket row
        NEW.branch_uuid := v_local_branch;
        v_ticket_branch := v_local_branch;
    ELSE
        -- Case B: Multi-branch cloud ingestion or explicit branch ticket
        -- NEVER silently overwrite another branch's supplied UUID!
        v_ticket_branch := NEW.branch_uuid;
    END IF;

    v_ticket_created := COALESCE(NEW.created_at, NEW.generated_at, NOW());
    IF NEW.created_at IS NULL THEN
        NEW.created_at := v_ticket_created;
    END IF;

    IF v_ticket_branch IS NOT NULL THEN
        -- Acquire a shared transactional advisory lock on the target branch UUID
        PERFORM pg_advisory_xact_lock_shared(hashtext('qms_branch_reset_' || v_ticket_branch::text));

        SELECT last_ticket_reset_at INTO v_boundary_time
        FROM branch_reset_boundaries
        WHERE branch_uuid = v_ticket_branch;

        -- Reject stale tickets arriving at or before the branch's reset boundary
        IF v_boundary_time IS NOT NULL AND v_ticket_created <= v_boundary_time THEN
            RAISE EXCEPTION 'STALE_TICKET_POST_RESET: Ticket % (created_at %) is superseded by branch reset boundary % for branch %',
                NEW.id, v_ticket_created, v_boundary_time, v_ticket_branch
                USING ERRCODE = '23514'; -- check_violation
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 5. Attach trigger to tickets table for both INSERT and UPDATE
DROP TRIGGER IF EXISTS trg_enforce_ticket_reset_boundary ON tickets;
CREATE TRIGGER trg_enforce_ticket_reset_boundary
    BEFORE INSERT OR UPDATE ON tickets
    FOR EACH ROW
    EXECUTE FUNCTION fn_enforce_ticket_reset_boundary();
