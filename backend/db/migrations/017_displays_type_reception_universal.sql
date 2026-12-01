-- ============================================================================
-- Local Migration: 017_displays_type_reception_universal.sql
-- Description: Align displays.type CHECK with product-supported display kinds.
-- Intended types (UI + routes): waiting, universal, department, counter, central, reception.
-- Does NOT edit prior applied migrations; forward-only constraint replacement.
-- ============================================================================

ALTER TABLE displays DROP CONSTRAINT IF EXISTS displays_type_check;

ALTER TABLE displays
  ADD CONSTRAINT displays_type_check
  CHECK (type IN (
    'waiting',
    'universal',
    'department',
    'counter',
    'central',
    'reception'
  ));
