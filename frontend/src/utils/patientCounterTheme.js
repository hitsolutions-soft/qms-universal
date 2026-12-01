/**
 * Applicant counter-screen palettes. Operator, admin, and waiting-display
 * themes do not use this module.
 */

const COUNTER_OVERRIDES = new Set(['light', 'dark', 'navy', 'teal']);

export const PATIENT_COUNTER_PRESETS = [
  { id: 'blue', label: 'Blue', swatch: '#2a62d6' },
  { id: 'green', label: 'Green', swatch: '#0f7a45' },
  { id: 'teal', label: 'Teal', swatch: '#042f2e' },
  { id: 'navy', label: 'Navy', swatch: '#071525' },
  { id: 'light', label: 'Light', swatch: '#f8fafc' },
  { id: 'dark', label: 'Dark', swatch: '#111827' }
];

const WHITE = { r: 255, g: 255, b: 255 };
const INK = { r: 15, g: 23, b: 42 };

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.round(n)));
}

export function normalizeHexColor(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const short = /^#([0-9a-f]{3})$/i.exec(raw);
  if (short) {
    const [r, g, b] = short[1].split('');
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  const full = /^#([0-9a-f]{6})$/i.exec(raw);
  return full ? `#${full[1].toLowerCase()}` : null;
}

function hexToRgb(hex) {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return null;
  const n = parseInt(normalized.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function rgbToHex(rgb) {
  const part = (n) => clampByte(n).toString(16).padStart(2, '0');
  return `#${part(rgb.r)}${part(rgb.g)}${part(rgb.b)}`;
}

function channel(c) {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance(rgb) {
  return (0.2126 * channel(rgb.r)) + (0.7152 * channel(rgb.g)) + (0.0722 * channel(rgb.b));
}

export function contrastRatio(hexA, hexB) {
  const a = typeof hexA === 'string' ? hexToRgb(hexA) : hexA;
  const b = typeof hexB === 'string' ? hexToRgb(hexB) : hexB;
  if (!a || !b) return 1;
  const l1 = luminance(a);
  const l2 = luminance(b);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function mix(rgb, target, amount) {
  return {
    r: clampByte(rgb.r + ((target.r - rgb.r) * amount)),
    g: clampByte(rgb.g + ((target.g - rgb.g) * amount)),
    b: clampByte(rgb.b + ((target.b - rgb.b) * amount))
  };
}

/**
 * Keep the brand hue and choose text that reaches WCAG AA (4.5:1).
 * Mid-tone colors are nudged toward black or white until that contrast holds.
 */
export function readableCustomPalette(hex) {
  let background = hexToRgb(hex);
  if (!background) return null;
  const requested = rgbToHex(background);
  let text = contrastRatio(background, WHITE) >= contrastRatio(background, INK) ? WHITE : INK;
  let steps = 0;
  while (contrastRatio(background, text) < 4.5 && steps < 24) {
    const toward = text === WHITE ? { r: 0, g: 0, b: 0 } : WHITE;
    background = mix(background, toward, 0.14);
    text = contrastRatio(background, WHITE) >= contrastRatio(background, INK) ? WHITE : INK;
    steps += 1;
  }
  const lightText = text === WHITE;
  const textColor = rgbToHex(text);
  const backgroundColor = rgbToHex(background);
  return {
    backgroundColor,
    textColor,
    adjusted: backgroundColor !== requested,
    requested,
    contrast: Number(contrastRatio(backgroundColor, textColor).toFixed(2)),
    cssVars: {
      '--cp-bg': backgroundColor,
      '--cp-org-text': textColor,
      '--cp-panel-bg': backgroundColor,
      '--cp-panel-border': lightText ? 'rgba(255,255,255,0.78)' : 'rgba(15,23,42,0.35)',
      '--cp-caption': textColor,
      '--cp-label': textColor,
      '--cp-ticket': textColor,
      '--cp-ticket-blink': lightText ? '#fff4b8' : '#075985',
      '--cp-btn-bg': lightText ? 'rgba(0,0,0,0.28)' : 'rgba(255,255,255,0.78)',
      '--cp-btn-text': textColor,
      '--cp-btn-border': lightText ? 'rgba(255,255,255,0.55)' : 'rgba(15,23,42,0.35)',
      '--cp-btn-hover': lightText ? 'rgba(0,0,0,0.45)' : 'rgba(255,255,255,0.92)',
      '--cp-focus': textColor,
      '--cp-retry-bg': lightText ? 'rgba(0,0,0,0.35)' : '#ffffff',
      '--cp-retry-text': textColor,
      '--cp-retry-border': lightText ? 'rgba(255,255,255,0.55)' : 'rgba(15,23,42,0.35)',
      '--cp-retry-hover': lightText ? 'rgba(0,0,0,0.5)' : '#f8fafc',
      '--cp-muted': lightText ? 'rgba(255,255,255,0.82)' : 'rgba(15,23,42,0.72)',
      colorScheme: lightText ? 'dark' : 'light'
    }
  };
}

export function normalizePatientCounterTheme(input) {
  if (input == null || input === '') return { preset: 'blue', customColor: null };
  const source = typeof input === 'string' ? { preset: input } : input;
  if (!source || typeof source !== 'object') return null;
  const preset = String(source.preset || source.theme || '').toLowerCase().trim();
  if (!['blue', 'green', 'teal', 'navy', 'light', 'dark', 'custom'].includes(preset)) return null;
  if (preset !== 'custom') return { preset, customColor: null };
  const customColor = normalizeHexColor(source.customColor || source.color || '');
  if (!customColor) return null;
  return { preset: 'custom', customColor };
}

export function readCounterThemeOverride(value) {
  const v = typeof value === 'string' ? value.toLowerCase().trim() : '';
  return COUNTER_OVERRIDES.has(v) ? v : null;
}

export function resolvePatientCounterAppearance(orgTheme, counterOverride) {
  const override = readCounterThemeOverride(counterOverride);
  if (override) {
    return {
      source: 'counter',
      preset: override,
      cssVars: null,
      signature: `counter:${override}`
    };
  }
  const theme = normalizePatientCounterTheme(orgTheme) || { preset: 'blue', customColor: null };
  if (theme.preset === 'custom') {
    const palette = readableCustomPalette(theme.customColor);
    return {
      source: 'organization',
      preset: 'custom',
      cssVars: palette.cssVars,
      backgroundColor: palette.backgroundColor,
      textColor: palette.textColor,
      contrast: palette.contrast,
      adjusted: palette.adjusted,
      signature: `custom:${palette.backgroundColor}:${palette.textColor}`
    };
  }
  return {
    source: 'organization',
    preset: theme.preset,
    cssVars: null,
    signature: `organization:${theme.preset}`
  };
}

export function patientThemeBindings(appearance) {
  return {
    'data-patient-theme': appearance.preset,
    'data-patient-theme-source': appearance.source,
    'data-qms-appearance': appearance.preset === 'blue' ? undefined : appearance.preset,
    style: appearance.cssVars || undefined
  };
}
