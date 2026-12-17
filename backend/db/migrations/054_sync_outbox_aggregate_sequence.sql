-- ============================================================================
-- Local Migration: 054_sync_outbox_aggregate_sequence.sql  (revision 2: online-safe)
-- Description: Reliable, strictly increasing per-aggregate event sequencing
--              on sync_outbox (Finding C-4).
--
-- ARCHITECTURAL GUARANTEES (unchanged from revision 1):
-- 1. Strictly increasing per-(canonical_aggregate_type, entity_id) sequence
--    backed by durable table `sync_aggregate_sequences`, independent of wall
--    clock, status heuristics, or global `sync_outbox.id` order.
-- 2. Upgrade continuity for existing populated branches: pre-migration delivered
--    aggregates (tickets with heuristic sequences up to 3+call_count, counters with
--    Unix epoch-second sequences, departments with outbox.id, feedback questionnaires
--    with version_number, feedback complaints with epoch-second sequences -- including
--    rows already pruned from sync_outbox) are seeded above their pre-054 cloud
--    high-water marks so Head Office sequence guards never discard post-upgrade events.
-- 3. Commit-order safety: BEFORE INSERT trigger atomically locks and increments the
--    aggregate's counter row inside the committing transaction.
-- 4. Pruning & restart durability: deleting delivered rows from `sync_outbox` never
--    resets `sync_aggregate_sequences.last_sequence`.
-- 5. Accurate ticket transition context via `fn_capture_sync_outbox`.
--
-- ONLINE-SAFETY REDESIGN (Phase 3A):
-- The legacy single-transaction backfill rewrote every outbox row under an ACCESS
-- EXCLUSIVE table lock and could exceed the 30 s application statement timeout at
-- ~200,000 rows. This revision splits Migration 054 into bounded, resumable phases that
-- are driven by `backend/db/migrator.js` (see `onlineMigrationSteps.js`):
--
--   fn_sync_outbox_seq_plan()           read-mostly; seeds floors, builds per-aggregate
--                                       numbering plan, reserves counter ranges.
--   fn_sync_outbox_seq_activate()       millisecond SHARE ROW EXCLUSIVE lock; numbers the
--                                       few rows inserted since the plan snapshot and
--                                       installs the sequence-assignment trigger.
--   fn_sync_outbox_seq_backfill_batch() bounded keyset batches; each call = one short
--                                       transaction; progress cursor persisted atomically.
--   fn_sync_outbox_seq_mark_complete()  verifies index / NOT NULL / constraint, completes.
--
-- Small outboxes (<= qms.migration.inline_row_threshold rows, default 20000) complete
-- ALL phases inline at the end of this file, identically to revision 1 (so installer
-- `psql` application remains a single atomic transaction). Large outboxes defer the
-- heavy phases to the migration runner, which executes them with a dedicated
-- statement_timeout, advisory lock, and CREATE INDEX CONCURRENTLY outside any
-- transaction. Until `sync_outbox_sequence_backfill_state.status = 'complete'` the
-- Head Office publisher fails closed (no operational events are published).
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_canonical_outbox_aggregate_type(
    p_entity_type TEXT,
    p_operation TEXT DEFAULT NULL
)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
    SELECT CASE
        WHEN UPPER(TRIM(COALESCE(p_operation, ''))) IN ('RESET_ALL_TICKETS', 'SEQUENCE_RESET')
             OR (LOWER(TRIM(COALESCE(p_entity_type, ''))) = 'branch_reset_boundaries'
                 AND UPPER(TRIM(COALESCE(p_operation, ''))) <> 'DELETE')
            THEN 'sequence_reset'
        WHEN LOWER(TRIM(COALESCE(p_entity_type, ''))) IN ('ticket', 'tickets')
            THEN 'ticket'
        WHEN LOWER(TRIM(COALESCE(p_entity_type, ''))) IN ('counter', 'counters', 'counter_heartbeat')
            THEN 'counter'
        WHEN LOWER(TRIM(COALESCE(p_entity_type, ''))) IN ('department', 'departments')
            THEN 'department'
        WHEN LOWER(TRIM(COALESCE(p_entity_type, ''))) IN ('feedback', 'feedbacks')
            THEN 'feedback'
        WHEN LOWER(TRIM(COALESCE(p_entity_type, ''))) IN ('feedback_submission', 'feedback_complaint')
            THEN 'feedback_submission'
        WHEN LOWER(TRIM(COALESCE(p_entity_type, ''))) = 'feedback_questionnaire'
            THEN 'feedback_questionnaire'
        WHEN LOWER(TRIM(COALESCE(p_entity_type, ''))) IN ('user', 'users')
            THEN 'user'
        WHEN LOWER(TRIM(COALESCE(p_entity_type, ''))) IN ('dispenser', 'dispensers')
            THEN 'dispenser'
        WHEN LOWER(TRIM(COALESCE(p_entity_type, ''))) IN ('display', 'displays')
            THEN 'display'
        ELSE LOWER(TRIM(COALESCE(p_entity_type, '')))
    END;
