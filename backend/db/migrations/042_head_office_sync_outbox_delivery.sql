-- ============================================================================
-- Local Migration: 042_head_office_sync_outbox_delivery.sql
-- Description: Independent Destination-Specific Outbox Delivery Tracking
--              for QMS Head Office Cloud Ingestion Gateway.
--
-- ARCHITECTURAL GUARANTEES:
-- 1. 100% Non-Breaking: Does NOT modify, overwrite, or delete sync_outbox.synced_at
--    or sync_outbox.status used by legacy Supabase synchronization.
-- 2. Destination Isolation: Tracks delivery state specifically for Head Office Portal.
-- 3. Strict ACID Referencing: Foreign key references sync_outbox(id) with CASCADE.
-- 4. Bounded Exponential Backoff & Quarantine: Tracks retry attempts, errors, and backoff.
-- ============================================================================

CREATE TABLE IF NOT EXISTS head_office_sync_delivery (
    outbox_id BIGINT PRIMARY KEY REFERENCES sync_outbox(id) ON DELETE CASCADE,
    operation_id UUID NOT NULL UNIQUE,
    status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed', 'blocked')),
    attempts INT NOT NULL DEFAULT 0,
    last_attempt_at TIMESTAMPTZ,
    next_retry_at TIMESTAMPTZ,
    last_error TEXT,
    delivered_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- High performance partial indexes for FIFO queue draining
CREATE INDEX IF NOT EXISTS idx_ho_sync_delivery_pending 
    ON head_office_sync_delivery (status, next_retry_at, outbox_id) 
    WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_ho_sync_delivery_op_id 
    ON head_office_sync_delivery (operation_id);

-- Head Office synchronization progress tracking
CREATE TABLE IF NOT EXISTS head_office_sync_progress (
    id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    last_delivered_outbox_id BIGINT NOT NULL DEFAULT 0,
    last_sync_at TIMESTAMPTZ,
    sync_state TEXT NOT NULL DEFAULT 'idle' CHECK (sync_state IN ('idle', 'syncing', 'error', 'revoked', 'unconfigured')),
    total_delivered_events BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO head_office_sync_progress (id) VALUES (1) ON CONFLICT DO NOTHING;
