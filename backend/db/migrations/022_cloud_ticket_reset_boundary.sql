-- Migration: 022_cloud_ticket_reset_boundary.sql
-- Purpose: Durable branch-specific ticket reset boundary with database-level serialization
--          and enforcement triggers on INSERT and UPDATE for tickets.
-- Applies to: Cloud (Supabase) and local database environments.

-- 1. Create durable branch reset boundary tracking table
CREATE TABLE IF NOT EXISTS branch_reset_boundaries (
    branch_uuid UUID PRIMARY KEY,
    hospital_id UUID,
    last_ticket_reset_at TIMESTAMPTZ NOT NULL,
    reset_count INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_branch_reset_boundaries_updated 
    ON branch_reset_boundaries(updated_at);

-- 2. Ensure system_settings has last_ticket_reset_at column
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'system_settings' AND column_name = 'last_ticket_reset_at'
    ) THEN
        ALTER TABLE system_settings ADD COLUMN last_ticket_reset_at TIMESTAMPTZ;
    END IF;
END $$;

-- 3. Dedicated boundary setter function supporting transactional serialization and idempotency
CREATE OR REPLACE FUNCTION fn_record_branch_ticket_reset(
    p_branch_uuid UUID,
    p_hospital_id UUID,
    p_reset_at TIMESTAMPTZ
) RETURNS TIMESTAMPTZ AS $$
DECLARE
    v_effective_reset TIMESTAMPTZ;
BEGIN
    IF p_branch_uuid IS NULL THEN
        SELECT branch_uuid INTO p_branch_uuid FROM system_settings LIMIT 1;
    END IF;

    IF p_branch_uuid IS NULL THEN
        p_branch_uuid := '00000000-0000-0000-0000-000000000000'::UUID;
    END IF;

    -- Acquire exclusive transactional advisory lock for this branch to serialize concurrent ticket uploads
    PERFORM pg_advisory_xact_lock(hashtext('qms_branch_reset_' || p_branch_uuid::text));

    -- Upsert boundary record; takes row-level exclusive lock on branch_uuid
    INSERT INTO branch_reset_boundaries (branch_uuid, hospital_id, last_ticket_reset_at, reset_count, updated_at)
    VALUES (p_branch_uuid, p_hospital_id, p_reset_at, 1, NOW())
    ON CONFLICT (branch_uuid) DO UPDATE
    SET 
        last_ticket_reset_at = GREATEST(branch_reset_boundaries.last_ticket_reset_at, EXCLUDED.last_ticket_reset_at),
        reset_count = branch_reset_boundaries.reset_count + 1,
        hospital_id = COALESCE(EXCLUDED.hospital_id, branch_reset_boundaries.hospital_id),
        updated_at = NOW()
    RETURNING last_ticket_reset_at INTO v_effective_reset;

    -- Also keep system_settings in sync
    UPDATE system_settings
    SET last_ticket_reset_at = v_effective_reset,
        updated_at = NOW()
    WHERE (branch_uuid IS NOT DISTINCT FROM p_branch_uuid)
       OR (branch_uuid IS NULL);

    RETURN v_effective_reset;
END;
$$ LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public;

-- 4. Enforcement trigger function on tickets table with transactional advisory locking
CREATE OR REPLACE FUNCTION fn_enforce_ticket_reset_boundary()
RETURNS TRIGGER AS $$
DECLARE
    v_boundary_time TIMESTAMPTZ;
    v_ticket_branch UUID;
    v_ticket_created TIMESTAMPTZ;
BEGIN
    v_ticket_branch := NEW.branch_uuid;
    IF v_ticket_branch IS NULL THEN
        SELECT branch_uuid INTO v_ticket_branch FROM system_settings LIMIT 1;
    END IF;

    v_ticket_created := COALESCE(NEW.created_at, NOW());

    IF v_ticket_branch IS NOT NULL THEN
        -- Acquire a shared transactional advisory lock on the branch UUID.
        -- This provides absolute serialization even on the first-ever reset
        -- when no row exists yet in branch_reset_boundaries!
        PERFORM pg_advisory_xact_lock_shared(hashtext('qms_branch_reset_' || v_ticket_branch::text));

        SELECT last_ticket_reset_at INTO v_boundary_time
        FROM branch_reset_boundaries
        WHERE branch_uuid = v_ticket_branch;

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

-- 6. Atomic coordinated reset function: locks branch exclusively, records boundary, and deletes stale tickets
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
        SELECT branch_uuid INTO v_target_branch FROM system_settings LIMIT 1;
    END IF;

    IF v_target_branch IS NULL THEN
        v_target_branch := '00000000-0000-0000-0000-000000000000'::UUID;
    END IF;

    -- 1. Acquire exclusive transactional advisory lock for this branch.
    -- Guarantees that any concurrent ticket upload waits until both boundary recording
    -- and ticket deletion are committed.
    PERFORM pg_advisory_xact_lock(hashtext('qms_branch_reset_' || v_target_branch::text));

    -- 2. Upsert boundary record atomically
    v_effective_reset := fn_record_branch_ticket_reset(v_target_branch, p_hospital_id, p_reset_at);

    -- 3. Atomically delete tickets up to effective_reset within the exact same lock
    DELETE FROM tickets 
    WHERE (branch_uuid IS NOT DISTINCT FROM v_target_branch)
      AND created_at <= v_effective_reset;
    GET DIAGNOSTICS v_del_count = ROW_COUNT;

    RETURN QUERY SELECT v_effective_reset, v_del_count;
END;
$$ LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public;

-- 7. Restrict permissions and enable Row Level Security (RLS)
-- Explicitly revoke execution on reset functions and table from PUBLIC
REVOKE ALL ON TABLE branch_reset_boundaries FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION fn_record_branch_ticket_reset(UUID, UUID, TIMESTAMPTZ) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION fn_execute_branch_ticket_reset(UUID, UUID, TIMESTAMPTZ) FROM PUBLIC;

-- Enable Row Level Security on branch_reset_boundaries
ALTER TABLE branch_reset_boundaries ENABLE ROW LEVEL SECURITY;

-- Allow read access for authenticated roles, but strictly prohibit public mutations
DROP POLICY IF EXISTS p_branch_reset_boundaries_select ON branch_reset_boundaries;
CREATE POLICY p_branch_reset_boundaries_select ON branch_reset_boundaries
    FOR SELECT
    USING (true);

DROP POLICY IF EXISTS p_branch_reset_boundaries_service ON branch_reset_boundaries;
CREATE POLICY p_branch_reset_boundaries_service ON branch_reset_boundaries
    FOR ALL
    USING (current_user IN ('postgres', 'service_role', 'qms_app'))
    WITH CHECK (current_user IN ('postgres', 'service_role', 'qms_app'));

-- Grant access strictly to authorized service_role, qms_app, and postgres
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT ALL ON TABLE branch_reset_boundaries TO service_role;
        GRANT EXECUTE ON FUNCTION fn_record_branch_ticket_reset(UUID, UUID, TIMESTAMPTZ) TO service_role;
        GRANT EXECUTE ON FUNCTION fn_execute_branch_ticket_reset(UUID, UUID, TIMESTAMPTZ) TO service_role;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qms_app') THEN
        GRANT ALL ON TABLE branch_reset_boundaries TO qms_app;
        GRANT EXECUTE ON FUNCTION fn_record_branch_ticket_reset(UUID, UUID, TIMESTAMPTZ) TO qms_app;
        GRANT EXECUTE ON FUNCTION fn_execute_branch_ticket_reset(UUID, UUID, TIMESTAMPTZ) TO qms_app;
    END IF;
END $$;
