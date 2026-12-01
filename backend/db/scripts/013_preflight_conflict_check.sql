-- Preflight conflict check for Department Management normalized uniqueness
-- Run before applying migration 013_department_normalized_unique_constraints.sql
-- Exit code 0 if safe, non-zero if duplicates detected.

DO $$
DECLARE
    v_dup_names TEXT;
    v_dup_codes TEXT;
    v_dup_prefixes TEXT;
BEGIN
    SELECT string_agg(norm_name || ' (IDs: ' || id_list || ')', '; ') INTO v_dup_names
    FROM (
        SELECT LOWER(TRIM(name)) AS norm_name, string_agg(id::text, ', ') AS id_list
        FROM departments
        GROUP BY LOWER(TRIM(name))
        HAVING COUNT(*) > 1
    ) sub;

    IF v_dup_names IS NOT NULL THEN
        RAISE EXCEPTION 'PREFLIGHT CONFLICT DETECTED: Duplicate department names: [%]', v_dup_names;
    END IF;

    SELECT string_agg(norm_code || ' (IDs: ' || id_list || ')', '; ') INTO v_dup_codes
    FROM (
        SELECT LOWER(TRIM(code)) AS norm_code, string_agg(id::text, ', ') AS id_list
        FROM departments
        GROUP BY LOWER(TRIM(code))
        HAVING COUNT(*) > 1
    ) sub;

    IF v_dup_codes IS NOT NULL THEN
        RAISE EXCEPTION 'PREFLIGHT CONFLICT DETECTED: Duplicate department codes: [%]', v_dup_codes;
    END IF;

    SELECT string_agg(norm_prefix || ' (IDs: ' || id_list || ')', '; ') INTO v_dup_prefixes
    FROM (
        SELECT UPPER(TRIM(prefix)) AS norm_prefix, string_agg(id::text, ', ') AS id_list
        FROM departments
        GROUP BY UPPER(TRIM(prefix))
        HAVING COUNT(*) > 1
    ) sub;

    IF v_dup_prefixes IS NOT NULL THEN
        RAISE EXCEPTION 'PREFLIGHT CONFLICT DETECTED: Duplicate ticket prefixes: [%]', v_dup_prefixes;
    END IF;

    RAISE NOTICE 'Preflight check passed: No normalized department conflicts found.';
END $$;
