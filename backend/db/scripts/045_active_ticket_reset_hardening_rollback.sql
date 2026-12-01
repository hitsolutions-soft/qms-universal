-- ============================================================================
-- Rollback: 045_active_ticket_reset_hardening_rollback.sql
-- Milestone: M2.3-H — Active Ticket Protection & Sequence Reset Policy Hardening
-- Description:
--   Reverts migration 045 by dropping trigger and trigger function.
-- ============================================================================

DROP TRIGGER IF EXISTS trg_prevent_sequence_reset_on_active_tickets ON departments;
DROP FUNCTION IF EXISTS fn_check_sequence_reset_active_tickets();
