-- ============================================================================
-- Rollback Migration: rollback_050_head_office_connection_metadata.sql
-- ============================================================================

ALTER TABLE head_office_config
    DROP CONSTRAINT IF EXISTS head_office_config_sync_interval_check;

UPDATE head_office_config
SET pairing_status = CASE
    WHEN pairing_status = 'registered' THEN 'paired'
    WHEN pairing_status = 'revoked' THEN 'error'
    ELSE pairing_status
END;

ALTER TABLE head_office_config
    DROP CONSTRAINT IF EXISTS head_office_config_pairing_status_check;

ALTER TABLE head_office_config
    ADD CONSTRAINT head_office_config_pairing_status_check
    CHECK (pairing_status IN ('unpaired', 'pending', 'paired', 'error'));

ALTER TABLE head_office_config
    DROP COLUMN IF EXISTS connection_mode,
    DROP COLUMN IF EXISTS sync_interval_seconds,
    DROP COLUMN IF EXISTS auto_sync_enabled,
    DROP COLUMN IF EXISTS credentials_rotated_at,
    DROP COLUMN IF EXISTS registered_at,
    DROP COLUMN IF EXISTS ingest_endpoint_display,
    DROP COLUMN IF EXISTS installation_name,
    DROP COLUMN IF EXISTS installation_code,
    DROP COLUMN IF EXISTS installation_id,
    DROP COLUMN IF EXISTS branch_name,
    DROP COLUMN IF EXISTS branch_code,
    DROP COLUMN IF EXISTS branch_id,
    DROP COLUMN IF EXISTS portal_url;
