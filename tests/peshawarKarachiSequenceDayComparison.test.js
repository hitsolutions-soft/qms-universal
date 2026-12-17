/**
 * Regression: performDailyQueueReset must not treat same-day Karachi DATE values
 * as "yesterday" when node-pg returns DATE as local-midnight JS Dates (UTC+5).
 *
 * Read-only helper tests — no database mutations.
 */
'use strict';

const assert = require('assert');
const path = require('path');

const localDalModule = require(path.join(__dirname, '..', 'backend', 'config', 'localDAL'));
const dal = localDalModule; // exported singleton instance with prototype methods

function run(label, fn) {
  try {
    fn();
    console.log(`  PASS  ${label}`);
    return true;
  } catch (err) {
    console.error(`  FAIL  ${label}`);
    console.error(`        ${err.message}`);
    return false;
  }
}

let passed = 0;
let failed = 0;
const tally = (label, fn) => {
  if (run(label, fn)) passed += 1;
  else failed += 1;
};

console.log('===============================================================');
console.log('  PESHAWAR KARACHI SEQUENCE DAY COMPARISON');
console.log('===============================================================');

tally('DATE at Karachi local midnight is NOT shifted by toISOString helper', () => {
  // Simulates node-pg DATE '2026-11-03' on a UTC+5 host.
  const pgDate = new Date('2026-11-02T19:00:00.000Z');
  const buggy = pgDate.toISOString().slice(0, 10);
  const fixed = dal.toKarachiDateString(pgDate);
  assert.strictEqual(buggy, '2026-11-02', 'precondition: UTC slice is previous day');
  assert.strictEqual(fixed, '2026-11-03');
});

tally('plain YYYY-MM-DD string passes through unchanged', () => {
  assert.strictEqual(dal.toKarachiDateString('2026-11-03'), '2026-11-03');
  assert.strictEqual(dal.toKarachiDateString('2026-11-03T00:00:00.000Z'), '2026-11-03');
});

tally('same-day empty queue must NOT look like a new-day reset candidate', () => {
  const sequenceDate = new Date('2026-11-02T19:00:00.000Z'); // DATE 2026-11-03 in PKT
  const today = '2026-11-03';
  const maxTodaySeq = 0;
  const sequenceDay = dal.toKarachiDateString(sequenceDate);
  const wouldReset = maxTodaySeq === 0 && sequenceDay !== today;
  assert.strictEqual(sequenceDay, today);
  assert.strictEqual(wouldReset, false);
});

tally('true previous Karachi day still qualifies for new-day reset', () => {
  const yesterday = new Date('2026-11-01T19:00:00.000Z'); // DATE 2026-11-02 in PKT
  const today = '2026-11-03';
  const sequenceDay = dal.toKarachiDateString(yesterday);
  assert.strictEqual(sequenceDay, '2026-11-02');
  assert.strictEqual(0 === 0 && sequenceDay !== today, true);
});

tally('getTodayKarachiDateString matches Asia/Karachi calendar day', () => {
  const expected = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
  assert.strictEqual(dal.getTodayKarachiDateString(), expected);
});

tally('localDAL performDailyQueueReset no longer uses UTC toISOString slice for sequence_date', () => {
  const fs = require('fs');
  const src = fs.readFileSync(path.join(__dirname, '..', 'backend', 'config', 'localDAL.js'), 'utf8');
  const fnStart = src.indexOf('async performDailyQueueReset(');
  assert.ok(fnStart > 0);
  const fnBody = src.slice(fnStart, fnStart + 4500);
  assert.ok(/TO_CHAR\(d\.sequence_date,\s*'YYYY-MM-DD'\)|toKarachiDateString\(d\.sequence_date\)/.test(fnBody));
  assert.ok(/getTodayBounds\(|getTodayKarachiDateString\(/.test(fnBody));
  assert.ok(!/sequence_date instanceof Date \? d\.sequence_date\.toISOString\(\)\.slice\(0,\s*10\)/.test(fnBody));
});

console.log('---------------------------------------------------------------');
console.log(`Result: ${passed} passed, ${failed} failed`);
console.log('---------------------------------------------------------------');
process.exit(failed ? 1 : 0);
