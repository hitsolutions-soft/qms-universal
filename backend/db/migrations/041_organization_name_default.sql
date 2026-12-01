-- Fresh, unconfigured sites display "Organization Name" instead of "Hospital Name".
-- Column names stay hospital_name / hospitals.name.
-- A completed site, or any site that already has users or tickets, is left unchanged.

ALTER TABLE system_settings ALTER COLUMN hospital_name SET DEFAULT 'Organization Name';
ALTER TABLE hospitals ALTER COLUMN name SET DEFAULT 'Organization Name';

UPDATE system_settings s
SET hospital_name = 'Organization Name',
    updated_at = NOW()
WHERE s.is_setup_complete = FALSE
  AND s.hospital_name = 'Hospital Name'
  AND NOT EXISTS (SELECT 1 FROM users)
  AND NOT EXISTS (SELECT 1 FROM tickets);

UPDATE hospitals h
SET name = 'Organization Name',
    updated_at = NOW()
WHERE h.name = 'Hospital Name'
  AND EXISTS (
    SELECT 1
    FROM system_settings s
    WHERE s.hospital_id = h.id
      AND s.is_setup_complete = FALSE
      AND s.hospital_name = 'Organization Name'
  )
  AND NOT EXISTS (SELECT 1 FROM users)
  AND NOT EXISTS (SELECT 1 FROM tickets);
