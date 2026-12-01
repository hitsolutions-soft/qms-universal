-- ============================================================================
-- Local Migration: 010_sync_outbox_backoff.sql
-- Description: Add retry scheduling and status for bounded exponential backoff
-- ============================================================================

ALTER TABLE sync_outbox ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ;
ALTER TABLE sync_outbox ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'pending';

CREATE INDEX IF NOT EXISTS idx_outbox_pending_retry ON sync_outbox (synced_at, next_retry_at, status) WHERE synced_at IS NULL;
