/**
 * Static regression: Universal WAT patient-facing cleanup
 * - No development banner on waiting/display routes
 * - Professional header controls (clock/date/live/fullscreen)
 * - Empty states without fake queue fillers
 * Does not touch Branch 1 or cloud sync configuration.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const appPath = path.join(ROOT, 'frontend/src/App.js');
const layoutPath = path.join(ROOT, 'frontend/src/components/UniversalDisplayLayout.js');
const cssPath = path.join(ROOT, 'frontend/src/styles/UniversalDisplay.css');
const waitingPath = path.join(ROOT, 'frontend/src/pages/WaitingArea.js');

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
console.log('  PESHAWAR UNIVERSAL WAT CLEANUP');
console.log('===============================================================');

const app = fs.readFileSync(appPath, 'utf8');
const layout = fs.readFileSync(layoutPath, 'utf8');
const css = fs.readFileSync(cssPath, 'utf8');
const waiting = fs.readFileSync(waitingPath, 'utf8');

tally('development banner component fully removed from App.js', () => {
  assert.ok(!/function PeshawarDevBanner/.test(app));
  assert.ok(!/<PeshawarDevBanner\s*\/>/.test(app));
  assert.ok(!/IBCC Peshawar — Development/.test(app));
});

tally('App still mounts WaitingArea public routes', () => {
  assert.ok(/path="\/waiting\/:displayId\?"/.test(app) || /path=\{?['"]\/waiting/.test(app) || /WaitingArea/.test(app));
});

tally('Universal header places clock, live indicator, and fullscreen on the right', () => {
  assert.ok(/universal-header-datetime/.test(layout));
  assert.ok(/universal-header-date/.test(layout));
  assert.ok(/universal-header-clock/.test(layout));
  assert.ok(/universal-live-badge/.test(layout));
  assert.ok(/universal-fullscreen-toggle/.test(layout));
  assert.ok(/socketLive/.test(layout));
});

tally('organization title stays single-line with fit-to-width', () => {
  assert.ok(/fitHospitalTitleToWidth/.test(layout));
  assert.ok(/white-space:\s*nowrap\s*!important/.test(css));
  assert.ok(/--uw-title-max/.test(css));
});

tally('professional empty states without fake queue fillers', () => {
  assert.ok(/No tickets waiting/.test(layout));
  assert.ok(/No recent calls/.test(layout));
  assert.ok(/Waiting for tickets/.test(layout));
  assert.ok(!/A001|E001|demoTicket|mockTicket|fakeTicket|sampleTicket/i.test(layout));
  assert.ok(!/generateMockQueue|enableMockMode/.test(layout));
});

tally('Recently Called and Other Departments sections present', () => {
  assert.ok(/RECENTLY CALLED/.test(layout));
  assert.ok(/OTHER DEPARTMENTS/.test(layout));
  assert.ok(/UPCOMING TICKETS/.test(layout));
  assert.ok(/NOW SERVING/.test(layout));
  assert.ok(/queueData=\{queueData\}/.test(waiting));
});

tally('video loop / recovery wiring preserved', () => {
  assert.ok(/\bloop\b/.test(layout));
  assert.ok(/qmsRestartAdvertisement/.test(layout));
  assert.ok(/qmsWatchAdvertisement/.test(layout));
  assert.ok(!/loop=\{false\}/.test(layout));
});

tally('header branding no longer uses heavy decorative pill chrome', () => {
  assert.ok(/background:\s*transparent/.test(css));
  assert.ok(/border:\s*none/.test(css));
  assert.ok(!/Sparkles/.test(layout));
});

console.log('---------------------------------------------------------------');
console.log(`Result: ${passed} passed, ${failed} failed`);
console.log('---------------------------------------------------------------');
process.exit(failed ? 1 : 0);
