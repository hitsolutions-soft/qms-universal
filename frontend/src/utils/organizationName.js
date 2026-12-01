const PLACEHOLDER_ORGANIZATION_NAMES = new Set([
  'Hospital Name',
  'Organization Name',
  'Razi Hospital',
  'Alkhidmat Raazi Hospital',
  'ALKHIDMAT RAAZI HOSPITAL',
  'Queue Management System',
]);

const SEEDED_ORGANIZATION_NAMES = new Set([
  'IBCC Lahore Branch',
  'IBCC Lahore Test Site',
  'IBCC Peshawar Branch',
]);

export function organizationNameNeedsPrompt(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return true;
  return PLACEHOLDER_ORGANIZATION_NAMES.has(trimmed) || SEEDED_ORGANIZATION_NAMES.has(trimmed);
}

export { PLACEHOLDER_ORGANIZATION_NAMES, SEEDED_ORGANIZATION_NAMES };
