-- Organization-wide patient counter-screen theme.
-- Does not alter waiting-display, operator, or admin theme columns.

ALTER TABLE system_settings
  ADD COLUMN IF NOT EXISTS patient_counter_screen JSONB NOT NULL DEFAULT '{"preset":"blue","customColor":null}'::jsonb;