$$;

CREATE TABLE IF NOT EXISTS public.sync_aggregate_sequences (
    aggregate_type TEXT NOT NULL,
    aggregate_id UUID NOT NULL,
    last_sequence BIGINT NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (aggregate_type, aggregate_id)
);

-- Metadata-only (no table rewrite): nullable column, constraints added NOT VALID.
ALTER TABLE public.sync_outbox
    ADD COLUMN IF NOT EXISTS aggregate_sequence BIGINT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'chk_sync_outbox_aggregate_sequence_positive'
          AND conrelid = 'public.sync_outbox'::regclass
    ) THEN
        -- NULL passes CHECK, so this never fails on legacy rows; VALIDATE runs after backfill.
        ALTER TABLE public.sync_outbox
            ADD CONSTRAINT chk_sync_outbox_aggregate_sequence_positive
            CHECK (aggregate_sequence > 0) NOT VALID;
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- Durable, resumable backfill state + per-aggregate numbering plan
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sync_outbox_sequence_backfill_state (
    id INT PRIMARY KEY CHECK (id = 1),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'planned', 'backfilling', 'backfilled', 'complete')),
    plan_max_outbox_id BIGINT NOT NULL DEFAULT 0,
    activate_max_outbox_id BIGINT NOT NULL DEFAULT 0,
    backfill_cursor_id BIGINT NOT NULL DEFAULT 0,
    legacy_rows_total BIGINT NOT NULL DEFAULT 0,
    legacy_rows_done BIGINT NOT NULL DEFAULT 0,
    planned_at TIMESTAMPTZ,
    activated_at TIMESTAMPTZ,
    backfilled_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.sync_outbox_sequence_backfill_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.sync_outbox_sequence_backfill_plan (
    aggregate_type TEXT NOT NULL,
    aggregate_id UUID NOT NULL,
    next_sequence BIGINT NOT NULL CHECK (next_sequence >= 0),
    legacy_rows BIGINT NOT NULL CHECK (legacy_rows >= 0),
    PRIMARY KEY (aggregate_type, aggregate_id)
);

-- ----------------------------------------------------------------------------
-- Legacy cloud-sequence floor for one already-delivered outbox row
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_sync_outbox_legacy_sequence_floor(
    p_entity_type TEXT,
    p_operation TEXT,
    p_payload JSONB,
    p_created_at TIMESTAMPTZ,
    p_id BIGINT
)
RETURNS BIGINT
LANGUAGE sql
STABLE
AS $$
    SELECT CASE
        WHEN public.fn_canonical_outbox_aggregate_type(p_entity_type, p_operation) = 'ticket' THEN
            3 + GREATEST(
                1::BIGINT,
                CASE
                    WHEN TRIM(COALESCE(p_payload ->> 'call_count', '')) ~ '^[0-9]{1,9}$'
                        THEN TRIM(p_payload ->> 'call_count')::BIGINT
                    ELSE 0::BIGINT
                END
            )
        WHEN public.fn_canonical_outbox_aggregate_type(p_entity_type, p_operation) = 'counter' THEN
            GREATEST(
                1::BIGINT,
                FLOOR(EXTRACT(EPOCH FROM COALESCE(p_created_at, NOW())))::BIGINT,
                FLOOR(EXTRACT(EPOCH FROM NOW()))::BIGINT
            )
        WHEN public.fn_canonical_outbox_aggregate_type(p_entity_type, p_operation) = 'department' THEN
            GREATEST(1::BIGINT, p_id)
        WHEN public.fn_canonical_outbox_aggregate_type(p_entity_type, p_operation) = 'feedback_questionnaire' THEN
            CASE
                WHEN TRIM(COALESCE(p_payload -> 'version' ->> 'version_number', '')) ~ '^[0-9]{1,9}$'
                    THEN GREATEST(1::BIGINT, TRIM(p_payload -> 'version' ->> 'version_number')::BIGINT)
                ELSE 1::BIGINT
            END
        WHEN LOWER(TRIM(COALESCE(p_entity_type, ''))) = 'feedback_complaint' THEN
            GREATEST(
                1::BIGINT,
                FLOOR(EXTRACT(EPOCH FROM COALESCE(p_created_at, NOW())))::BIGINT,
                FLOOR(EXTRACT(EPOCH FROM NOW()))::BIGINT
            )
        ELSE 1::BIGINT
    END;
