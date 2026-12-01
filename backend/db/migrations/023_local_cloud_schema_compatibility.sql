-- Migration: 023_local_cloud_schema_compatibility.sql
-- Purpose: Harmonize local and cloud schemas for ticket reset boundary enforcement and session tokens.
--          1. Add branch_uuid to local tickets table (referenced by trigger trg_enforce_ticket_reset_boundary).
--          2. Backfill existing tickets only when local branch ownership is established.
--          3. Ensure newly issued local tickets automatically store permanent branch_uuid on insert without shared fallbacks.
--          4. Add family_id to user_refresh_tokens (referenced by LocalDAL.addRefreshToken).
--          5. Explicitly separate single-branch local behavior from multi-branch cloud ingestion.

-- 1. Ensure tickets has branch_uuid column
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'tickets' AND column_name = 'branch_uuid'
    ) THEN
        ALTER TABLE tickets ADD COLUMN branch_uuid UUID;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_tickets_branch_uuid ON tickets(branch_uuid);

-- 2. Backfill existing tickets only when local branch ownership is established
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

-- 3. Ensure user_refresh_tokens has family_id column
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'user_refresh_tokens' AND column_name = 'family_id'
    ) THEN
        ALTER TABLE user_refresh_tokens ADD COLUMN family_id TEXT;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_user_refresh_tokens_family_id ON user_refresh_tokens(family_id);

-- 4. Replacement trigger function: preserves stale-write rejection, ensures permanent branch UUID on local tickets,
--    fails actionably when unavailable, and never overwrites supplied branch UUID on multi-branch ingestion.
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
