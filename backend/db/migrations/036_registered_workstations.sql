-- ============================================================================
-- Migration: 036_registered_workstations.sql
-- Purpose: Authenticated workstation registration, admin approval, and heartbeat tracking.
-- UDP discovery alone is never treated as authorization.
-- ============================================================================

CREATE TABLE IF NOT EXISTS registered_workstations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id TEXT NOT NULL,
  device_name TEXT,
  device_role TEXT NOT NULL,
  hostname TEXT,
  ip_address TEXT,
  software_version TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'disabled', 'rejected')),
  device_token_hash TEXT,
  assigned_entity_type TEXT,
  assigned_entity_id TEXT,
  last_heartbeat_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ,
  registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at TIMESTAMPTZ,
  approved_by TEXT,
  disabled_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT registered_workstations_device_id_unique UNIQUE (device_id)
);

CREATE INDEX IF NOT EXISTS idx_registered_workstations_status
  ON registered_workstations (status);

CREATE INDEX IF NOT EXISTS idx_registered_workstations_role
  ON registered_workstations (device_role);

CREATE INDEX IF NOT EXISTS idx_registered_workstations_heartbeat
  ON registered_workstations (last_heartbeat_at DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS workstation_pairing_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_by TEXT,
  used_at TIMESTAMPTZ,
  used_by_device_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT workstation_pairing_codes_code_unique UNIQUE (code)
);

CREATE INDEX IF NOT EXISTS idx_workstation_pairing_codes_expires
  ON workstation_pairing_codes (expires_at);
