-- ============================================================================
-- Preflight Conflict Check for Migration 019: Counter Number Soft-Delete Uniqueness
-- ============================================================================
-- Run this script BEFORE applying 019_counter_number_soft_delete_unique.sql.
-- NON-DESTRUCTIVE: does not modify, rename, delete, or unassign any records.
-- If any query returns rows, resolve the listed conflicts manually before migrating.
-- ============================================================================

\echo '----------------------------------------------------------------------'
\echo '1. Duplicate ACTIVE counter numbers within each department'
\echo '----------------------------------------------------------------------'
SELECT
    d.id AS department_id,
    d.name AS department_name,
    c.counter_number,
    COUNT(*) AS duplicate_count,
    array_agg(c.id) AS conflicting_counter_ids,
    array_agg(c.name) AS conflicting_counter_names,
    array_agg(c.enabled) AS enabled_flags,
    array_agg(c.status) AS statuses
FROM counters c
JOIN departments d ON d.id = c.department_id
WHERE c.is_deleted = FALSE
  AND c.department_id IS NOT NULL
GROUP BY d.id, d.name, c.counter_number
HAVING COUNT(*) > 1;

\echo '----------------------------------------------------------------------'
\echo '2. Duplicate ACTIVE general counters (department_id IS NULL)'
\echo '----------------------------------------------------------------------'
SELECT
    c.counter_number,
    COUNT(*) AS duplicate_count,
    array_agg(c.id) AS conflicting_counter_ids,
    array_agg(c.name) AS conflicting_counter_names,
    array_agg(c.enabled) AS enabled_flags,
    array_agg(c.status) AS statuses
FROM counters c
WHERE c.is_deleted = FALSE
  AND c.department_id IS NULL
GROUP BY c.counter_number
HAVING COUNT(*) > 1;

\echo '----------------------------------------------------------------------'
\echo 'Preflight complete. Empty result sets mean migration 019 is safe to apply.'
\echo 'Disabled/paused counters still count as ACTIVE for uniqueness (is_deleted=FALSE).'
\echo '----------------------------------------------------------------------'
