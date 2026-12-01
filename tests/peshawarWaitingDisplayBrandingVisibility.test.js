/**
 * Static regression: Waiting Area Display branding must stay distant-readable.
 * Does not mutate branding DB records or Branch 1 paths.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const cssPath = path.join(ROOT, 'frontend/src/styles/WaitingArea.css');
const globalCssPath = path.join(ROOT, 'frontend/src/styles/global.css');
const jsPath = path.join(ROOT, 'frontend/src/pages/WaitingArea.js');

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
console.log('  PESHAWAR WAITING DISPLAY BRANDING VISIBILITY');
console.log('===============================================================');

const css = fs.readFileSync(cssPath, 'utf8');
const globalCss = fs.readFileSync(globalCssPath, 'utf8');
const js = fs.readFileSync(jsPath, 'utf8');

tally('logo uses object-fit contain via CSS class (no inline 36px height)', () => {
  assert.ok(/tv-hospital-logo-img/.test(css));
  assert.ok(/object-fit:\s*contain/.test(css));
  assert.ok(!/height:\s*'36px'/.test(js));
  assert.ok(!/height:\s*"36px"/.test(js));
  assert.ok(/tv-hospital-logo-img/.test(js));
});

tally('logo size targets distant visibility (~80–150px clamp)', () => {
  assert.ok(/--wa-logo-size:\s*clamp\(80px,\s*11\.5vmin,\s*150px\)/.test(css));
  assert.ok(/tv-logo-fallback/.test(css));
  assert.ok(/tv-logo-fallback/.test(js));
});

tally('organization title uses large clamp typography (not ~1.0–1.35rem)', () => {
  assert.ok(/font-size:\s*clamp\(1\.75rem/.test(css));
  assert.ok(/font-weight:\s*900/.test(css));
  assert.ok(/-webkit-line-clamp:\s*2/.test(css));
  // Must not keep the old tiny title size as the primary rule
  assert.ok(!/\.tv-hospital-title\s*\{[^}]*font-size:\s*clamp\(1rem,\s*1\.4vw,\s*1\.35rem\)/s.test(css));
});

tally('header min-height expanded for branding (not 52–64px bar)', () => {
  assert.ok(/min-height:\s*clamp\(96px,\s*14vh,\s*168px\)/.test(css));
  assert.ok(!/height:\s*clamp\(52px,\s*6\.8vh,\s*64px\)/.test(css));
});

tally('height-constrained global overrides no longer force 1.1rem title', () => {
  assert.ok(!/\.tv-hospital-title\s*\{\s*font-size:\s*1\.1rem\s*!important/.test(globalCss));
  assert.ok(/waiting-area-tv-screen \.tv-hospital-title/.test(globalCss));
  assert.ok(/clamp\(1\.45rem/.test(globalCss));
});

tally('branding still sourced from settings (no hardcoded IBCC replacement)', () => {
  assert.ok(/hospitalLogo|displayTitle|hospitalName/.test(js));
  assert.ok(!/IBCC Peshawar Branch 2 Logo/.test(js));
  assert.ok(!/hardcoded.*logo/i.test(js));
});

tally('Universal WAT / auth / ticket logic files not required for this CSS change', () => {
  // Sanity: WaitingArea still mounts UniversalDisplayLayout for universal mode
  assert.ok(/UniversalDisplayLayout/.test(js));
});

tally('frontend build artifacts include waiting styles when build present', () => {
  const buildCssDir = path.join(ROOT, 'frontend/build/static/css');
  if (!fs.existsSync(buildCssDir)) {
    console.log('     (build folder absent — skipped artifact check)');
    return;
  }
  const files = fs.readdirSync(buildCssDir).filter((f) => f.endsWith('.css'));
  assert.ok(files.length > 0, 'expected built CSS');
});

console.log('---------------------------------------------------------------');
console.log(`Result: ${passed} passed, ${failed} failed`);
console.log('---------------------------------------------------------------');
process.exit(failed ? 1 : 0);
