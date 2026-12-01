-- Preserve every ticket; remember preview identity and result for safe retries.
CREATE TABLE IF NOT EXISTS qms_pending_clear_requests (
 id UUID PRIMARY KEY,
 admin_id UUID NOT NULL,
 selection JSONB NOT NULL,
 ticket_ids UUID[] NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '10 minutes',
 completed_at TIMESTAMPTZ,
 result JSONB
);
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS queue_closed_at TIMESTAMPTZ;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS queue_close_reason TEXT;
