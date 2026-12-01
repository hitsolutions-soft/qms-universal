-- ============================================================================
-- Local Migration: 006_idempotency.sql
-- Description: Idempotency support verification (safe no-op if already present)
-- Adapted from Supabase migration 20260914000001_ticket_issuance_idempotency.sql
-- ============================================================================

ALTER TABLE tickets ADD COLUMN IF NOT EXISTS request_id UUID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_request_id 
ON tickets (request_id) 
WHERE request_id IS NOT NULL;
