# Cloud-replica-only SQL (Supabase)

These scripts target the **remote Peshawar Supabase replica only** (`public.users`).

## Hard rules

- Do **not** place these files under `backend/db/migrations/`.
- Do **not** run them against local PostgreSQL (`5434` Peshawar or `5433` Branch 1).
- Do **not** auto-apply via `npm run peshawar:supabase:migrate` (that tool only reads `backend/db/migrations`).
- Local `users.password` must remain `NOT NULL` — hospital authentication stays on local PG.
- Scripts include loopback / local-port refuse guards; still verify `current_database()` / host before apply.

## Order of operations (authorized only)

1. Keep cloud sync paused (`QMS_DISABLE_CLOUD_SYNC=1` in both runtime files).
2. Apply `001_users_password_nullable_cloud_replica.sql` (schema soften only).
3. Verify `public.users.password` → `is_nullable = YES`.
4. Apply `002_users_password_null_cleanup_cloud_replica.sql` (sets existing passwords to NULL).
5. Verify residue count = 0 for `users.password`.
6. Do **not** re-enable sync until payload redaction + residue checks are signed off.

## Rollback

See `001_users_password_nullable_cloud_replica_ROLLBACK.sql`.  
Restoring `NOT NULL` after cleanup is blocked while any password is NULL (by design).

## Authorization

Execute only after written authorization. Cloud sync must stay paused until schema + cleanup are complete.
