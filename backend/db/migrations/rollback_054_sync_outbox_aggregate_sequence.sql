-- ============================================================================
-- Rollback Migration: rollback_054_sync_outbox_aggregate_sequence.sql
--
-- Safety Guards (Phase 3B):
--   A. Rollback order enforcement (unconditional): refuses if Migration 055
--      (`055_sync_watermark_reconciliation.sql`) or any of its database objects
--      remain present. Roll back Migration 055 first.
--   B. Cloud-delivery safeguard: refuses if any post-054 events have already
--      been delivered to Head Office (including pruned deliveries evidenced by
--      `head_office_sync_progress.last_sync_at`), preventing sequence regression
--      and silent cloud event loss. Requires explicit break-glass session GUC
--      `SET LOCAL qms.allow_unsafe_post_sync_rollback = 'I_UNDERSTAND_CLOUD_SEQUENCE_RISK'`
--      for authorized emergency override.
--
-- Transactional-safe, non-destructive rollback:
--   1. Restores pre-054 `public.fn_capture_sync_outbox()` (Migration 007)
--      without altering any unrelated table triggers or privileges.
--   2. Drops Migration 054's trigger, sequence allocator, indexes, constraint,
--      additive `sync_outbox.aggregate_sequence` column, `sync_aggregate_sequences`
--      table, and canonical helper function.
--   3. Preserves all existing `sync_outbox`, `head_office_sync_delivery`, and
--      `head_office_sync_progress` rows untouched.
--   4. Removes only Migration 054's tracking row from `schema_migrations`.
-- ============================================================================

DO $$
DECLARE
    v_has_055_row BOOLEAN := FALSE;
    v_has_055_objects BOOLEAN := FALSE;
    v_054_applied_at TIMESTAMPTZ := NULL;
    v_054_completed_at TIMESTAMPTZ := NULL;
    v_cutoff TIMESTAMPTZ := NULL;
    v_post054_delivered_count BIGINT := 0;
    v_post054_progress_sync_at TIMESTAMPTZ := NULL;
    v_override TEXT := COALESCE(current_setting('qms.allow_unsafe_post_sync_rollback', TRUE), '');
BEGIN
    -- Guard A (unconditional): Migration 055 MUST be rolled back before Migration 054.
    IF to_regclass('public.schema_migrations') IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1 FROM public.schema_migrations
            WHERE filename = '055_sync_watermark_reconciliation.sql'
        ) INTO v_has_055_row;
    END IF;

    SELECT (
        EXISTS (
            SELECT 1 FROM pg_proc p
            JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND p.proname = 'fn_reconcile_sync_watermarks'
        )
        OR (
            to_regclass('public.head_office_sync_progress') IS NOT NULL
            AND EXISTS (
                SELECT 1 FROM pg_attribute a
                WHERE a.attrelid = 'public.head_office_sync_progress'::regclass
                  AND a.attname IN (
                      'watermarks_reconciled_at',
                      'watermarks_reconciled_branch_id',
                      'watermarks_reconciled_installation_id',
                      'sync_protocol_version',
                      'required_protocol_version'
                  )
                  AND a.attnum > 0
                  AND NOT a.attisdropped
            )
        )
    ) INTO v_has_055_objects;

    IF v_has_055_row OR v_has_055_objects THEN
        RAISE EXCEPTION 'ROLLBACK_054_BLOCKED_DEPENDENCY: Migration 055 (055_sync_watermark_reconciliation.sql) is still applied (ledger=%, objects=%). Run rollback_055_sync_watermark_reconciliation.sql first before rolling back Migration 054.',
            v_has_055_row, v_has_055_objects
            USING ERRCODE = '2BP01';
    END IF;

    -- Guard B: Refuse rollback after post-054 events have already reached Head Office.
    IF to_regclass('public.schema_migrations') IS NOT NULL THEN
        SELECT applied_at INTO v_054_applied_at
          FROM public.schema_migrations
         WHERE filename = '054_sync_outbox_aggregate_sequence.sql';
    END IF;

    IF to_regclass('public.sync_outbox_sequence_backfill_state') IS NOT NULL THEN
        SELECT completed_at INTO v_054_completed_at
          FROM public.sync_outbox_sequence_backfill_state
         WHERE id = 1;
    END IF;

    v_cutoff := COALESCE(v_054_applied_at, v_054_completed_at);

    IF to_regclass('public.sync_outbox') IS NOT NULL THEN
        IF to_regclass('public.head_office_sync_delivery') IS NOT NULL THEN
            SELECT COUNT(*) INTO v_post054_delivered_count
              FROM public.sync_outbox o
              LEFT JOIN public.head_office_sync_delivery d ON d.outbox_id = o.id
             WHERE (o.synced_at IS NOT NULL OR d.status = 'delivered')
               AND (
                   (v_cutoff IS NOT NULL AND (
                       o.synced_at >= v_cutoff
                       OR d.delivered_at >= v_cutoff
                       OR o.created_at >= v_cutoff
                   ))
                   OR (o.payload ? 'previous_status')
               );
        ELSE
            SELECT COUNT(*) INTO v_post054_delivered_count
              FROM public.sync_outbox o
             WHERE o.synced_at IS NOT NULL
               AND (
                   (v_cutoff IS NOT NULL AND (
                       o.synced_at >= v_cutoff
                       OR o.created_at >= v_cutoff
                   ))
                   OR (o.payload ? 'previous_status')
               );
        END IF;
    END IF;

    IF to_regclass('public.head_office_sync_progress') IS NOT NULL AND v_cutoff IS NOT NULL THEN
        SELECT MAX(last_sync_at) INTO v_post054_progress_sync_at
          FROM public.head_office_sync_progress
         WHERE last_sync_at IS NOT NULL
           AND last_sync_at >= v_cutoff
           AND COALESCE(last_delivered_outbox_id, 0) > 0;
    END IF;

    IF (v_post054_delivered_count > 0 OR v_post054_progress_sync_at IS NOT NULL)
       AND v_override <> 'I_UNDERSTAND_CLOUD_SEQUENCE_RISK' THEN
        RAISE EXCEPTION 'ROLLBACK_054_BLOCKED_CLOUD_SYNCED: Post-054 events have already been delivered to Head Office (delivered_rows=%, last_sync_at=%). Rolling back Migration 054 after cloud delivery risks sequence regression and lost cloud events. Restore a verified backup or reconcile with Head Office instead.',
            v_post054_delivered_count, COALESCE(v_post054_progress_sync_at::text, 'none')
            USING ERRCODE = '55000';
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.fn_capture_sync_outbox()
RETURNS TRIGGER AS $$
DECLARE
    v_entity_type TEXT;
    v_entity_id UUID;
    v_operation TEXT;
    v_payload JSONB;
