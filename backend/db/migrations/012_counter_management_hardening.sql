-- ============================================================================
-- Local Migration: 012_counter_management_hardening.sql
-- Description: Counter uniqueness, operator assignment exclusivity, and type constraints
-- ============================================================================

-- 1. Unique index on counters by department and counter_number (active counters only)
CREATE UNIQUE INDEX IF NOT EXISTS idx_counters_dept_number_active 
    ON counters (department_id, counter_number) 
    WHERE is_deleted = FALSE AND department_id IS NOT NULL;

-- 2. Unique index on general counters (no department assigned)
CREATE UNIQUE INDEX IF NOT EXISTS idx_counters_general_number_active 
    ON counters (counter_number) 
    WHERE is_deleted = FALSE AND department_id IS NULL;

-- 3. Extend type check constraint to accommodate all supported functional types
ALTER TABLE counters DROP CONSTRAINT IF EXISTS counters_type_check;
ALTER TABLE counters 
    ADD CONSTRAINT counters_type_check 
    CHECK (type IN ('department', 'multi_department', 'general', 'reception', 'special'));

-- 4. Unique operator claim per counter desk (prevent two active operator accounts claiming same counter)
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_active_counter_id 
    ON users (counter_id) 
    WHERE is_deleted = FALSE AND is_active = TRUE AND counter_id IS NOT NULL;
