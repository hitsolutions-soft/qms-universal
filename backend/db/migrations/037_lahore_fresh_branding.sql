-- Brand only a new, unconfigured Lahore installation.
-- Never relabel an existing branch that already has users/tickets or completed setup.
-- Leaves historical 034_peshawar_fresh_branding.sql intact (applied before this on copied trees).

UPDATE system_settings s
SET hospital_name = 'IBCC Lahore Branch',
    auto_call = FALSE,
    updated_at = NOW()
WHERE s.is_setup_complete = FALSE
  AND s.hospital_name IN ('Hospital Name', 'IBCC Peshawar Branch')
  AND NOT EXISTS (SELECT 1 FROM users)
  AND NOT EXISTS (SELECT 1 FROM tickets);

UPDATE hospitals h
SET name = 'IBCC Lahore Branch',
    code = 'IBCC-LAHORE'
WHERE h.name IN ('Hospital Name', 'IBCC Peshawar Branch')
  AND h.code IN ('HOSP-MAIN', 'IBCC-PESHAWAR')
  AND EXISTS (
    SELECT 1
    FROM system_settings s
    WHERE s.hospital_id = h.id
      AND s.hospital_name = 'IBCC Lahore Branch'
      AND s.is_setup_complete = FALSE
  )
  AND NOT EXISTS (SELECT 1 FROM users)
  AND NOT EXISTS (SELECT 1 FROM tickets);
