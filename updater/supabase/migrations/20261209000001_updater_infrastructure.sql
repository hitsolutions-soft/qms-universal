-- =============================================================================
-- HitzQMS Universal — M2 Remote Software Update Infrastructure
-- Local migration only (DO NOT apply to production Supabase until approved).
--
-- Security Properties:
-- 1. Private Storage bucket 'qms-universal-releases' with zero public access.
-- 2. Installation-specific updater credentials stored ONLY as SHA-256 hashes
--    with a UNIQUE constraint preventing shared credentials across branches.
-- 3. Strict separation from branch sync ingestion keys and service-role keys.
-- 4. Staged rollout controls: draft -> pilot -> limited -> stable (or halted).
-- 5. Short-lived, installation-bound, single-use authorization grants.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Private Storage Bucket: qms-universal-releases
-- -----------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'qms-universal-releases',
  'qms-universal-releases',
  false,
  2147483648, -- 2 GiB max installer artifact
  ARRAY[
    'application/octet-stream',
    'application/vnd.microsoft.portable-executable',
    'application/x-msdownload',
    'application/x-msi',
    'application/json'
  ]
)
ON CONFLICT (id) DO UPDATE
SET
  public = false,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Explicitly deny direct anon/authenticated reads or writes on qms-universal-releases.
-- Downloads happen strictly via short-lived signed URLs minted by updater-signed-url.
DROP POLICY IF EXISTS "deny_public_read_qms_universal_releases" ON storage.objects;
CREATE POLICY "deny_public_read_qms_universal_releases"
  ON storage.objects
  FOR SELECT
  TO anon, authenticated
  USING (bucket_id <> 'qms-universal-releases');

DROP POLICY IF EXISTS "deny_public_write_qms_universal_releases" ON storage.objects;
CREATE POLICY "deny_public_write_qms_universal_releases"
  ON storage.objects
  FOR INSERT
  TO anon, authenticated
  WITH CHECK (bucket_id <> 'qms-universal-releases');

