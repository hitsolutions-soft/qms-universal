-- Brand only a new, unconfigured installation. Never relabel an existing branch.
UPDATE system_settings s SET hospital_name='IBCC Peshawar Branch', auto_call=FALSE, updated_at=NOW()
WHERE s.is_setup_complete=FALSE AND s.hospital_name='Hospital Name'
AND NOT EXISTS(SELECT 1 FROM users) AND NOT EXISTS(SELECT 1 FROM tickets);
UPDATE hospitals h SET name='IBCC Peshawar Branch', code='IBCC-PESHAWAR'
WHERE h.name='Hospital Name' AND h.code='HOSP-MAIN'
AND EXISTS(SELECT 1 FROM system_settings s WHERE s.hospital_id=h.id AND s.hospital_name='IBCC Peshawar Branch' AND s.is_setup_complete=FALSE)
AND NOT EXISTS(SELECT 1 FROM users) AND NOT EXISTS(SELECT 1 FROM tickets);