BEGIN
    -- Check if outbox capture is suppressed in this session/transaction
    -- Unprivileged setting: works for normal database users without superuser role
    IF current_setting('hospital_qms.suppress_outbox', true) = 'on' THEN
        IF TG_OP = 'DELETE' THEN
            RETURN OLD;
        ELSE
            RETURN NEW;
        END IF;
    END IF;

    v_entity_type := TG_TABLE_NAME;

    IF TG_OP = 'DELETE' THEN
        v_operation := 'DELETE';
        v_entity_id := OLD.id;
        v_payload := jsonb_build_object('id', OLD.id);
    ELSIF TG_OP = 'UPDATE' THEN
        v_operation := 'UPDATE';
        v_entity_id := NEW.id;
        v_payload := to_jsonb(NEW);
    ELSE
        v_operation := 'INSERT';
        v_entity_id := NEW.id;
        v_payload := to_jsonb(NEW);
    END IF;

    INSERT INTO sync_outbox (entity_type, entity_id, operation, payload, created_at)
    VALUES (v_entity_type, v_entity_id, v_operation, v_payload, NOW());

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    ELSE
        RETURN NEW;
    END IF;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sync_outbox_assign_aggregate_sequence ON public.sync_outbox;
DROP FUNCTION IF EXISTS public.fn_assign_sync_outbox_aggregate_sequence();
-- Online-safe revision 2 phase functions and resumable backfill bookkeeping
DROP FUNCTION IF EXISTS public.fn_sync_outbox_seq_mark_complete();
DROP FUNCTION IF EXISTS public.fn_sync_outbox_seq_backfill_batch(INT);
DROP FUNCTION IF EXISTS public.fn_sync_outbox_seq_activate();
DROP FUNCTION IF EXISTS public.fn_sync_outbox_seq_plan(BIGINT);
DROP FUNCTION IF EXISTS public.fn_sync_outbox_seq_plan();
DROP FUNCTION IF EXISTS public.fn_sync_outbox_seq_seed_floors();
DROP FUNCTION IF EXISTS public.fn_sync_outbox_legacy_sequence_floor(TEXT, TEXT, JSONB, TIMESTAMPTZ, BIGINT);
DROP TABLE IF EXISTS public.sync_outbox_sequence_backfill_plan;
DROP TABLE IF EXISTS public.sync_outbox_sequence_backfill_state;
DROP INDEX IF EXISTS public.uq_sync_outbox_aggregate_sequence;
DROP INDEX IF EXISTS public.idx_sync_outbox_entity_agg_seq;
ALTER TABLE public.sync_outbox DROP CONSTRAINT IF EXISTS chk_sync_outbox_aggregate_sequence_not_null;
ALTER TABLE public.sync_outbox DROP CONSTRAINT IF EXISTS chk_sync_outbox_aggregate_sequence_positive;
ALTER TABLE public.sync_outbox DROP COLUMN IF EXISTS aggregate_sequence;
DROP TABLE IF EXISTS public.sync_aggregate_sequences;
DROP FUNCTION IF EXISTS public.fn_canonical_outbox_aggregate_type(TEXT, TEXT);

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_tables
        WHERE schemaname = 'public' AND tablename = 'schema_migrations'
    ) THEN
        DELETE FROM schema_migrations
        WHERE filename = '054_sync_outbox_aggregate_sequence.sql';
    END IF;
END $$;
