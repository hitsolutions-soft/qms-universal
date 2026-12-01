/**
 * Ensures the red Peshawar development banner is fully removed from the UI.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'frontend/src/App.js'), 'utf8');

function run(label, fn) {
  try {
    fn();
    console.log(`  PASS  ${label}`);
    return true;
  } catch (e) {
    console.error(`  FAIL  ${label}`);
    console.error(`        ${e.message}`);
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
console.log('  PESHAWAR — DEVELOPMENT BANNER REMOVED');
console.log('===============================================================');

tally('App.js no longer mounts PeshawarDevBanner', () => {
  assert.ok(!/function PeshawarDevBanner/.test(app));
  assert.ok(!/<PeshawarDevBanner\s*\/>/.test(app));
  assert.ok(!/data-qms-dev-banner/.test(app));
});

tally('banner copy is gone from App.js', () => {
  assert.ok(!/IBCC Peshawar — Development/.test(app));
  assert.ok(!/Cloud sync disabled/.test(app));
});

console.log('---------------------------------------------------------------');
console.log(`Result: ${passed} passed, ${failed} failed`);
console.log('---------------------------------------------------------------');
process.exit(failed ? 1 : 0);
