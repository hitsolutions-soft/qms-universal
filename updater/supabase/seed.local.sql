-- =============================================================================
-- HitzQMS Universal — LOCAL INTEGRATION TEST SEED ONLY (DO NOT RUN IN PRODUCTION)
-- Synthetic test credentials (SHA-256 hashes only) for local Supabase integration testing.
-- =============================================================================

BEGIN;

-- Test installations:
--   inst-staging-pilot-01    token: upd_tok_local_pilot_0000000000000001
--   inst-staging-limited-02  token: upd_tok_local_limited_00000000000002
--   inst-staging-stable-03   token: upd_tok_local_stable_000000000000003
--   inst-staging-revoked-04  token: upd_tok_local_revoked_00000000000004
INSERT INTO public.updater_installations (
  installation_id, branch_code, product_id, channel, rollout_cohort, rollout_bucket,
  credential_sha256, credential_prefix, credential_scope, is_active, is_revoked, hold_updates
)
VALUES
  (
    'inst-staging-pilot-01', 'STAGING-PILOT-01', 'com.hitzqms.universal', 'stable', 'pilot', 5,
    encode(digest('upd_tok_local_pilot_0000000000000001', 'sha256'), 'hex'),
    'upd_tok_', 'hitzqms_updater_installation_v1', true, false, false
  ),
  (
    'inst-staging-limited-02', 'STAGING-LIMITED-02', 'com.hitzqms.universal', 'stable', 'limited', 15,
    encode(digest('upd_tok_local_limited_00000000000002', 'sha256'), 'hex'),
    'upd_tok_', 'hitzqms_updater_installation_v1', true, false, false
  ),
  (
    'inst-staging-stable-03', 'STAGING-STABLE-03', 'com.hitzqms.universal', 'stable', 'stable', 80,
    encode(digest('upd_tok_local_stable_000000000000003', 'sha256'), 'hex'),
    'upd_tok_', 'hitzqms_updater_installation_v1', true, false, false
  ),
  (
    'inst-staging-revoked-04', 'STAGING-REVOKED-04', 'com.hitzqms.universal', 'stable', 'stable', 10,
    encode(digest('upd_tok_local_revoked_00000000000004', 'sha256'), 'hex'),
    'upd_tok_', 'hitzqms_updater_installation_v1', true, true, false
  )
ON CONFLICT (installation_id) DO NOTHING;

-- Restricted local test publishers:
--   pub-staging-pilot token: pub_tok_local_pilot_publisher_00000001
--   pub-staging-full  token: pub_tok_local_full_publisher_000000002
INSERT INTO public.updater_publishers (
  publisher_id, description, credential_sha256, credential_scope, allowed_stages, is_active, is_revoked
)
VALUES
  (
    'pub-staging-pilot', 'Local integration test pilot-only publisher',
    encode(digest('pub_tok_local_pilot_publisher_00000001', 'sha256'), 'hex'),
    'hitzqms_release_publisher_v1', ARRAY['pilot'], true, false
  ),
  (
    'pub-staging-full', 'Local integration test full staged publisher',
    encode(digest('pub_tok_local_full_publisher_000000002', 'sha256'), 'hex'),
    'hitzqms_release_publisher_v1', ARRAY['pilot', 'limited', 'stable', 'halted'], true, false
  )
ON CONFLICT (publisher_id) DO NOTHING;

COMMIT;
