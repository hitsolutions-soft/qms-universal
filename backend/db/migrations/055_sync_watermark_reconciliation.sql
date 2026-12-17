-- ============================================================================
-- Local Migration: 055_sync_watermark_reconciliation.sql
-- Description: C-4 Remediation Phase 2 — Durable Watermark Reconciliation
--              Marker, Atomic Sequence Reconciler & Protocol Upgrade State.
--
-- ARCHITECTURAL GUARANTEES:
-- 1. Durable `watermarks_reconciled_at` marker on `head_office_sync_progress`
--    (NULL on upgraded installations until authoritative cloud watermarks have
--    been fetched and reconciled atomically).
-- 2. Scoped branch/installation reconciliation tracking so switching Head Office
--    destination or re-registering a different branch/installation automatically
--    requires fresh watermark bootstrap before v2 publishing.
-- 3. `public.fn_reconcile_sync_watermarks(...)` atomically reconciles
--    `sync_aggregate_sequences` and safely resequences any outstanding
--    undelivered `sync_outbox` rows whose `aggregate_sequence <= watermark`:
--      - Locks aggregate counter rows in deterministic `(aggregate_type, aggregate_id)`
--        order to serialize cleanly with concurrent local operational commits
--        without deadlocks.
--      - Computes collision-free sequence bases above BOTH cloud watermark and
--        all existing `sync_outbox` rows for each aggregate so `uq_sync_outbox_aggregate_sequence`
--        never collides during multi-row resequencing.
--      - Preserves `sync_outbox.id`, `operation_id` (event_id), `payload`,
--        `created_at`, per-aggregate FIFO ordering, and quarantine states.
--      - Updates `watermarks_reconciled_at` in the exact same ACID transaction
--        so restarts mid-reconciliation roll back cleanly.
-- 4. Expands `head_office_sync_progress.sync_state` to include `'upgrade_required'`
--    so HTTP 403 protocol downgrade rejections are cleanly separated from
--    credential revocation.
-- 5. Idempotently applies pruned department and feedback complaint sequence
--    floors for branches that already applied an earlier Migration 054.
-- ============================================================================

-- 1. Durable Watermark Bootstrap & Protocol State Columns on head_office_sync_progress
ALTER TABLE public.head_office_sync_progress
    ADD COLUMN IF NOT EXISTS watermarks_reconciled_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS watermarks_reconciled_branch_id UUID,
    ADD COLUMN IF NOT EXISTS watermarks_reconciled_installation_id UUID,
    ADD COLUMN IF NOT EXISTS sync_protocol_version INT NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS required_protocol_version INT;

DO $$
DECLARE
    v_constraint_name TEXT;
BEGIN
    SELECT con.conname
      INTO v_constraint_name
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
      JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
     WHERE nsp.nspname = 'public'
       AND rel.relname = 'head_office_sync_progress'
       AND con.contype = 'c'
       AND pg_get_constraintdef(con.oid) ILIKE '%sync_state%'
     LIMIT 1;

    IF v_constraint_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE public.head_office_sync_progress DROP CONSTRAINT %I', v_constraint_name);
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'head_office_sync_progress_sync_state_check'
          AND conrelid = 'public.head_office_sync_progress'::regclass
    ) THEN
        ALTER TABLE public.head_office_sync_progress
            ADD CONSTRAINT head_office_sync_progress_sync_state_check
            CHECK (sync_state IN ('idle', 'syncing', 'error', 'revoked', 'unconfigured', 'upgrade_required'));
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'head_office_sync_progress_sync_protocol_version_check'
          AND conrelid = 'public.head_office_sync_progress'::regclass
    ) THEN
        ALTER TABLE public.head_office_sync_progress
            ADD CONSTRAINT head_office_sync_progress_sync_protocol_version_check
            CHECK (sync_protocol_version IN (1, 2));
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'head_office_sync_progress_required_protocol_version_check'
          AND conrelid = 'public.head_office_sync_progress'::regclass
    ) THEN
        ALTER TABLE public.head_office_sync_progress
            ADD CONSTRAINT head_office_sync_progress_required_protocol_version_check
            CHECK (required_protocol_version IS NULL OR required_protocol_version >= 1);
    END IF;
