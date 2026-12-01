-- ============================================================================
-- Migration: 015_head_office_connection.sql
-- Description: Optional Head Office Connection and Central Monitoring Setup.
--
-- ARCHITECTURAL REQUIREMENTS:
-- 1. Feature disabled by default (enabled = FALSE).
-- 2. Permanent branch UUID generated once, stored durably, and preserved across
--    restarts, disconnects, and upgrades.
-- 3. Dedicated head_office_config table isolated from operational queue data.
-- 4. Additive & backward-compatible; does not alter existing tickets or settings.
-- ============================================================================

CREATE TABLE IF NOT EXISTS head_office_config (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    branch_uuid UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    service_url TEXT,
    display_name TEXT NOT NULL DEFAULT 'Razi Hospital',
    pairing_status TEXT NOT NULL DEFAULT 'unpaired' CHECK (pairing_status IN ('unpaired', 'pending', 'paired', 'error')),
    pairing_code TEXT,
    pairing_token TEXT,
    pairing_expires_at TIMESTAMPTZ,
    last_sync_at TIMESTAMPTZ,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Updated_at trigger
DROP TRIGGER IF EXISTS trg_head_office_config_updated_at ON head_office_config;
CREATE TRIGGER trg_head_office_config_updated_at
    BEFORE UPDATE ON head_office_config
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_updated_at();

-- Additive column to system_settings for branch reference
ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS branch_uuid UUID;

-- Seed exactly one initial record if table is currently empty
INSERT INTO head_office_config (
    id,
    branch_uuid,
    enabled,
    service_url,
    display_name,
    pairing_status
)
SELECT 
    gen_random_uuid(),
    gen_random_uuid(),
    FALSE,
    NULL,
    COALESCE((SELECT hospital_name FROM system_settings LIMIT 1), 'Razi Hospital'),
    'unpaired'
WHERE NOT EXISTS (SELECT 1 FROM head_office_config LIMIT 1);

-- Synchronize branch_uuid to system_settings
UPDATE system_settings
SET branch_uuid = (SELECT branch_uuid FROM head_office_config LIMIT 1)
WHERE branch_uuid IS NULL;
