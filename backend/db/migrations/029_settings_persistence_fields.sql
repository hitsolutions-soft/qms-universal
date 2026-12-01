-- ============================================================================
-- Migration 029: Persist Settings fields that the UI already edits
-- - counter_screen / individual_waiting / voice_settings JSON blobs
-- - hospital_tagline + timezone for Organization & General
-- - Priority score trigger honors system_settings.priority_rules order
-- ============================================================================

ALTER TABLE system_settings
  ADD COLUMN IF NOT EXISTS hospital_tagline TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'Asia/Karachi',
  ADD COLUMN IF NOT EXISTS counter_screen JSONB NOT NULL DEFAULT '{
    "backgroundColor": "#f8f9fa",
    "textColor": "#333333",
    "soundAlerts": true,
    "showActivityLog": true,
    "queueLimit": 8
  }'::jsonb,
  ADD COLUMN IF NOT EXISTS individual_waiting JSONB NOT NULL DEFAULT '{
    "backgroundColor": "#1a5276",
    "textColor": "#ffffff",
    "backgroundImage": "",
    "queueSize": 8,
    "showTime": true
  }'::jsonb,
  ADD COLUMN IF NOT EXISTS voice_settings JSONB NOT NULL DEFAULT '{
    "volume": 1.0,
    "rate": 0.85,
    "pitch": 1.1,
    "language": "english",
    "autoPlay": true,
    "chimeType": "bell"
  }'::jsonb;

-- Recalculate priority_score from the configured calling hierarchy order.
-- Earlier entries in priority_rules receive higher scores (call first).
CREATE OR REPLACE FUNCTION trigger_calculate_priority_score()
RETURNS TRIGGER AS $$
DECLARE
  rules TEXT;
  parts TEXT[];
  idx INT;
  part_count INT;
BEGIN
  SELECT priority_rules INTO rules FROM system_settings LIMIT 1;
  parts := string_to_array(
    lower(trim(BOTH FROM COALESCE(NULLIF(trim(rules), ''), 'emergency,priority,senior,child,normal'))),
    ','
  );
  part_count := COALESCE(array_length(parts, 1), 0);
  idx := array_position(parts, lower(trim(BOTH FROM COALESCE(NEW.priority, 'normal'))));

  IF idx IS NULL OR part_count = 0 THEN
    -- Unknown priority falls to the bottom of the hierarchy
    NEW.priority_score := 10;
  ELSE
    -- First in list => 100; each later tier drops by ~18 (keeps normal-ish floors)
    NEW.priority_score := GREATEST(10, 100 - ((idx - 1) * GREATEST(15, FLOOR(90.0 / GREATEST(part_count, 1))::INT)));
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_tickets_priority_score ON tickets;
CREATE TRIGGER trg_tickets_priority_score
    BEFORE INSERT OR UPDATE OF priority ON tickets
    FOR EACH ROW EXECUTE FUNCTION trigger_calculate_priority_score();
