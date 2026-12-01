-- Per-user UI appearance preferences (Light / Dark / System).
-- Admin appearance is hospital-operator UI only (not patient displays).
-- Counter appearances are keyed by counter UUID under ui_preferences.counters.
-- Never trust a client-supplied user id; API resolves identity from JWT.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS ui_preferences JSONB NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN users.ui_preferences IS
  'Operator UI preferences. Shape: { "admin": "light|dark|system", "counters": { "<counterUuid>": "light|dark|system" } }. Default missing keys resolve to light.';