END $$;

INSERT INTO public.head_office_sync_progress (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- 2. Atomic Watermark Reconciliation & Safe Outbox Resequencing Function
CREATE OR REPLACE FUNCTION public.fn_reconcile_sync_watermarks(
    p_watermarks JSONB,
    p_branch_id UUID DEFAULT NULL,
    p_installation_id UUID DEFAULT NULL,
    p_mark_reconciled BOOLEAN DEFAULT TRUE,
    p_protocol_version INT DEFAULT 2
)
RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
    v_rec RECORD;
    v_current_last_seq BIGINT;
    v_needs_resequence BOOLEAN;
    v_base_seq BIGINT;
    v_reseq_rows INT;
    v_new_last_seq BIGINT;
    v_watermarks_processed INT := 0;
    v_counters_advanced INT := 0;
    v_aggregates_resequenced INT := 0;
    v_events_resequenced INT := 0;
    v_reconciled_at TIMESTAMPTZ := NULL;
    v_effective_protocol INT := 1;
    v_target_protocol INT := CASE WHEN p_protocol_version IN (1, 2) THEN p_protocol_version ELSE 2 END;
    v_has_feedback_submissions BOOLEAN := (to_regclass('public.feedback_submissions') IS NOT NULL);
    v_uuid_regex CONSTANT TEXT := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
    v_bigint_regex CONSTANT TEXT := '^[0-9]{1,19}$';
BEGIN
    IF p_watermarks IS NULL THEN
        p_watermarks := '{}'::jsonb;
    END IF;

    IF jsonb_typeof(p_watermarks) NOT IN ('object', 'array') THEN
        RAISE EXCEPTION 'p_watermarks must be a JSON object or JSON array.' USING ERRCODE = '22023';
    END IF;

    -- Serialize concurrent reconciliation calls cleanly within the transaction
    PERFORM pg_advisory_xact_lock(74821955);

    FOR v_rec IN
        WITH raw_entries AS (
            -- Format A: Portal category object { counters: {uuid: seq}, departments: {...}, ... }
            SELECT
                CASE LOWER(TRIM(cat.key))
                    WHEN 'counters' THEN 'counter'
                    WHEN 'counter' THEN 'counter'
                    WHEN 'departments' THEN 'department'
                    WHEN 'department' THEN 'department'
                    WHEN 'tickets' THEN 'ticket'
                    WHEN 'ticket' THEN 'ticket'
                    WHEN 'questionnaires' THEN 'feedback_questionnaire'
                    WHEN 'feedback_questionnaires' THEN 'feedback_questionnaire'
                    WHEN 'feedback_questionnaire' THEN 'feedback_questionnaire'
                    WHEN 'feedback_complaints' THEN 'feedback_submission'
                    WHEN 'feedback_complaint' THEN 'feedback_submission'
                    WHEN 'feedback_submissions' THEN 'feedback_submission'
                    WHEN 'feedback_submission' THEN 'feedback_submission'
                    WHEN 'feedback' THEN 'feedback'
                    WHEN 'feedbacks' THEN 'feedback'
                    WHEN 'sequence_reset' THEN 'sequence_reset'
                    WHEN 'sequence_resets' THEN 'sequence_reset'
                    ELSE public.fn_canonical_outbox_aggregate_type(cat.key, NULL)
                END AS aggregate_type,
                TRIM(item.key) AS raw_aggregate_id,
                TRIM(item.value) AS raw_watermark
            FROM jsonb_each(
                CASE WHEN jsonb_typeof(p_watermarks) = 'object' THEN p_watermarks ELSE '{}'::jsonb END
            ) AS cat(key, val)
            CROSS JOIN LATERAL jsonb_each_text(
                CASE WHEN jsonb_typeof(cat.val) = 'object' THEN cat.val ELSE '{}'::jsonb END
            ) AS item(key, value)

            UNION ALL

            -- Format B: Canonical array [{ aggregate_type, aggregate_id, watermark }, ...]
            SELECT
                CASE LOWER(TRIM(COALESCE(elem ->> 'aggregate_type', '')))
                    WHEN 'counters' THEN 'counter'
                    WHEN 'departments' THEN 'department'
                    WHEN 'tickets' THEN 'ticket'
                    WHEN 'questionnaires' THEN 'feedback_questionnaire'
                    WHEN 'feedback_questionnaires' THEN 'feedback_questionnaire'
                    WHEN 'feedback_complaints' THEN 'feedback_submission'
                    WHEN 'feedback_complaint' THEN 'feedback_submission'
                    WHEN 'feedback_submissions' THEN 'feedback_submission'
                    ELSE public.fn_canonical_outbox_aggregate_type(elem ->> 'aggregate_type', NULL)
                END AS aggregate_type,
                TRIM(COALESCE(elem ->> 'aggregate_id', '')) AS raw_aggregate_id,
                TRIM(COALESCE(elem ->> 'watermark', '')) AS raw_watermark
            FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(p_watermarks) = 'array' THEN p_watermarks ELSE '[]'::jsonb END
            ) AS elem
            WHERE jsonb_typeof(elem) = 'object'
        ),
        validated_entries AS (
            SELECT
                aggregate_type,
                CASE
                    WHEN raw_aggregate_id ~ v_uuid_regex THEN raw_aggregate_id::UUID
                    ELSE NULL
                END AS aggregate_id,
                CASE
                    WHEN raw_watermark ~ v_bigint_regex THEN raw_watermark::NUMERIC
                    ELSE NULL
                END AS watermark_num
            FROM raw_entries
            WHERE aggregate_type IS NOT NULL
              AND aggregate_type <> ''
        ),
        parsed_entries AS (
            SELECT
                aggregate_type,
                aggregate_id,
                watermark_num::BIGINT AS watermark
            FROM validated_entries
            WHERE aggregate_id IS NOT NULL
              AND watermark_num IS NOT NULL
              AND watermark_num >= 0
              AND watermark_num <= 9223372036854775807::NUMERIC
        ),
        expanded_entries AS (
            SELECT aggregate_type, aggregate_id, watermark
            FROM parsed_entries

            UNION ALL

            -- Bridge cloud branch_feedback watermarks keyed by idempotency_key to local feedback_submissions.id
            SELECT
                'feedback_submission'::TEXT AS aggregate_type,
                fs.id AS aggregate_id,
                pe.watermark
            FROM parsed_entries pe
            JOIN public.feedback_submissions fs
              ON v_has_feedback_submissions
             AND pe.aggregate_type = 'feedback_submission'
             AND fs.idempotency_key = pe.aggregate_id
             AND fs.id <> pe.aggregate_id
        ),
        deduped AS (
            SELECT
                aggregate_type,
                aggregate_id,
                MAX(watermark)::BIGINT AS watermark
            FROM expanded_entries
            WHERE watermark >= 0
            GROUP BY aggregate_type, aggregate_id
        )
        SELECT aggregate_type, aggregate_id, watermark
        FROM deduped
        ORDER BY aggregate_type ASC, aggregate_id ASC
    LOOP
        v_watermarks_processed := v_watermarks_processed + 1;

        -- Atomically lock & raise per-aggregate counter row (serializes with trg_sync_outbox_assign_aggregate_sequence)
        INSERT INTO public.sync_aggregate_sequences (
            aggregate_type,
            aggregate_id,
            last_sequence,
            updated_at
        ) VALUES (
            v_rec.aggregate_type,
            v_rec.aggregate_id,
            v_rec.watermark,
            NOW()
        )
        ON CONFLICT (aggregate_type, aggregate_id) DO UPDATE
        SET last_sequence = GREATEST(public.sync_aggregate_sequences.last_sequence, EXCLUDED.last_sequence),
            updated_at = CASE
                WHEN EXCLUDED.last_sequence > public.sync_aggregate_sequences.last_sequence THEN NOW()
                ELSE public.sync_aggregate_sequences.updated_at
            END
        RETURNING last_sequence INTO v_current_last_seq;

        IF v_current_last_seq = v_rec.watermark AND v_rec.watermark > 0 THEN
            v_counters_advanced := v_counters_advanced + 1;
        END IF;

        -- Check if any undelivered sync_outbox row for this aggregate is at or below the cloud watermark
        SELECT EXISTS (
            SELECT 1
            FROM public.sync_outbox o
            LEFT JOIN public.head_office_sync_delivery d ON d.outbox_id = o.id
            WHERE public.fn_canonical_outbox_aggregate_type(o.entity_type, o.operation) = v_rec.aggregate_type
              AND o.entity_id = v_rec.aggregate_id
              AND COALESCE(d.status, 'pending') <> 'delivered'
              AND o.aggregate_sequence <= v_rec.watermark
        ) INTO v_needs_resequence;

        IF v_needs_resequence THEN
            -- Lock all sync_outbox rows for this aggregate in deterministic order
            PERFORM 1
            FROM public.sync_outbox o
            WHERE public.fn_canonical_outbox_aggregate_type(o.entity_type, o.operation) = v_rec.aggregate_type
              AND o.entity_id = v_rec.aggregate_id
            ORDER BY o.aggregate_sequence ASC, o.id ASC
            FOR UPDATE;

            -- Compute a collision-free base strictly above BOTH cloud watermark and every existing outbox sequence
            SELECT GREATEST(
                v_rec.watermark,
                v_current_last_seq,
                COALESCE(MAX(o.aggregate_sequence), 0::BIGINT)
            )
            INTO v_base_seq
            FROM public.sync_outbox o
            WHERE public.fn_canonical_outbox_aggregate_type(o.entity_type, o.operation) = v_rec.aggregate_type
              AND o.entity_id = v_rec.aggregate_id;

            -- Resequence ALL undelivered rows for this aggregate preserving exact FIFO order,
            -- outbox id, operation_id (event_id), payload, created_at, and delivery/blocked status.
            WITH target_rows AS (
                SELECT
                    o.id,
                    ROW_NUMBER() OVER (ORDER BY o.aggregate_sequence ASC, o.id ASC) AS rn
                FROM public.sync_outbox o
                LEFT JOIN public.head_office_sync_delivery d ON d.outbox_id = o.id
                WHERE public.fn_canonical_outbox_aggregate_type(o.entity_type, o.operation) = v_rec.aggregate_type
                  AND o.entity_id = v_rec.aggregate_id
                  AND COALESCE(d.status, 'pending') <> 'delivered'
            ),
            updated AS (
                UPDATE public.sync_outbox o
                SET aggregate_sequence = v_base_seq + t.rn
                FROM target_rows t
                WHERE o.id = t.id
                RETURNING o.id, o.aggregate_sequence
            )
            SELECT COUNT(*)::INT, COALESCE(MAX(aggregate_sequence), v_base_seq)
            INTO v_reseq_rows, v_new_last_seq
            FROM updated;

            IF v_reseq_rows > 0 THEN
                UPDATE public.sync_aggregate_sequences
                SET last_sequence = GREATEST(last_sequence, v_new_last_seq),
                    updated_at = NOW()
                WHERE aggregate_type = v_rec.aggregate_type
                  AND aggregate_id = v_rec.aggregate_id;

                -- Make pending resequenced rows immediately eligible for retry (never touches blocked/failed/delivered)
                UPDATE public.head_office_sync_delivery d
                SET next_retry_at = NULL,
                    updated_at = NOW()
                FROM public.sync_outbox o
                WHERE d.outbox_id = o.id
                  AND public.fn_canonical_outbox_aggregate_type(o.entity_type, o.operation) = v_rec.aggregate_type
                  AND o.entity_id = v_rec.aggregate_id
                  AND d.status = 'pending'
                  AND d.next_retry_at IS NOT NULL;

                v_aggregates_resequenced := v_aggregates_resequenced + 1;
                v_events_resequenced := v_events_resequenced + v_reseq_rows;
            END IF;
        END IF;
    END LOOP;

    IF p_mark_reconciled IS TRUE THEN
        INSERT INTO public.head_office_sync_progress (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

        UPDATE public.head_office_sync_progress
        SET watermarks_reconciled_at = NOW(),
            watermarks_reconciled_branch_id = COALESCE(p_branch_id, watermarks_reconciled_branch_id),
            watermarks_reconciled_installation_id = COALESCE(p_installation_id, watermarks_reconciled_installation_id),
            sync_protocol_version = GREATEST(sync_protocol_version, v_target_protocol),
            required_protocol_version = CASE
                WHEN required_protocol_version IS NOT NULL
                 AND required_protocol_version <= GREATEST(sync_protocol_version, v_target_protocol)
                THEN NULL
                ELSE required_protocol_version
            END,
            sync_state = CASE
                WHEN sync_state = 'upgrade_required'
                 AND (
                     required_protocol_version IS NULL
                     OR required_protocol_version <= GREATEST(sync_protocol_version, v_target_protocol)
                 )
                THEN 'idle'
                ELSE sync_state
            END,
            updated_at = NOW()
        WHERE id = 1
        RETURNING watermarks_reconciled_at, sync_protocol_version
        INTO v_reconciled_at, v_effective_protocol;
    ELSE
        SELECT watermarks_reconciled_at, sync_protocol_version
        INTO v_reconciled_at, v_effective_protocol
        FROM public.head_office_sync_progress
        WHERE id = 1;
    END IF;

    RETURN jsonb_build_object(
        'success', TRUE,
        'watermarks_processed', v_watermarks_processed,
        'counters_advanced', v_counters_advanced,
        'aggregates_resequenced', v_aggregates_resequenced,
        'events_resequenced', v_events_resequenced,
        'watermarks_reconciled_at', v_reconciled_at,
        'sync_protocol_version', COALESCE(v_effective_protocol, 1)
    );
END;
$$;

-- 3. Idempotent Catch-Up Floors for Pruned Departments & Feedback Complaints
--    (protects installations that applied an earlier Migration 054 before Phase 2)
DO $$
DECLARE
    v_dept_floor BIGINT := 1;
    v_seq_name TEXT;
    v_seq_val BIGINT := 0;
    v_seq_called BOOLEAN := FALSE;
    v_ho_last BIGINT := 0;
    v_legacy_last BIGINT := 0;
    v_snap_max BIGINT := 0;
    v_outbox_max BIGINT := 0;
    v_catchup JSONB := '[]'::jsonb;
BEGIN
    SELECT COALESCE(MAX(id), 0)::BIGINT INTO v_outbox_max FROM public.sync_outbox;

    v_seq_name := pg_get_serial_sequence('public.sync_outbox', 'id');
    IF v_seq_name IS NOT NULL THEN
        EXECUTE format('SELECT last_value, is_called FROM %s', v_seq_name)
          INTO v_seq_val, v_seq_called;
        IF NOT COALESCE(v_seq_called, FALSE) THEN
            v_seq_val := 0;
        END IF;
    END IF;

    IF to_regclass('public.head_office_sync_progress') IS NOT NULL THEN
        SELECT COALESCE(MAX(last_delivered_outbox_id), 0)::BIGINT
          INTO v_ho_last
          FROM public.head_office_sync_progress;
    END IF;

    IF to_regclass('public.sync_progress') IS NOT NULL THEN
        SELECT COALESCE(MAX(last_synced_outbox_id), 0)::BIGINT
          INTO v_legacy_last
          FROM public.sync_progress;
    END IF;

    IF to_regclass('public.head_office_department_snapshots') IS NOT NULL THEN
        SELECT COALESCE(MAX(outbox_id), 0)::BIGINT
          INTO v_snap_max
          FROM public.head_office_department_snapshots;
    END IF;

    v_dept_floor := GREATEST(1::BIGINT, v_outbox_max, COALESCE(v_seq_val, 0), v_ho_last, v_legacy_last, v_snap_max);

    IF to_regclass('public.departments') IS NOT NULL THEN
        SELECT v_catchup || COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'aggregate_type', 'department',
                    'aggregate_id', dep.id::text,
                    'watermark', v_dept_floor::text
                )
            ),
            '[]'::jsonb
        )
        INTO v_catchup
        FROM public.departments dep
        WHERE NOT EXISTS (
            SELECT 1
            FROM public.sync_outbox o
            LEFT JOIN public.head_office_sync_delivery d ON d.outbox_id = o.id
            WHERE public.fn_canonical_outbox_aggregate_type(o.entity_type, o.operation) = 'department'
              AND o.entity_id = dep.id
              AND UPPER(TRIM(COALESCE(o.operation, ''))) = 'INSERT'
              AND o.synced_at IS NULL
              AND COALESCE(d.status, 'pending') <> 'delivered'
        );
    END IF;

    IF to_regclass('public.feedback_submissions') IS NOT NULL THEN
        SELECT v_catchup || COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'aggregate_type', 'feedback_submission',
                    'aggregate_id', fs.id::text,
                    'watermark', (
                        CASE
                            WHEN fs.is_complaint = TRUE OR COALESCE(fs.complaint_status, 'none') <> 'none' THEN
                                GREATEST(
                                    1::BIGINT,
                                    FLOOR(EXTRACT(EPOCH FROM NOW()))::BIGINT,
                                    FLOOR(EXTRACT(EPOCH FROM COALESCE(fs.updated_at, NOW())))::BIGINT,
                                    FLOOR(EXTRACT(EPOCH FROM COALESCE(fs.resolved_at, NOW())))::BIGINT,
                                    FLOOR(EXTRACT(EPOCH FROM COALESCE(fs.submitted_at, NOW())))::BIGINT
                                )
                            ELSE 1::BIGINT
                        END
                    )::text
                )
            ),
            '[]'::jsonb
        )
        INTO v_catchup
        FROM public.feedback_submissions fs
        WHERE NOT EXISTS (
            SELECT 1
            FROM public.sync_outbox o
            LEFT JOIN public.head_office_sync_delivery d ON d.outbox_id = o.id
            WHERE public.fn_canonical_outbox_aggregate_type(o.entity_type, o.operation) = 'feedback_submission'
              AND o.entity_id = fs.id
              AND UPPER(TRIM(COALESCE(o.operation, ''))) = 'INSERT'
              AND o.synced_at IS NULL
              AND COALESCE(d.status, 'pending') <> 'delivered'
        );
    END IF;

    IF jsonb_array_length(v_catchup) > 0 THEN
        -- Apply local floors ONLY (p_mark_reconciled = FALSE so cloud watermark bootstrap is still required)
        PERFORM public.fn_reconcile_sync_watermarks(v_catchup, NULL, NULL, FALSE, 1);
    END IF;
END $$;

-- 4. Operational Privileges for Non-Superuser App & Security Owner Roles
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qms_security_owner') THEN
        GRANT EXECUTE ON FUNCTION public.fn_reconcile_sync_watermarks(JSONB, UUID, UUID, BOOLEAN, INT) TO qms_security_owner;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qms_app') THEN
        GRANT EXECUTE ON FUNCTION public.fn_reconcile_sync_watermarks(JSONB, UUID, UUID, BOOLEAN, INT) TO qms_app;
    END IF;
END $$;