-- -----------------------------------------------------------------------------
-- 2. Dedicated Per-Installation Updater Registry (Hashed Credentials Only)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.updater_installations (
  installation_id TEXT PRIMARY KEY,
  branch_code TEXT NOT NULL,
  product_id TEXT NOT NULL DEFAULT 'com.hitzqms.universal',
  channel TEXT NOT NULL DEFAULT 'stable' CHECK (channel IN ('stable', 'pilot', 'canary')),
  rollout_cohort TEXT NOT NULL DEFAULT 'stable' CHECK (rollout_cohort IN ('pilot', 'limited', 'stable')),
  rollout_bucket SMALLINT NOT NULL DEFAULT 50 CHECK (rollout_bucket >= 0 AND rollout_bucket <= 99),
  credential_sha256 TEXT NOT NULL UNIQUE CHECK (credential_sha256 ~ '^[0-9a-f]{64}$'),
  credential_prefix TEXT NOT NULL CHECK (char_length(credential_prefix) BETWEEN 4 AND 16),
  credential_scope TEXT NOT NULL DEFAULT 'hitzqms_updater_installation_v1'
    CHECK (credential_scope = 'hitzqms_updater_installation_v1'),
  is_active BOOLEAN NOT NULL DEFAULT true,
  is_revoked BOOLEAN NOT NULL DEFAULT false,
  hold_updates BOOLEAN NOT NULL DEFAULT false,
  hold_reason TEXT,
  last_seen_version TEXT,
  last_seen_updater_version TEXT,
  last_seen_at_utc TIMESTAMPTZ,
  created_at_utc TIMESTAMPTZ NOT NULL DEFAULT now(),
  rotated_at_utc TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_updater_installations_channel_active
  ON public.updater_installations (product_id, channel, is_active, is_revoked);

-- -----------------------------------------------------------------------------
-- 3. Signed Release Catalog (Staged Rollout: draft -> pilot -> limited -> stable)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.updater_releases (
  release_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id TEXT NOT NULL DEFAULT 'com.hitzqms.universal',
  release_version TEXT NOT NULL,
  release_channel TEXT NOT NULL CHECK (release_channel IN ('stable', 'pilot', 'canary')),
  minimum_updater_version TEXT NOT NULL,
  package_path TEXT NOT NULL CHECK (package_path ~ '^[A-Za-z0-9._/-]+\.(exe|msi)$' AND package_path NOT LIKE '%..%'),
  sha512 TEXT NOT NULL CHECK (sha512 ~ '^[0-9a-f]{128}$'),
  package_size_bytes BIGINT NOT NULL CHECK (package_size_bytes > 0 AND package_size_bytes <= 2147483648),
  authenticode_subject TEXT NOT NULL,
  authenticode_thumbprint_sha256 TEXT CHECK (authenticode_thumbprint_sha256 IS NULL OR authenticode_thumbprint_sha256 ~ '^[0-9a-f]{64}$'),
  classification TEXT NOT NULL CHECK (classification IN ('optional', 'mandatory')),
  manifest_raw_json TEXT NOT NULL,
  manifest_signature_b64 TEXT NOT NULL,
  signing_key_id TEXT NOT NULL,
  rollout_stage TEXT NOT NULL DEFAULT 'draft' CHECK (rollout_stage IN ('draft', 'pilot', 'limited', 'stable', 'halted')),
  rollout_percentage SMALLINT NOT NULL DEFAULT 0 CHECK (rollout_percentage >= 0 AND rollout_percentage <= 100),
  approved_by TEXT,
  approved_at_utc TIMESTAMPTZ,
  published_at_utc TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (product_id, release_channel, release_version)
);

CREATE INDEX IF NOT EXISTS idx_updater_releases_active_lookup
  ON public.updater_releases (product_id, release_channel, rollout_stage, published_at_utc DESC);

-- -----------------------------------------------------------------------------
-- 4. Short-Lived Installation-Bound Authorization Grants
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.updater_authorization_grants (
  grant_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id TEXT NOT NULL REFERENCES public.updater_installations(installation_id) ON DELETE RESTRICT,
  release_id UUID NOT NULL REFERENCES public.updater_releases(release_id) ON DELETE RESTRICT,
  package_path TEXT NOT NULL,
  expected_sha512 TEXT NOT NULL CHECK (expected_sha512 ~ '^[0-9a-f]{128}$'),
  issued_at_utc TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at_utc TIMESTAMPTZ NOT NULL,
  consumed_at_utc TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_updater_grants_lookup
  ON public.updater_authorization_grants (grant_id, installation_id, expires_at_utc);

-- -----------------------------------------------------------------------------
-- 5. Immutable Update Status & Recovery Audit Reports
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.updater_status_reports (
  report_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id TEXT NOT NULL,
  installation_id TEXT NOT NULL REFERENCES public.updater_installations(installation_id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  from_version TEXT NOT NULL,
  target_version TEXT,
  outcome TEXT NOT NULL,
  error_code TEXT,
  summary TEXT,
  requires_manual_recovery BOOLEAN NOT NULL DEFAULT false,
  retained_previous_installer_path TEXT,
  verified_backup_directory TEXT,
  reported_at_utc TIMESTAMPTZ NOT NULL,
  received_at_utc TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_updater_status_reports_installation
  ON public.updater_status_reports (installation_id, reported_at_utc DESC);

-- -----------------------------------------------------------------------------
-- 6. Restricted CI/CD Release Publishers (Hashed Credentials Only)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.updater_publishers (
  publisher_id TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  credential_sha256 TEXT NOT NULL UNIQUE CHECK (credential_sha256 ~ '^[0-9a-f]{64}$'),
  credential_scope TEXT NOT NULL DEFAULT 'hitzqms_release_publisher_v1'
    CHECK (credential_scope = 'hitzqms_release_publisher_v1'),
  allowed_stages TEXT[] NOT NULL DEFAULT ARRAY['pilot', 'limited', 'stable'],
  is_active BOOLEAN NOT NULL DEFAULT true,
  is_revoked BOOLEAN NOT NULL DEFAULT false,
  created_at_utc TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- -----------------------------------------------------------------------------
-- 7. Strict Row-Level Security (Zero anon/authenticated table access)
-- -----------------------------------------------------------------------------
ALTER TABLE public.updater_installations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.updater_releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.updater_authorization_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.updater_status_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.updater_publishers ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.updater_installations FROM anon, authenticated;
REVOKE ALL ON TABLE public.updater_releases FROM anon, authenticated;
REVOKE ALL ON TABLE public.updater_authorization_grants FROM anon, authenticated;
REVOKE ALL ON TABLE public.updater_status_reports FROM anon, authenticated;
REVOKE ALL ON TABLE public.updater_publishers FROM anon, authenticated;

COMMIT;
