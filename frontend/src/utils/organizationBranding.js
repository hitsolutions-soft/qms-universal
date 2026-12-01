import { getBaseUrl } from './getBaseUrl';

const DEFAULT_ORG_NAME = 'Queue Management System';

/**
 * Resolve the configured organization display name from settings.
 * Falls back to a neutral product name when unset.
 */
export function resolveOrganizationName(settings) {
  const candidates = [
    settings?.hospitalName,
    settings?.hospital_name,
    settings?.organizationName,
    settings?.organization_name
  ];
  for (const candidate of candidates) {
    const text = candidate != null ? String(candidate).trim() : '';
    if (text) return text;
  }
  return DEFAULT_ORG_NAME;
}

/**
 * Build an absolute URL for the uploaded organization logo.
 * Returns '' when no logo is configured.
 */
export function resolveOrganizationLogo(raw, baseUrlOverride) {
  const value = raw != null ? String(raw).trim() : '';
  if (!value) return '';
  if (/^(data:|blob:|https?:)/i.test(value)) return value;

  let base = baseUrlOverride != null ? String(baseUrlOverride) : String(getBaseUrl() || '');
  if (!base && typeof window !== 'undefined') {
    base = `${window.location.protocol}//${window.location.host}`;
  }
  base = base.replace(/\/$/, '');
  return `${base}${value.startsWith('/') ? '' : '/'}${value}`;
}

/**
 * Pick the raw logo path/url from settings (relative upload path or absolute URL).
 */
export function pickOrganizationLogoRaw(settings) {
  const candidates = [
    settings?.hospitalLogo,
    settings?.hospital_logo,
    settings?.organizationLogo,
    settings?.organization_logo,
    settings?.dispenserSettings?.hospitalLogo
  ];
  for (const candidate of candidates) {
    const text = candidate != null ? String(candidate).trim() : '';
    if (text) return text;
  }
  return '';
}

export { DEFAULT_ORG_NAME };
