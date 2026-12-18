'use strict';

/**
 * Authoritative Branch Timezone & Local Calendar Boundary Utilities.
 * Uses pure Intl.DateTimeFormat (zero extra dependencies) and safely falls back
 * to 'Asia/Karachi' if an unconfigured or invalid timezone string is supplied.
 */

const DEFAULT_BRANCH_TIMEZONE = 'Asia/Karachi';

function isValidTimeZone(tz) {
  if (!tz || typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() }).format(new Date());
    return true;
  } catch (_) {
    return false;
  }
}

function normalizeTimeZone(tz) {
  if (isValidTimeZone(tz)) return tz.trim();
  return DEFAULT_BRANCH_TIMEZONE;
}

function getTimeZoneOffsetMs(date, timeZone = DEFAULT_BRANCH_TIMEZONE) {
  const tz = normalizeTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);

  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = Number(p.value);
  }
  const hour = map.hour === 24 ? 0 : map.hour;
  const asUtc = Date.UTC(map.year, map.month - 1, map.day, hour, map.minute, map.second);
  const baseUtc = Math.floor(date.getTime() / 1000) * 1000;
  return asUtc - baseUtc;
}

/**
 * Format a Date or date-like value as YYYY-MM-DD in the specified branch timezone.
 * Preserves already-formatted YYYY-MM-DD DATE strings directly to avoid UTC shift bugs.
 */
function formatLocalDateString(value, timeZone = DEFAULT_BRANCH_TIMEZONE) {
  if (value == null || value === '') return '';
  const tz = normalizeTimeZone(timeZone);

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return trimmed;
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(parsed);
    }
    const prefixMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
    return prefixMatch ? prefixMatch[1] : trimmed.slice(0, 10);
  }

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(value);
  }

  const fallback = String(value).trim();
  const match = fallback.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : fallback.slice(0, 10);
}

function addCalendarDays(dateStr, days = 1) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function getLocalMidnightDate(dateStr, timeZone = DEFAULT_BRANCH_TIMEZONE) {
  const tz = normalizeTimeZone(timeZone);
  const [y, m, d] = dateStr.split('-').map(Number);
  let guess = Date.UTC(y, m - 1, d, 0, 0, 0);
  for (let i = 0; i < 2; i++) {
    const offset = getTimeZoneOffsetMs(new Date(guess), tz);
    guess = Date.UTC(y, m - 1, d, 0, 0, 0) - offset;
  }
  return new Date(guess);
}

function getTodayBounds(timeZone = DEFAULT_BRANCH_TIMEZONE, now = new Date()) {
  const tz = normalizeTimeZone(timeZone);
  const todayDateStr = formatLocalDateString(now, tz);
  const nextDateStr = addCalendarDays(todayDateStr, 1);
  const startDate = getLocalMidnightDate(todayDateStr, tz);
  const nextMidnightDate = getLocalMidnightDate(nextDateStr, tz);
  const endDate = new Date(nextMidnightDate.getTime() - 1);

  return {
    timeZone: tz,
    todayDateStr,
    nextDateStr,
    startISO: startDate.toISOString(),
    endISO: endDate.toISOString(),
    nextMidnightISO: nextMidnightDate.toISOString(),
    msUntilNextMidnight: Math.max(0, nextMidnightDate.getTime() - now.getTime())
  };
}

function formatTicketSequenceNumber(prefix, sequenceNumber) {
  const safePrefix = prefix == null ? 'A' : String(prefix);
  const seqInt = Math.max(1, parseInt(sequenceNumber, 10) || 1);
  const seqStr = String(seqInt);
  return `${safePrefix}${seqStr.padStart(Math.max(3, seqStr.length), '0')}`;
}

async function resolveBranchTimezoneFromPool(pool) {
  if (!pool || typeof pool.query !== 'function') return DEFAULT_BRANCH_TIMEZONE;
  try {
    const { rows } = await pool.query(
      'SELECT timezone FROM system_settings ORDER BY updated_at DESC NULLS LAST LIMIT 1'
    );
    return normalizeTimeZone(rows[0]?.timezone);
  } catch (_) {
    return DEFAULT_BRANCH_TIMEZONE;
  }
}

module.exports = {
  DEFAULT_BRANCH_TIMEZONE,
  isValidTimeZone,
  normalizeTimeZone,
  formatLocalDateString,
  addCalendarDays,
  getLocalMidnightDate,
  getTodayBounds,
  formatTicketSequenceNumber,
  resolveBranchTimezoneFromPool
};
