-- Forward-only reaffirmation of displays.type.
-- Migrations 011 and 017 already intend these values, but a database that
-- applied an older copy of those files does not re-run them. Fresh installs
-- and upgrades both receive the full set, including universal and reception.

ALTER TABLE displays DROP CONSTRAINT IF EXISTS displays_type_check;

ALTER TABLE displays
  ADD CONSTRAINT displays_type_check
  CHECK (type IN (
    'waiting',
    'universal',
    'department',
    'counter',
    'central',
    'reception'
  ));
