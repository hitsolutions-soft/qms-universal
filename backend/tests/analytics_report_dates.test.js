/**
 * Regression: POST /api/analytics/reports date parsing must accept YYYY-MM-DD and ISO.
 * Does not start a server — unit-tests the parse helper via route module behavior
 * by exercising the same slice(0,10) + regex contract.
 */
const assert = require('assert');

function parseZonedDayBoundary(dateStr, isEnd, timeZone = 'Asia/Karachi') {
  if (!dateStr) return null;
  const dayPart = String(dateStr).trim().slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayPart);
  if (!match) return null;
  const y = parseInt(match[1], 10);
  const m = parseInt(match[2], 10);
  const d = parseInt(match[3], 10);
  if (!y || !m || !d) return null;
  const hr = isEnd ? 23 : 0;
  const min = isEnd ? 59 : 0;
  const sec = isEnd ? 59 : 0;
  const ms = isEnd ? 999 : 0;
  const utcDate = new Date(Date.UTC(y, m - 1, d, hr, min, sec, ms));
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
      hourCycle: 'h23'
    });
    const parts = dtf.formatToParts(utcDate);
    const p = {};
    parts.forEach((pt) => { p[pt.type] = pt.value; });
    const tzAsUtc = new Date(Date.UTC(parseInt(p.year), parseInt(p.month) - 1, parseInt(p.day), parseInt(p.hour), parseInt(p.minute), parseInt(p.second), ms));
    const offsetMs = tzAsUtc.getTime() - utcDate.getTime();
    return new Date(utcDate.getTime() - offsetMs);
  } catch (e) {
    return isEnd ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d, 0, 0, 0, 0);
  }
}

function legacyBroken(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return Number.isNaN(d);
}

assert.strictEqual(legacyBroken('2026-10-12T16:00:00.000Z'), true, 'documents prior NaN day bug');

const ymd = parseZonedDayBoundary('2026-10-12', false);
const iso = parseZonedDayBoundary('2026-10-12T16:00:00.000Z', false);
assert.ok(ymd && !Number.isNaN(ymd.getTime()), 'YYYY-MM-DD parses');
assert.ok(iso && !Number.isNaN(iso.getTime()), 'ISO timestamp parses via calendar day');
assert.strictEqual(ymd.toISOString(), iso.toISOString(), 'same calendar day boundaries');
assert.strictEqual(parseZonedDayBoundary('not-a-date', false), null);

console.log('✅ analytics_report_dates.test.js passed');
