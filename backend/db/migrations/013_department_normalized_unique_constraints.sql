BEGIN;

-- ============================================================================
-- Migration: 013_department_normalized_unique_constraints.sql
-- Description: Normalized uniqueness constraints for Department Management.
-- Forward-compatible reconciled migration from supabase/migrations.
--
-- ARCHITECTURAL REQUIREMENTS:
-- 1. Pre-migration duplicate detection:
--    Verifies that no duplicates exist on LOWER(TRIM(name)), LOWER(TRIM(code)),
--    or UPPER(TRIM(prefix)). If any collision is found, the migration fails
--    with an explicit, actionable exception listing conflicting values and IDs.
-- 2. Non-destructive safety rule:
--    Never automatically rename, merge, or delete conflicting departments.
--    Any collisions require human administrative review and remediation.
-- 3. Database-level race protection:
--    Enforces unique functional indexes so concurrent transactions cannot commit
--    conflicting codes, prefixes, or names regardless of application pre-check timing.
-- ============================================================================

DO $$
DECLARE
    v_dup_names TEXT;
    v_dup_codes TEXT;
    v_dup_prefixes TEXT;
BEGIN
    -- 1. Detect duplicate normalized department names
    SELECT string_agg(norm_name || ' (IDs: ' || id_list || ')', '; ') INTO v_dup_names
    FROM (
        SELECT LOWER(TRIM(name)) AS norm_name, string_agg(id::text, ', ') AS id_list
        FROM departments
        GROUP BY LOWER(TRIM(name))
        HAVING COUNT(*) > 1
    ) sub;

    IF v_dup_names IS NOT NULL THEN
        RAISE EXCEPTION 'Pre-migration duplicate detection failed: Duplicate department names detected: [%]. Conflicting departments must NOT be automatically renamed, merged, or deleted. Please resolve these conflicts manually before applying this migration.', v_dup_names
        USING ERRCODE = '23505';
    END IF;

    -- 2. Detect duplicate normalized department codes
    SELECT string_agg(norm_code || ' (IDs: ' || id_list || ')', '; ') INTO v_dup_codes
    FROM (
        SELECT LOWER(TRIM(code)) AS norm_code, string_agg(id::text, ', ') AS id_list
        FROM departments
        GROUP BY LOWER(TRIM(code))
        HAVING COUNT(*) > 1
    ) sub;

    IF v_dup_codes IS NOT NULL THEN
        RAISE EXCEPTION 'Pre-migration duplicate detection failed: Duplicate department codes detected: [%]. Conflicting departments must NOT be automatically renamed, merged, or deleted. Please resolve these conflicts manually before applying this migration.', v_dup_codes
        USING ERRCODE = '23505';
    END IF;

    -- 3. Detect duplicate normalized ticket prefixes
    SELECT string_agg(norm_prefix || ' (IDs: ' || id_list || ')', '; ') INTO v_dup_prefixes
    FROM (
        SELECT UPPER(TRIM(prefix)) AS norm_prefix, string_agg(id::text, ', ') AS id_list
        FROM departments
        GROUP BY UPPER(TRIM(prefix))
        HAVING COUNT(*) > 1
    ) sub;

    IF v_dup_prefixes IS NOT NULL THEN
        RAISE EXCEPTION 'Pre-migration duplicate detection failed: Duplicate ticket prefixes detected: [%]. Conflicting departments must NOT be automatically renamed, merged, or deleted. Please resolve these conflicts manually before applying this migration.', v_dup_prefixes
        USING ERRCODE = '23505';
    END IF;
END $$;

-- Enforce case-insensitive and whitespace-normalized uniqueness
CREATE UNIQUE INDEX IF NOT EXISTS uq_departments_name_lower 
ON departments (LOWER(TRIM(name)));

CREATE UNIQUE INDEX IF NOT EXISTS uq_departments_code_lower 
ON departments (LOWER(TRIM(code)));

CREATE UNIQUE INDEX IF NOT EXISTS uq_departments_prefix_upper 
ON departments (UPPER(TRIM(prefix)));

COMMIT;
