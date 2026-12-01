/**
 * Organization-wide patient counter-screen theme.
 * Separate from operator/admin appearance and from waiting-display colorTheme.
 * Presets: blue, green, teal, navy, light, dark. Custom is a #RRGGBB brand color.
 */

const PRESETS = new Set(['blue', 'green', 'teal', 'navy', 'light', 'dark', 'custom']);

function normalizeHexColor(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const short = /^#([0-9a-f]{3})$/i.exec(raw);
  if (short) {
    const [r, g, b] = short[1].split('');
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  const full = /^#([0-9a-f]{6})$/i.exec(raw);
  if (full) return `#${full[1].toLowerCase()}`;
  return null;
}

function normalizePatientCounterTheme(input) {
  if (input == null || input === '') {
    return { preset: 'blue', customColor: null };
  }
  const source = typeof input === 'string' ? { preset: input } : input;
  if (!source || typeof source !== 'object') {
    const error = new Error('Choose Blue, Green, Teal, Navy, Light, Dark, or a custom brand color.');
    error.status = 400;
    throw error;
  }
  const preset = String(source.preset || source.theme || '').toLowerCase().trim();
  if (!PRESETS.has(preset)) {
    const error = new Error('Choose Blue, Green, Teal, Navy, Light, Dark, or a custom brand color.');
    error.status = 400;
    throw error;
  }
  if (preset !== 'custom') {
    return { preset, customColor: null };
  }
  const customColor = normalizeHexColor(source.customColor || source.color || '');
  if (!customColor) {
    const error = new Error('Custom brand color must be a hex color such as #1B4F8A.');
    error.status = 400;
    throw error;
  }
  return { preset: 'custom', customColor };
}

module.exports = {
  PRESETS,
  normalizeHexColor,
  normalizePatientCounterTheme
};
