-- ============================================================================
-- Local Migration: 019_counter_number_soft_delete_unique.sql
-- Description: Enforce counter-number uniqueness among non-deleted counters only
--              (department-scoped for department desks; general-scoped when
--              department_id IS NULL). Soft-deleted numbers may be registered again.
--
-- Additive / idempotent: uses CREATE UNIQUE INDEX IF NOT EXISTS (same indexes as
-- migration 012). Does not modify or delete existing rows.
--
-- BEFORE applying: run backend/db/scripts/019_preflight_counter_number_conflicts.sql
-- and resolve any reported active duplicates manually. Never auto-delete records.
-- ============================================================================

-- Active counters with a department: unique (department_id, counter_number)
CREATE UNIQUE INDEX IF NOT EXISTS idx_counters_dept_number_active
    ON counters (department_id, counter_number)
    WHERE is_deleted = FALSE AND department_id IS NOT NULL;

-- Active general counters (no department): unique counter_number within that scope
CREATE UNIQUE INDEX IF NOT EXISTS idx_counters_general_number_active
    ON counters (counter_number)
    WHERE is_deleted = FALSE AND department_id IS NULL;
