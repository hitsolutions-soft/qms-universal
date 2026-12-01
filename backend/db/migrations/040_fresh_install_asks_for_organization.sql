-- A fresh install must ask for the organization name.
-- Earlier branding migrations label an empty site "IBCC Peshawar Branch"
-- or "IBCC Lahore Branch" before anyone completes setup. Restore the
-- placeholder the setup screen treats as empty.
-- Completed sites, and any site that already has users or tickets, stay as they are.

UPDATE system_settings s
SET hospital_name = 'Hospital Name',
    updated_at = NOW()
WHERE s.is_setup_complete = FALSE
  AND s.hospital_name IN (
    'IBCC Lahore Branch',
    'IBCC Lahore Test Site',
    'IBCC Peshawar Branch'
  )
  AND NOT EXISTS (SELECT 1 FROM users)
  AND NOT EXISTS (SELECT 1 FROM tickets);

UPDATE hospitals h
SET name = 'Hospital Name',
    updated_at = NOW()
WHERE h.name IN (
    'IBCC Lahore Branch',
    'IBCC Lahore Test Site',
    'IBCC Peshawar Branch'
  )
  AND EXISTS (
    SELECT 1
    FROM system_settings s
    WHERE s.hospital_id = h.id
      AND s.is_setup_complete = FALSE
      AND s.hospital_name = 'Hospital Name'
  )
  AND NOT EXISTS (SELECT 1 FROM users)
  AND NOT EXISTS (SELECT 1 FROM tickets);
