-- ============================================================================
-- Local Migration: 050_head_office_connection_metadata.sql
-- Description: QMS Universal — Head Office Connection Settings Metadata
--
-- ARCHITECTURAL GUARANTEES:
-- 1. Stores ONLY non-secret branch & installation metadata in PostgreSQL.
--    Raw installation API keys (inst_live_...) and activation codes are NEVER
--    stored in PostgreSQL; credentials reside exclusively in Windows DPAPI
--    (`branch_installation.dpapi` via `branchVault.js`).
-- 2. Universal multi-branch design: zero hardcoded branch names, IDs, or URLs.
-- 3. Additive & backward-compatible with migrations 015 and 042.
-- 4. Preserves local permanent `branch_uuid` across registrations & disconnects.
-- ============================================================================

ALTER TABLE head_office_config
    ADD COLUMN IF NOT EXISTS portal_url TEXT,
    ADD COLUMN IF NOT EXISTS branch_id UUID,
    ADD COLUMN IF NOT EXISTS branch_code TEXT,
    ADD COLUMN IF NOT EXISTS branch_name TEXT,
    ADD COLUMN IF NOT EXISTS installation_id UUID,
    ADD COLUMN IF NOT EXISTS installation_code TEXT,
    ADD COLUMN IF NOT EXISTS installation_name TEXT,
    ADD COLUMN IF NOT EXISTS ingest_endpoint_display TEXT,
    ADD COLUMN IF NOT EXISTS registered_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS credentials_rotated_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS auto_sync_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS sync_interval_seconds INT NOT NULL DEFAULT 5,
    ADD COLUMN IF NOT EXISTS connection_mode TEXT NOT NULL DEFAULT 'dpapi_gateway';

-- Expand pairing_status check constraint to support DPAPI gateway lifecycle states
-- ('registered', 'revoked') while preserving legacy states for compatibility.
DO $$
DECLARE
    v_constraint_name TEXT;
BEGIN
    SELECT con.conname
      INTO v_constraint_name
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
      JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
     WHERE rel.relname = 'head_office_config'
       AND con.contype = 'c'
       AND pg_get_constraintdef(con.oid) ILIKE '%pairing_status%'
     LIMIT 1;

    IF v_constraint_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE head_office_config DROP CONSTRAINT %I', v_constraint_name);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'head_office_config_pairing_status_check'
    ) THEN
        ALTER TABLE head_office_config
            ADD CONSTRAINT head_office_config_pairing_status_check
            CHECK (pairing_status IN ('unpaired', 'pending', 'paired', 'registered', 'revoked', 'error'));
    END IF;
END $$;

-- Guard sync_interval_seconds to sane positive bounds (5s to 300s)
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'head_office_config_sync_interval_check'
    ) THEN
        ALTER TABLE head_office_config
            ADD CONSTRAINT head_office_config_sync_interval_check
            CHECK (sync_interval_seconds BETWEEN 5 AND 300);
    END IF;
END $$;

-- Remove legacy hardcoded default display name if still untouched on new records
ALTER TABLE head_office_config
    ALTER COLUMN display_name SET DEFAULT 'QMS Branch';
