'use strict';

/**
 * ============================================================================
 * Feedback Kiosk Visitor-Safe Department Mapper
 * ============================================================================
 *
 * Ensures visitor-facing feedback screens ONLY receive real, active, visible
 * departments with clean human-readable labels — never raw database UUIDs,
 * synthetic concurrency test fixtures (e.g. ZZ_CONCURRENCY_*), or hidden
 * internal records (displaySettings.showInDispenser === false).
 * ============================================================================
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const INTERNAL_NAME_PATTERNS = [
  /^ZZ_/i,
  /^(?:TEST|FIXTURE|CONCURRENCY|STRESS|SYNTHETIC|SMOKE|TMP|TEMP|SEED_TEST|DEBUG|INTERNAL)_/i,
  /_CONCURRENCY_/i,
  /_SEQ_RESET_/i,
  /_FIXTURE_/i,
  // Machine-generated uppercase/underscore tokens with 10+ digit epoch timestamps or hex suffixes
  /^[A-Z0-9]+(?:_[A-Z0-9]+)*_\d{10,}(?:_[0-9a-f]{4,})?$/i
];

/**
 * Returns true if a department label looks like an internal DB identifier,
 * UUID, or synthetic concurrency/test fixture key.
 */
function isInternalDepartmentIdentifier(value) {
  if (typeof value !== 'string') return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (UUID_RE.test(trimmed)) return true;
  return INTERNAL_NAME_PATTERNS.some((re) => re.test(trimmed));
}

/**
 * Returns true if a short department code is clean and human-readable
 * (e.g. OPD, CARD, LAB, ENT) rather than a random synthetic fixture token.
 */
function isCleanDisplayCode(code) {
  if (typeof code !== 'string') return false;
  const trimmed = code.trim();
  if (!trimmed || trimmed.length > 10) return false;
  if (UUID_RE.test(trimmed)) return false;
  if (/^C[0-9A-Z]{5}$/.test(trimmed) && /\d/.test(trimmed)) {
    // Generated base36 concurrency fixture codes like C1EX3H / CBEI86
    return false;
  }
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,9}$/.test(trimmed);
}

function normalizeDisplayText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

function extractDepartmentLabels(dept, cleanName) {
  const ds = dept?.displaySettings || dept?.display_settings || {};
  const rawLabels = ds.labels && typeof ds.labels === 'object' ? ds.labels : {};
  const enCandidate = normalizeDisplayText(rawLabels.en || ds.displayName || ds.label || cleanName);
  const urCandidate = normalizeDisplayText(rawLabels.ur || ds.nameUr || ds.name_ur || dept?.nameUr || dept?.name_ur || '');

  const labels = {
    en: !isInternalDepartmentIdentifier(enCandidate) ? enCandidate : cleanName
  };
  if (urCandidate && !isInternalDepartmentIdentifier(urCandidate)) {
    labels.ur = urCandidate;
  }
  return labels;
}

/**
 * Map raw DB department rows into clean visitor-facing department DTOs.
 *
 * @param {Array<Object>} rawDepartments - Rows from dal.getDepartments({ active: true })
 * @param {Object} [options]
 * @param {Array<string|Object>} [options.allowedDepartments] - Optional dispenser.departments whitelist (preserves configured order)
 * @param {Array<Object>} [options.services] - Optional active services list for serviceCount calculation
 * @returns {Array<Object>}
 */
function mapVisitorDepartments(rawDepartments = [], { allowedDepartments = null, services = [] } = {}) {
  const list = Array.isArray(rawDepartments) ? rawDepartments : [];
  if (list.length === 0) return [];

  // Build lookup map of active, visible, non-internal departments
  const serviceCountByDept = new Map();
  for (const svc of Array.isArray(services) ? services : []) {
    const dId = String(svc.departmentId || svc.department_id || '');
    if (dId) {
      serviceCountByDept.set(dId, (serviceCountByDept.get(dId) || 0) + 1);
    }
  }

  const sanitizedById = new Map();
  const orderedNatural = [];

  for (const d of list) {
    if (!d || d.active === false) continue;
    const id = String(d.id || d._id || '').trim();
    if (!id) continue;

    const ds = d.displaySettings || d.display_settings || {};
    if (ds.showInDispenser === false) continue;

    const rawName = normalizeDisplayText(ds.displayName || ds.label || d.name || '');
    if (isInternalDepartmentIdentifier(rawName)) continue;

    const labels = extractDepartmentLabels(d, rawName);
    const accentColor = typeof ds.backgroundColor === 'string' && HEX_COLOR_RE.test(ds.backgroundColor.trim())
      ? ds.backgroundColor.trim()
      : null;

    const dto = {
      id,
      name: labels.en,
      displayName: labels.en,
      labels,
      code: isCleanDisplayCode(d.code) ? String(d.code).trim() : null,
      prefix: typeof d.prefix === 'string' && /^[A-Za-z0-9]{1,4}$/.test(d.prefix.trim()) ? d.prefix.trim().toUpperCase() : null,
      accentColor,
      serviceCount: serviceCountByDept.get(id) || 0
    };

    sanitizedById.set(id, dto);
    orderedNatural.push(dto);
  }

  // If the kiosk has explicit assigned departments, preserve their configured order
  if (Array.isArray(allowedDepartments) && allowedDepartments.length > 0) {
    const orderedAllowed = [];
    const seen = new Set();
    for (const item of allowedDepartments) {
      const targetId = String(
        typeof item === 'object' && item !== null ? (item.id || item._id || '') : (item || '')
      ).trim();
      if (!targetId || seen.has(targetId)) continue;
      const match = sanitizedById.get(targetId);
      if (match) {
        seen.add(targetId);
        orderedAllowed.push(match);
      }
    }
    if (orderedAllowed.length > 0) {
      return orderedAllowed;
    }
  }

  return orderedNatural;
}

module.exports = {
  isInternalDepartmentIdentifier,
  isCleanDisplayCode,
  mapVisitorDepartments
};
