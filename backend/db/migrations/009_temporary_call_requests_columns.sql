-- ============================================================================
-- Local Migration: 009_temporary_call_requests_columns.sql
-- Description: Ensure runtime columns exist on temporary_call_requests
-- ============================================================================

ALTER TABLE temporary_call_requests ADD COLUMN IF NOT EXISTS patient_name TEXT;
ALTER TABLE temporary_call_requests ADD COLUMN IF NOT EXISTS is_recall BOOLEAN DEFAULT false;
ALTER TABLE temporary_call_requests ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'counter_pc';
ALTER TABLE temporary_call_requests ADD COLUMN IF NOT EXISTS processing_started_at TIMESTAMPTZ;
ALTER TABLE temporary_call_requests ADD COLUMN IF NOT EXISTS processed_by TEXT;
ALTER TABLE temporary_call_requests ADD COLUMN IF NOT EXISTS error TEXT;

CREATE INDEX IF NOT EXISTS idx_temp_calls_pending ON temporary_call_requests (status, requested_at ASC) WHERE status = 'pending';
