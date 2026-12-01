-- Rollback script for 013_department_normalized_unique_constraints.sql
-- Removes unique normalized indexes and removes migration record from schema_migrations

BEGIN;

DROP INDEX IF EXISTS uq_departments_name_lower;
DROP INDEX IF EXISTS uq_departments_code_lower;
DROP INDEX IF EXISTS uq_departments_prefix_upper;

DELETE FROM schema_migrations WHERE filename = '013_department_normalized_unique_constraints.sql';

COMMIT;
