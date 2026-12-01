/**
 * Public screen color themes. Separate from counter-operator preferences
 * (light / dark / system) and from organization brand colors in system settings.
 */
const DISPLAY_THEMES = new Set(['light', 'dark', 'navy', 'teal']);
const ADMIN_THEMES = new Set(['light', 'dark', 'navy', 'teal', 'system']);
const COUNTER_OPERATOR_THEMES = new Set(['light', 'dark', 'system']);

function canonicalDisplayTheme(value) {
  const v = typeof value === 'string' ? value.toLowerCase().trim() : '';
  if (DISPLAY_THEMES.has(v)) return v;
  if (v === 'default' || v === 'blue') return 'navy';
  return null;
}

module.exports = {
  DISPLAY_THEMES,
  ADMIN_THEMES,
  COUNTER_OPERATOR_THEMES,
  canonicalDisplayTheme
};
