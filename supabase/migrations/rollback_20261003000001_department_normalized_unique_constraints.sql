BEGIN;

-- ============================================================================
-- Rollback Migration: rollback_20261003000001_department_normalized_unique_constraints.sql
-- Description: Safely drops normalized uniqueness functional indexes on departments.
-- ============================================================================

DROP INDEX IF EXISTS uq_departments_name_lower;
DROP INDEX IF EXISTS uq_departments_code_lower;
DROP INDEX IF EXISTS uq_departments_prefix_upper;

COMMIT;
