-- ============================================================================
-- Preflight Conflict Check for Migration 012: Counter Management Hardening
-- ============================================================================
-- Run this script BEFORE applying 012_counter_management_hardening.sql.
-- Execution Command:
--   psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 5433 -U qms_app -d hospital_qms_isolated_diag -f backend/db/migrations/012_preflight_conflict_check.sql
--
-- This script performs NON-DESTRUCTIVE inspection:
-- It DOES NOT modify, rename, delete, or unassign any records.
-- If any query returns rows, resolve the listed conflicts before proceeding.
-- ============================================================================

\echo '----------------------------------------------------------------------'
\echo '1. Checking for duplicate active counter numbers within each department'
\echo '----------------------------------------------------------------------'
SELECT 
    d.id AS department_id,
    d.name AS department_name,
    c.counter_number,
    COUNT(*) AS duplicate_count,
    array_agg(c.id) AS conflicting_counter_ids,
    array_agg(c.name) AS conflicting_counter_names
FROM counters c
JOIN departments d ON d.id = c.department_id
WHERE c.is_deleted = FALSE 
  AND c.department_id IS NOT NULL
GROUP BY d.id, d.name, c.counter_number
HAVING COUNT(*) > 1;

\echo '----------------------------------------------------------------------'
\echo '2. Checking for duplicate active general counters (no department)'
\echo '----------------------------------------------------------------------'
SELECT 
    c.counter_number,
    COUNT(*) AS duplicate_count,
    array_agg(c.id) AS conflicting_counter_ids,
    array_agg(c.name) AS conflicting_counter_names
FROM counters c
WHERE c.is_deleted = FALSE 
  AND c.department_id IS NULL
GROUP BY c.counter_number
HAVING COUNT(*) > 1;

\echo '----------------------------------------------------------------------'
\echo '3. Checking for multiple active users assigned to the same counter'
\echo '----------------------------------------------------------------------'
SELECT 
    c.id AS counter_id,
    c.counter_number,
    COALESCE(c.name, 'Counter ' || c.counter_number) AS counter_name,
    COUNT(u.id) AS active_operator_count,
    array_agg(u.id) AS conflicting_user_ids,
    array_agg(u.username) AS conflicting_usernames
FROM users u
JOIN counters c ON c.id = u.counter_id
WHERE u.is_deleted = FALSE 
  AND u.is_active = TRUE 
  AND u.counter_id IS NOT NULL
GROUP BY c.id, c.counter_number, c.name
HAVING COUNT(u.id) > 1;

\echo '----------------------------------------------------------------------'
\echo '4. Checking for counters with unsupported or unexpected types'
\echo '----------------------------------------------------------------------'
SELECT 
    c.id,
    c.counter_number,
    c.name,
    c.type AS current_type,
    c.is_deleted
FROM counters c
WHERE c.type NOT IN ('department', 'multi_department', 'general', 'reception', 'special');

\echo '----------------------------------------------------------------------'
\echo 'Preflight conflict check complete. If all result sets are empty (0 rows),'
\echo 'migration 012 can be applied safely with zero risk of constraint violation.'
\echo '----------------------------------------------------------------------'
