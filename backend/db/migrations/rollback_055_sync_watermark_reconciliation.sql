-- ============================================================================
-- Rollback Migration: rollback_055_sync_watermark_reconciliation.sql
--
-- Safety Guard (Phase 3B):
--   Refuses rollback if this branch has already reconciled cloud watermarks or
--   activated sync protocol v2 (`sync_protocol_version >= 2`,
--   `required_protocol_version >= 2`, or `watermarks_reconciled_at IS NOT NULL`).
--   Head Office may already have ratcheted `min_protocol_version = 2` for this
--   installation; rolling back Migration 055 would break cloud synchronization.
--   Requires explicit break-glass session GUC
--   `SET LOCAL qms.allow_unsafe_post_sync_rollback = 'I_UNDERSTAND_CLOUD_SEQUENCE_RISK'`
--   for authorized emergency override.
--
-- Transactional-safe, non-destructive rollback:
--   1. Drops `public.fn_reconcile_sync_watermarks`.
--   2. Restores `head_office_sync_progress.sync_state` check constraint without
--      deleting any sync progress or outbox data.
--   3. Removes Migration 055's additive columns and constraints from
--      `head_office_sync_progress`.
--   4. Removes only Migration 055's tracking row from `schema_migrations`.
-- ============================================================================

DO $$
DECLARE
    v_has_v2_cols BOOLEAN := FALSE;
    v_v2_rows BIGINT := 0;
    v_max_proto INT := 1;
    v_max_req INT := 1;
    v_last_wm TIMESTAMPTZ := NULL;
    v_override TEXT := COALESCE(current_setting('qms.allow_unsafe_post_sync_rollback', TRUE), '');
BEGIN
    IF to_regclass('public.head_office_sync_progress') IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1 FROM pg_attribute a
            WHERE a.attrelid = 'public.head_office_sync_progress'::regclass
              AND a.attname = 'sync_protocol_version'
              AND a.attnum > 0
              AND NOT a.attisdropped
        ) INTO v_has_v2_cols;

        IF v_has_v2_cols THEN
            EXECUTE $q$
                SELECT
                    COUNT(*),
                    COALESCE(MAX(sync_protocol_version), 1),
                    COALESCE(MAX(required_protocol_version), 1),
                    MAX(watermarks_reconciled_at)
                FROM public.head_office_sync_progress
                WHERE COALESCE(sync_protocol_version, 1) >= 2
                   OR COALESCE(required_protocol_version, 1) >= 2
                   OR watermarks_reconciled_at IS NOT NULL
            $q$
            INTO v_v2_rows, v_max_proto, v_max_req, v_last_wm;

            IF v_v2_rows > 0 AND v_override <> 'I_UNDERSTAND_CLOUD_SEQUENCE_RISK' THEN
                RAISE EXCEPTION 'ROLLBACK_055_BLOCKED_V2_ACTIVE: Installation has already reconciled cloud watermarks or activated protocol v2 (rows=%, sync_protocol_version=%, required_protocol_version=%, watermarks_reconciled_at=%). Rolling back Migration 055 after v2 activation is blocked to prevent protocol downgrade failures.',
                    v_v2_rows, v_max_proto, v_max_req, COALESCE(v_last_wm::text, 'none')
                    USING ERRCODE = '55000';
            END IF;
        END IF;
    END IF;
END $$;

DROP FUNCTION IF EXISTS public.fn_reconcile_sync_watermarks(JSONB, UUID, UUID, BOOLEAN, INT);

UPDATE public.head_office_sync_progress
SET sync_state = 'error'
WHERE sync_state = 'upgrade_required';

ALTER TABLE public.head_office_sync_progress
    DROP CONSTRAINT IF EXISTS head_office_sync_progress_sync_state_check,
    DROP CONSTRAINT IF EXISTS head_office_sync_progress_sync_protocol_version_check,
    DROP CONSTRAINT IF EXISTS head_office_sync_progress_required_protocol_version_check;

ALTER TABLE public.head_office_sync_progress
    ADD CONSTRAINT head_office_sync_progress_sync_state_check
    CHECK (sync_state IN ('idle', 'syncing', 'error', 'revoked', 'unconfigured'));

ALTER TABLE public.head_office_sync_progress
    DROP COLUMN IF EXISTS watermarks_reconciled_at,
    DROP COLUMN IF EXISTS watermarks_reconciled_branch_id,
    DROP COLUMN IF EXISTS watermarks_reconciled_installation_id,
    DROP COLUMN IF EXISTS sync_protocol_version,
    DROP COLUMN IF EXISTS required_protocol_version;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_tables
        WHERE schemaname = 'public' AND tablename = 'schema_migrations'
    ) THEN
        DELETE FROM schema_migrations
        WHERE filename = '055_sync_watermark_reconciliation.sql';
    END IF;
END $$;
