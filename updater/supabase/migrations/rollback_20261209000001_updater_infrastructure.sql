-- Non-destructive rollback for M2 updater infrastructure tables (local/staging only).
-- Never removes production storage objects without manual verification.

BEGIN;

DROP TABLE IF EXISTS public.updater_status_reports;
DROP TABLE IF EXISTS public.updater_authorization_grants;
DROP TABLE IF EXISTS public.updater_releases;
DROP TABLE IF EXISTS public.updater_installations;
DROP TABLE IF EXISTS public.updater_publishers;

DROP POLICY IF EXISTS "deny_public_read_qms_universal_releases" ON storage.objects;
DROP POLICY IF EXISTS "deny_public_write_qms_universal_releases" ON storage.objects;

COMMIT;