$$;

-- ----------------------------------------------------------------------------
-- Sequence assignment trigger function (installed by fn_sync_outbox_seq_activate)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_assign_sync_outbox_aggregate_sequence()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_agg_type TEXT;
    v_next_seq BIGINT;
BEGIN
    v_agg_type := public.fn_canonical_outbox_aggregate_type(NEW.entity_type, NEW.operation);

    INSERT INTO public.sync_aggregate_sequences (
        aggregate_type,
        aggregate_id,
        last_sequence,
        updated_at
    ) VALUES (
        v_agg_type,
        NEW.entity_id,
        1,
        NOW()
    )
    ON CONFLICT (aggregate_type, aggregate_id) DO UPDATE
    SET last_sequence = public.sync_aggregate_sequences.last_sequence + 1,
        updated_at = NOW()
    RETURNING last_sequence INTO v_next_seq;

    NEW.aggregate_sequence := v_next_seq;
    RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- Phase 0: seed durable counter floors for previously-synced aggregates whose
-- historical sync_outbox rows were already pruned prior to Migration 054.
-- Idempotent (GREATEST upserts). O(#aggregates); never writes sync_outbox.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_sync_outbox_seq_seed_floors()
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
    v_dept_floor BIGINT := 1;
    v_seq_name TEXT;
    v_seq_val BIGINT := 0;
    v_seq_called BOOLEAN := FALSE;
    v_ho_last BIGINT := 0;
    v_legacy_last BIGINT := 0;
    v_snap_max BIGINT := 0;
    v_outbox_max BIGINT := 0;
BEGIN
    INSERT INTO public.sync_aggregate_sequences (aggregate_type, aggregate_id, last_sequence, updated_at)
    SELECT
        'ticket',
        t.id,
        3 + GREATEST(1::BIGINT, COALESCE(t.call_count, 0)::BIGINT),
        NOW()
    FROM public.tickets t
    WHERE NOT EXISTS (
        SELECT 1
        FROM public.sync_outbox o
        LEFT JOIN public.head_office_sync_delivery d ON d.outbox_id = o.id
        WHERE public.fn_canonical_outbox_aggregate_type(o.entity_type, o.operation) = 'ticket'
          AND o.entity_id = t.id
          AND UPPER(TRIM(COALESCE(o.operation, ''))) = 'INSERT'
          AND o.synced_at IS NULL
          AND COALESCE(d.status, 'pending') <> 'delivered'
    )
    ON CONFLICT (aggregate_type, aggregate_id) DO UPDATE
    SET last_sequence = GREATEST(public.sync_aggregate_sequences.last_sequence, EXCLUDED.last_sequence),
        updated_at = NOW();

    INSERT INTO public.sync_aggregate_sequences (aggregate_type, aggregate_id, last_sequence, updated_at)
    SELECT
        'counter',
        c.id,
        GREATEST(
            1::BIGINT,
            FLOOR(EXTRACT(EPOCH FROM NOW()))::BIGINT,
            FLOOR(EXTRACT(EPOCH FROM COALESCE(c.updated_at, NOW())))::BIGINT,
            FLOOR(EXTRACT(EPOCH FROM COALESCE(c.last_activity, NOW())))::BIGINT
        ),
        NOW()
    FROM public.counters c
    WHERE NOT EXISTS (
        SELECT 1
        FROM public.sync_outbox o
        LEFT JOIN public.head_office_sync_delivery d ON d.outbox_id = o.id
        WHERE public.fn_canonical_outbox_aggregate_type(o.entity_type, o.operation) = 'counter'
          AND o.entity_id = c.id
          AND UPPER(TRIM(COALESCE(o.operation, ''))) = 'INSERT'
          AND o.synced_at IS NULL
          AND COALESCE(d.status, 'pending') <> 'delivered'
    )
    ON CONFLICT (aggregate_type, aggregate_id) DO UPDATE
    SET last_sequence = GREATEST(public.sync_aggregate_sequences.last_sequence, EXCLUDED.last_sequence),
        updated_at = NOW();

    -- Pruned departments: legacy pre-054 department events used sync_outbox.id as sequence.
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
        INSERT INTO public.sync_aggregate_sequences (aggregate_type, aggregate_id, last_sequence, updated_at)
        SELECT
            'department',
            dep.id,
            v_dept_floor,
            NOW()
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
        )
        ON CONFLICT (aggregate_type, aggregate_id) DO UPDATE
        SET last_sequence = GREATEST(public.sync_aggregate_sequences.last_sequence, EXCLUDED.last_sequence),
            updated_at = NOW();
    END IF;

    IF to_regclass('public.feedback_questionnaire_versions') IS NOT NULL THEN
        INSERT INTO public.sync_aggregate_sequences (aggregate_type, aggregate_id, last_sequence, updated_at)
        SELECT
            'feedback_questionnaire',
            fqv.questionnaire_id,
            GREATEST(1::BIGINT, MAX(COALESCE(fqv.version_number, 1))::BIGINT),
            NOW()
        FROM public.feedback_questionnaire_versions fqv
        WHERE fqv.questionnaire_id IS NOT NULL
        GROUP BY fqv.questionnaire_id
        ON CONFLICT (aggregate_type, aggregate_id) DO UPDATE
        SET last_sequence = GREATEST(public.sync_aggregate_sequences.last_sequence, EXCLUDED.last_sequence),
            updated_at = NOW();
    END IF;

    -- Pruned feedback submissions & complaints: legacy updates used Unix epoch-second sequences.
    IF to_regclass('public.feedback_submissions') IS NOT NULL THEN
        INSERT INTO public.sync_aggregate_sequences (aggregate_type, aggregate_id, last_sequence, updated_at)
        SELECT
            'feedback_submission',
            fs.id,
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
            END,
            NOW()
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
        )
        ON CONFLICT (aggregate_type, aggregate_id) DO UPDATE
        SET last_sequence = GREATEST(public.sync_aggregate_sequences.last_sequence, EXCLUDED.last_sequence),
            updated_at = NOW();
    END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- Phase 1: plan (read-mostly, lock-free for outbox writers)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_sync_outbox_seq_plan(p_plan_max_outbox_id BIGINT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
    v_status TEXT;
    v_max BIGINT;
    v_plan_rows BIGINT;
    v_legacy_total BIGINT;
BEGIN
    PERFORM pg_advisory_xact_lock(74821902);

    INSERT INTO public.sync_outbox_sequence_backfill_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
    SELECT s.status INTO v_status FROM public.sync_outbox_sequence_backfill_state s WHERE s.id = 1 FOR UPDATE;

    IF v_status IN ('backfilling', 'backfilled', 'complete') THEN
        RETURN jsonb_build_object('status', v_status, 'skipped', TRUE);
    END IF;

    PERFORM public.fn_sync_outbox_seq_seed_floors();

    IF p_plan_max_outbox_id IS NOT NULL THEN
        v_max := GREATEST(0::BIGINT, p_plan_max_outbox_id);
    ELSE
        SELECT COALESCE(MAX(id), 0)::BIGINT INTO v_max FROM public.sync_outbox;
    END IF;

    -- A re-plan (crash between plan and activation) rebuilds the plan from scratch.
    DELETE FROM public.sync_outbox_sequence_backfill_plan;

    INSERT INTO public.sync_outbox_sequence_backfill_plan (aggregate_type, aggregate_id, next_sequence, legacy_rows)
    SELECT
        l.agg_type,
        l.agg_id,
        GREATEST(COALESCE(l.floor_seq, 0::BIGINT), COALESCE(sas.last_sequence, 0::BIGINT)),
        l.legacy_rows
    FROM (
        SELECT
            public.fn_canonical_outbox_aggregate_type(o.entity_type, o.operation) AS agg_type,
            o.entity_id AS agg_id,
            COUNT(*) FILTER (WHERE o.aggregate_sequence IS NULL) AS legacy_rows,
            MAX(
                CASE
                    WHEN o.synced_at IS NOT NULL OR d.status = 'delivered' THEN
                        public.fn_sync_outbox_legacy_sequence_floor(o.entity_type, o.operation, o.payload, o.created_at, o.id)
                END
            ) AS floor_seq
        FROM public.sync_outbox o
        LEFT JOIN public.head_office_sync_delivery d ON d.outbox_id = o.id
        WHERE o.id <= v_max
        GROUP BY 1, 2
    ) l
    LEFT JOIN public.sync_aggregate_sequences sas
      ON sas.aggregate_type = l.agg_type
     AND sas.aggregate_id = l.agg_id
    WHERE l.legacy_rows > 0;

    SELECT COUNT(*), COALESCE(SUM(p.legacy_rows), 0)::BIGINT
      INTO v_plan_rows, v_legacy_total
      FROM public.sync_outbox_sequence_backfill_plan p;

    -- Reserve each aggregate's whole numbering range in the durable counter BEFORE the
    -- trigger exists, so later live inserts always sequence strictly above legacy rows.
    INSERT INTO public.sync_aggregate_sequences (aggregate_type, aggregate_id, last_sequence, updated_at)
    SELECT p.aggregate_type, p.aggregate_id, p.next_sequence + p.legacy_rows, NOW()
    FROM public.sync_outbox_sequence_backfill_plan p
    ON CONFLICT (aggregate_type, aggregate_id) DO UPDATE
    SET last_sequence = GREATEST(public.sync_aggregate_sequences.last_sequence, EXCLUDED.last_sequence),
        updated_at = NOW();

    UPDATE public.sync_outbox_sequence_backfill_state
    SET status = 'planned',
        plan_max_outbox_id = v_max,
        backfill_cursor_id = 0,
        legacy_rows_total = v_legacy_total,
        legacy_rows_done = 0,
        planned_at = NOW(),
        updated_at = NOW()
    WHERE id = 1;

    RETURN jsonb_build_object(
        'status', 'planned',
        'plan_max_outbox_id', v_max,
        'aggregates', v_plan_rows,
        'legacy_rows', v_legacy_total
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- Phase 2: activate (millisecond lock; installs the sequence trigger)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_sync_outbox_seq_activate()
RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
    v_status TEXT;
    v_plan_max BIGINT;
    v_activate_max BIGINT := 0;
    v_delta BIGINT := 0;
BEGIN
    PERFORM pg_advisory_xact_lock(74821902);

    SELECT s.status, s.plan_max_outbox_id
      INTO v_status, v_plan_max
      FROM public.sync_outbox_sequence_backfill_state s
     WHERE s.id = 1
       FOR UPDATE;

    IF v_status IN ('backfilling', 'backfilled', 'complete') THEN
        RETURN jsonb_build_object('status', v_status, 'skipped', TRUE);
    END IF;
    IF v_status IS DISTINCT FROM 'planned' THEN
        RAISE EXCEPTION 'fn_sync_outbox_seq_activate requires status planned (found %)', COALESCE(v_status, '<none>')
            USING ERRCODE = '55000';
    END IF;

    -- Bounded wait: if outbox writers hold conflicting locks we fail fast (retryable 55P03)
    -- instead of queueing behind them and blocking every later ticket write.
    PERFORM set_config('lock_timeout', '5s', TRUE);
    LOCK TABLE public.sync_outbox IN SHARE ROW EXCLUSIVE MODE;

    -- Rows inserted after the plan snapshot are still un-numbered legacy rows: add them
    -- to the plan (PK range scan on id > plan_max) and extend counter reservations.
    WITH delta AS (
        SELECT
            public.fn_canonical_outbox_aggregate_type(o.entity_type, o.operation) AS agg_type,
            o.entity_id AS agg_id,
            COUNT(*) AS cnt,
            MAX(
                CASE
                    WHEN o.synced_at IS NOT NULL OR d.status = 'delivered' THEN
                        public.fn_sync_outbox_legacy_sequence_floor(o.entity_type, o.operation, o.payload, o.created_at, o.id)
                END
            ) AS floor_seq
        FROM public.sync_outbox o
        LEFT JOIN public.head_office_sync_delivery d ON d.outbox_id = o.id
        WHERE o.id > v_plan_max
          AND o.aggregate_sequence IS NULL
        GROUP BY 1, 2
    ),
    upserted AS (
        INSERT INTO public.sync_outbox_sequence_backfill_plan (aggregate_type, aggregate_id, next_sequence, legacy_rows)
        SELECT
            dl.agg_type,
            dl.agg_id,
            GREATEST(COALESCE(dl.floor_seq, 0::BIGINT), COALESCE(sas.last_sequence, 0::BIGINT)),
            dl.cnt
        FROM delta dl
        LEFT JOIN public.sync_aggregate_sequences sas
          ON sas.aggregate_type = dl.agg_type
         AND sas.aggregate_id = dl.agg_id
        ON CONFLICT (aggregate_type, aggregate_id) DO UPDATE
        SET legacy_rows = public.sync_outbox_sequence_backfill_plan.legacy_rows + EXCLUDED.legacy_rows
        RETURNING aggregate_type, aggregate_id, next_sequence, legacy_rows
    ),
    reserved AS (
        INSERT INTO public.sync_aggregate_sequences (aggregate_type, aggregate_id, last_sequence, updated_at)
        SELECT u.aggregate_type, u.aggregate_id, u.next_sequence + u.legacy_rows, NOW()
        FROM upserted u
        ON CONFLICT (aggregate_type, aggregate_id) DO UPDATE
        SET last_sequence = GREATEST(public.sync_aggregate_sequences.last_sequence, EXCLUDED.last_sequence),
            updated_at = NOW()
        RETURNING 1
    )
    SELECT COUNT(*) INTO v_delta FROM reserved;

    DROP TRIGGER IF EXISTS trg_sync_outbox_assign_aggregate_sequence ON public.sync_outbox;
    CREATE TRIGGER trg_sync_outbox_assign_aggregate_sequence
        BEFORE INSERT ON public.sync_outbox
        FOR EACH ROW
        EXECUTE FUNCTION public.fn_assign_sync_outbox_aggregate_sequence();

    SELECT COALESCE(MAX(id), 0)::BIGINT INTO v_activate_max FROM public.sync_outbox;

    UPDATE public.sync_outbox_sequence_backfill_state s
    SET status = 'backfilling',
        activate_max_outbox_id = v_activate_max,
        legacy_rows_total = (SELECT COALESCE(SUM(p.legacy_rows), 0) FROM public.sync_outbox_sequence_backfill_plan p),
        activated_at = NOW(),
        updated_at = NOW()
    WHERE s.id = 1;

    RETURN jsonb_build_object(
        'status', 'backfilling',
        'delta_aggregates', v_delta,
        'activate_max_outbox_id', v_activate_max
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- Phase 3: bounded backfill batch (one call = one short transaction)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_sync_outbox_seq_backfill_batch(p_batch_size INT DEFAULT 5000)
RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
    v_status TEXT;
    v_cursor BIGINT;
    v_activate_max BIGINT;
    v_batch INT;
    v_selected BIGINT := 0;
    v_updated BIGINT := 0;
    v_last_id BIGINT;
    v_done BOOLEAN;
BEGIN
    PERFORM pg_advisory_xact_lock(74821902);

    SELECT s.status, s.backfill_cursor_id, s.activate_max_outbox_id
      INTO v_status, v_cursor, v_activate_max
      FROM public.sync_outbox_sequence_backfill_state s
     WHERE s.id = 1
       FOR UPDATE;

    IF v_status IS DISTINCT FROM 'backfilling' THEN
        RETURN jsonb_build_object(
            'status', COALESCE(v_status, '<none>'),
            'updated', 0,
            'done', COALESCE(v_status IN ('backfilled', 'complete'), FALSE)
        );
    END IF;

    v_batch := LEAST(GREATEST(COALESCE(p_batch_size, 5000), 1), 50000);
    PERFORM set_config('lock_timeout', '5s', TRUE);

    WITH batch AS (
        SELECT
            o.id,
            public.fn_canonical_outbox_aggregate_type(o.entity_type, o.operation) AS agg_type,
            o.entity_id
        FROM public.sync_outbox o
        WHERE o.id > v_cursor
          AND o.id <= v_activate_max
          AND o.aggregate_sequence IS NULL
        ORDER BY o.id
        LIMIT v_batch
        FOR UPDATE
    ),
    ranked AS (
        SELECT
            b.id,
            b.agg_type,
            b.entity_id,
            ROW_NUMBER() OVER (PARTITION BY b.agg_type, b.entity_id ORDER BY b.id) AS rn
        FROM batch b
    ),
    upd AS (
        UPDATE public.sync_outbox o
        SET aggregate_sequence = p.next_sequence + r.rn
        FROM ranked r
        JOIN public.sync_outbox_sequence_backfill_plan p
          ON p.aggregate_type = r.agg_type
         AND p.aggregate_id = r.entity_id
        WHERE o.id = r.id
        RETURNING o.id
    ),
    bump AS (
        UPDATE public.sync_outbox_sequence_backfill_plan p
        SET next_sequence = p.next_sequence + c.cnt
        FROM (
            SELECT r.agg_type, r.entity_id, COUNT(*) AS cnt
            FROM ranked r
            GROUP BY r.agg_type, r.entity_id
        ) c
        WHERE p.aggregate_type = c.agg_type
          AND p.aggregate_id = c.entity_id
        RETURNING 1
    )
    SELECT
        (SELECT COUNT(*) FROM batch),
        (SELECT COUNT(*) FROM upd),
        (SELECT MAX(id) FROM batch)
    INTO v_selected, v_updated, v_last_id;

    IF v_selected <> v_updated THEN
        RAISE EXCEPTION 'sync_outbox sequence backfill: % row(s) have no numbering plan (selected %, updated %)',
            v_selected - v_updated, v_selected, v_updated
            USING ERRCODE = '55000';
    END IF;

    -- Fewer rows than the batch limit means every remaining un-numbered row was included.
    v_done := (v_selected < v_batch);

    UPDATE public.sync_outbox_sequence_backfill_state s
    SET backfill_cursor_id = COALESCE(v_last_id, s.backfill_cursor_id),
        legacy_rows_done = s.legacy_rows_done + v_updated,
        status = CASE WHEN v_done THEN 'backfilled' ELSE s.status END,
        backfilled_at = CASE WHEN v_done THEN NOW() ELSE s.backfilled_at END,
        updated_at = NOW()
    WHERE s.id = 1;

    RETURN jsonb_build_object(
        'status', CASE WHEN v_done THEN 'backfilled' ELSE 'backfilling' END,
        'updated', v_updated,
        'done', v_done,
        'cursor', COALESCE(v_last_id, v_cursor)
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- Phase 4 gate: verify durable end-state, then mark complete
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_sync_outbox_seq_mark_complete()
RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
    v_status TEXT;
    v_not_null BOOLEAN;
    v_unique_valid BOOLEAN;
    v_check_validated BOOLEAN;
BEGIN
    PERFORM pg_advisory_xact_lock(74821902);

    SELECT s.status INTO v_status
      FROM public.sync_outbox_sequence_backfill_state s
     WHERE s.id = 1
       FOR UPDATE;

    IF v_status = 'complete' THEN
        RETURN jsonb_build_object('status', 'complete', 'skipped', TRUE);
    END IF;
    IF v_status IS DISTINCT FROM 'backfilled' THEN
        RAISE EXCEPTION 'fn_sync_outbox_seq_mark_complete requires status backfilled (found %)', COALESCE(v_status, '<none>')
            USING ERRCODE = '55000';
    END IF;

    SELECT a.attnotnull INTO v_not_null
      FROM pg_attribute a
     WHERE a.attrelid = 'public.sync_outbox'::regclass
       AND a.attname = 'aggregate_sequence'
       AND NOT a.attisdropped;

    SELECT COALESCE(bool_and(i.indisvalid AND i.indisready AND i.indisunique), FALSE) INTO v_unique_valid
      FROM pg_index i
      JOIN pg_class ic ON ic.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = ic.relnamespace
     WHERE n.nspname = 'public'
       AND ic.relname = 'uq_sync_outbox_aggregate_sequence';

    SELECT COALESCE(bool_and(c.convalidated), FALSE) INTO v_check_validated
      FROM pg_constraint c
     WHERE c.conname = 'chk_sync_outbox_aggregate_sequence_positive'
       AND c.conrelid = 'public.sync_outbox'::regclass;

    IF NOT COALESCE(v_not_null, FALSE) OR NOT COALESCE(v_unique_valid, FALSE) OR NOT COALESCE(v_check_validated, FALSE) THEN
        RAISE EXCEPTION 'sync_outbox sequence finalization incomplete (not_null=%, unique_index_valid=%, check_validated=%)',
            COALESCE(v_not_null, FALSE), COALESCE(v_unique_valid, FALSE), COALESCE(v_check_validated, FALSE)
            USING ERRCODE = '55000';
    END IF;

    DELETE FROM public.sync_outbox_sequence_backfill_plan;

    UPDATE public.sync_outbox_sequence_backfill_state
    SET status = 'complete', completed_at = NOW(), updated_at = NOW()
    WHERE id = 1;

    RETURN jsonb_build_object('status', 'complete');
END;
$$;

-- ----------------------------------------------------------------------------
-- Enrich ticket UPDATE outbox capture with non-PII transition context
-- ----------------------------------------------------------------------------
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
        IF TG_TABLE_NAME = 'tickets' THEN
            v_payload := v_payload || jsonb_build_object(
                'previous_status', OLD.status,
                'previous_department_id', OLD.department_id
            );
            IF OLD.status = 'hold' AND NEW.status = 'waiting' THEN
                v_payload := v_payload || jsonb_build_object(
                    'resumed_at', COALESCE(NEW.updated_at, NOW())
                );
            END IF;
        END IF;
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

-- Preserve operational privileges for non-superuser app & security owner roles
-- (least privilege: grant to the designated owner of public.sync_outbox rather than
-- assuming a single hardcoded role name on mixed-role clusters)
DO $$
DECLARE
    v_outbox_owner TEXT;
    v_owner_is_super BOOLEAN := FALSE;
    v_target_role TEXT;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qms_security_owner') THEN
        GRANT SELECT, INSERT, UPDATE ON public.sync_aggregate_sequences TO qms_security_owner;
        GRANT EXECUTE ON FUNCTION public.fn_canonical_outbox_aggregate_type(TEXT, TEXT) TO qms_security_owner;
        GRANT EXECUTE ON FUNCTION public.fn_assign_sync_outbox_aggregate_sequence() TO qms_security_owner;
    END IF;

    SELECT pg_get_userbyid(c.relowner)
      INTO v_outbox_owner
      FROM pg_class c
     WHERE c.oid = 'public.sync_outbox'::regclass;

    IF v_outbox_owner IS NOT NULL THEN
        SELECT COALESCE(r.rolsuper, FALSE) INTO v_owner_is_super
          FROM pg_roles r WHERE r.rolname = v_outbox_owner;
    END IF;

    -- Grant to the actual non-superuser owner of sync_outbox (e.g. qms_app, qms_lahore_dev, qms_peshawar_dev),
    -- or fall back to qms_app only when sync_outbox is superuser-owned (e.g. isolated test bootstrap).
    IF v_outbox_owner IS NOT NULL AND NOT v_owner_is_super THEN
        v_target_role := v_outbox_owner;
    ELSIF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qms_app') THEN
        v_target_role := 'qms_app';
    END IF;

    IF v_target_role IS NOT NULL AND v_target_role <> current_user THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON public.sync_aggregate_sequences TO %I', v_target_role);
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.sync_outbox_sequence_backfill_state TO %I', v_target_role);
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.sync_outbox_sequence_backfill_plan TO %I', v_target_role);
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.fn_canonical_outbox_aggregate_type(TEXT, TEXT) TO %I', v_target_role);
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.fn_assign_sync_outbox_aggregate_sequence() TO %I', v_target_role);
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.fn_sync_outbox_legacy_sequence_floor(TEXT, TEXT, JSONB, TIMESTAMPTZ, BIGINT) TO %I', v_target_role);
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.fn_sync_outbox_seq_seed_floors() TO %I', v_target_role);
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.fn_sync_outbox_seq_plan(BIGINT) TO %I', v_target_role);
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.fn_sync_outbox_seq_activate() TO %I', v_target_role);
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.fn_sync_outbox_seq_backfill_batch(INT) TO %I', v_target_role);
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.fn_sync_outbox_seq_mark_complete() TO %I', v_target_role);
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- Inline fast path: small outboxes finish every phase inside this transaction
-- (identical end-state to revision 1). Large outboxes are finished online by the
-- migration runner (bounded batches, CREATE INDEX CONCURRENTLY, no long locks).
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_threshold BIGINT;
    v_row_count BIGINT;
    v_status TEXT;
    v_res JSONB;
BEGIN
    BEGIN
        v_threshold := COALESCE(NULLIF(current_setting('qms.migration.inline_row_threshold', TRUE), ''), '20000')::BIGINT;
    EXCEPTION WHEN OTHERS THEN
        v_threshold := 20000;
    END;

    SELECT COUNT(*) INTO v_row_count
      FROM (SELECT 1 FROM public.sync_outbox LIMIT GREATEST(v_threshold, 0) + 1) s;

    SELECT s.status INTO v_status FROM public.sync_outbox_sequence_backfill_state s WHERE s.id = 1;

    IF v_row_count > v_threshold THEN
        RAISE NOTICE 'Migration 054: outbox exceeds inline threshold (% rows > %); sequence backfill is deferred to the online migration runner.',
            v_row_count, v_threshold;
    ELSIF v_status IS DISTINCT FROM 'complete' THEN
        PERFORM public.fn_sync_outbox_seq_plan();
        PERFORM public.fn_sync_outbox_seq_activate();
        LOOP
            v_res := public.fn_sync_outbox_seq_backfill_batch(20000);
            EXIT WHEN COALESCE((v_res ->> 'done')::BOOLEAN, FALSE);
        END LOOP;

        ALTER TABLE public.sync_outbox ALTER COLUMN aggregate_sequence SET NOT NULL;
        ALTER TABLE public.sync_outbox VALIDATE CONSTRAINT chk_sync_outbox_aggregate_sequence_positive;

        CREATE UNIQUE INDEX IF NOT EXISTS uq_sync_outbox_aggregate_sequence
            ON public.sync_outbox (
                public.fn_canonical_outbox_aggregate_type(entity_type, operation),
                entity_id,
                aggregate_sequence
            );
        CREATE INDEX IF NOT EXISTS idx_sync_outbox_entity_agg_seq
            ON public.sync_outbox (entity_id, aggregate_sequence, id);

        PERFORM public.fn_sync_outbox_seq_mark_complete();
    END IF;
END $$;
