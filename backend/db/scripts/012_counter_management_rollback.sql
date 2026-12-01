-- ============================================================================
-- Scoped, Data-Preserving Rollback Plan for Migration 012
-- ============================================================================
-- Description:
--   Provides a controlled, data-preserving rollback for Migration 012.
--   Unlike a naive "DROP INDEX" approach, this plan:
--   1. Validates whether records using newly expanded types exist.
--   2. Prevents constraint violation crashes during type restriction.
--   3. Evaluates index retention: protective uniqueness indexes that prevent
--      corruption are additive and backward-compatible with legacy applications.
--      They should be retained by default unless conflicting with specific schema requirements.
--
-- Execution:
--   psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 5433 -U qms_app -d hospital_qms_isolated_diag -f backend/db/migrations/012_counter_management_rollback.sql
-- ============================================================================

\echo '----------------------------------------------------------------------'
\echo 'PHASE 1: Inspecting records using extended counter types'
\echo '----------------------------------------------------------------------'

-- Inspect active records with types 'general' or 'multi_department'
SELECT id, counter_number, name, type, department_id, is_deleted
FROM counters
WHERE type IN ('general', 'multi_department');

\echo '----------------------------------------------------------------------'
\echo 'PHASE 2: Safe type mapping for legacy compatibility (if needed)'
\echo '----------------------------------------------------------------------'
-- If any active counters use 'general' or 'multi_department', ensure they have a
-- valid department_id before re-imposing a strict legacy CHECK constraint:
--
-- DO $$
-- BEGIN
--     -- Map any orphaned general counters to a designated fallback department
--     -- UPDATE counters SET type = 'department', department_id = '<fallback-uuid>'
--     -- WHERE type IN ('general', 'multi_department') AND department_id IS NULL;
--     
--     -- Map multi_department counters back to 'department'
--     -- UPDATE counters SET type = 'department' WHERE type = 'multi_department';
-- END $$;

\echo '----------------------------------------------------------------------'
\echo 'PHASE 3: Revert CHECK constraint (only after verifying type compatibility)'
\echo '----------------------------------------------------------------------'
-- ALTER TABLE counters DROP CONSTRAINT IF EXISTS counters_type_check;
-- ALTER TABLE counters 
--     ADD CONSTRAINT counters_type_check 
--     CHECK (type IN ('department', 'reception', 'special'));

\echo '----------------------------------------------------------------------'
\echo 'PHASE 4: Protective Index Assessment'
\echo '----------------------------------------------------------------------'
-- NOTE: idx_counters_dept_number_active, idx_counters_general_number_active,
-- and idx_users_active_counter_id are non-breaking additive indexes that protect
-- database integrity from concurrency collisions and duplicate operator assignments.
-- They SHOULD NOT be dropped by default.
--
-- If an administrative rollback explicitly requires removing them, execute:
-- DROP INDEX IF EXISTS idx_users_active_counter_id;
-- DROP INDEX IF EXISTS idx_counters_general_number_active;
-- DROP INDEX IF EXISTS idx_counters_dept_number_active;
\echo 'Protective indexes retained for operational data integrity.'
\echo 'Rollback inspection completed.'
