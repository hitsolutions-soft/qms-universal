-- ============================================================================
-- Local Migration: 028_device_identity_links.sql
-- Description: Stable opaque device links for dispensers (login) and waiting displays (view)
-- Extends the counter operator_login_token pattern. Does not alter passwords or sessions.
-- ============================================================================

-- Dispenser: opaque, rotatable login-link identifier (not the human dispenser_id code).
-- The link identifies the kiosk for bound login; credentials are still required.
ALTER TABLE dispensers
  ADD COLUMN IF NOT EXISTS device_login_token TEXT;

UPDATE dispensers
SET device_login_token = replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')
WHERE device_login_token IS NULL
   OR btrim(device_login_token) = '';

ALTER TABLE dispensers
  ALTER COLUMN device_login_token SET DEFAULT replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');

CREATE UNIQUE INDEX IF NOT EXISTS idx_dispensers_device_login_token_active
  ON dispensers (device_login_token)
  WHERE is_deleted = FALSE AND device_login_token IS NOT NULL;

-- Waiting / reception / department displays: opaque view-only link identifier.
-- Resolves configuration + Socket.IO identity without falling back to another device.
ALTER TABLE displays
  ADD COLUMN IF NOT EXISTS view_token TEXT;

UPDATE displays
SET view_token = replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')
WHERE view_token IS NULL
   OR btrim(view_token) = '';

ALTER TABLE displays
  ALTER COLUMN view_token SET DEFAULT replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');

CREATE UNIQUE INDEX IF NOT EXISTS idx_displays_view_token_active
  ON displays (view_token)
  WHERE is_deleted = FALSE AND view_token IS NOT NULL;
