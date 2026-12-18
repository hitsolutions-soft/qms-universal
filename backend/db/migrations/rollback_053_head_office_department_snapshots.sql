-- ============================================================================
-- Rollback Migration: rollback_053_head_office_department_snapshots.sql
-- ============================================================================

DROP INDEX IF EXISTS idx_ho_dept_snapshots_branch_inst;
DROP TABLE IF EXISTS head_office_department_snapshots;
