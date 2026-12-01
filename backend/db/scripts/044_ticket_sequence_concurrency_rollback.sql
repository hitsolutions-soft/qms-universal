-- ============================================================================
-- Rollback Script: 044_ticket_sequence_concurrency_rollback.sql
-- Description: Revert migration 044 (drop constraints and indexes)
-- ============================================================================

ALTER TABLE departments DROP CONSTRAINT IF EXISTS departments_current_sequence_nonnegative;
ALTER TABLE departments DROP CONSTRAINT IF EXISTS departments_sequence_date_check;
DROP INDEX IF EXISTS idx_qms_sequence_reset_state_reset_at;
DROP INDEX IF EXISTS idx_tickets_dept_generated;
