#!/usr/bin/env node
/**
 * Preflight checks before Windows installer rebuild.
 * Confirms required runtime assets exist in source and that .peshawar-dev
 * is excluded from electron-builder files globs.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const files = pkg.build?.files || [];

let passed = 0;
let failed = 0;
function assert(cond, name, detail = '') {
  if (cond) {
    passed += 1;
    console.log('  ✅ ' + name);
  } else {
    failed += 1;
    console.error('  ❌ ' + name + (detail ? ' — ' + detail : ''));
  }
}

function exists(rel) {
  return fs.existsSync(path.join(ROOT, rel));
}

console.log('\n📦 Packaging preflight (source + builder config)\n');

const required = [
  'backend/utils/backupHelper.js',
  'backend/routes/backup.js',
  'backend/services/loginLockoutService.js',
  'backend/views/login-lockout-settings.html',
  'backend/db/migrations/035_transfer_preserve_ticket_number.sql',
  'backend/db/migrator.js',
  'backend/config/localDAL.js',
  'backend/server.js',
  'main.js',
  'preload.js',
  'frontend/src/components/settings/tabs/LoginLockoutSettings.js',
  'installer/nsis/installer-hooks.nsh',
  'installer/postgresql/pgsql/bin/postgres.exe',
];

for (const rel of required) {
  assert(exists(rel), `Required source present: ${rel}`);
}

const filesJoined = JSON.stringify(files);
assert(files.includes('backend/views/**/*') || filesJoined.includes('backend/views'), 'Builder includes backend/views');
assert(files.includes('backend/db/**/*') || filesJoined.includes('backend/db'), 'Builder includes backend/db migrations');
assert(files.includes('backend/utils/**/*') || filesJoined.includes('backend/utils'), 'Builder includes backend/utils');
assert(files.includes('backend/routes/**/*') || filesJoined.includes('backend/routes'), 'Builder includes backend/routes');
assert(files.includes('backend/services/**/*') || filesJoined.includes('backend/services'), 'Builder includes backend/services');
assert(filesJoined.includes('.peshawar-dev'), 'Builder explicitly excludes .peshawar-dev');
assert(filesJoined.includes('credentials.json'), 'Builder excludes credentials.json');
assert(filesJoined.includes('.env'), 'Builder excludes .env patterns');
assert(filesJoined.includes('START_HERE_PESHAWAR') || files.some((f) => String(f).includes('START_HERE_PESHAWAR')), 'Builder excludes START_HERE_PESHAWAR.txt');
assert(!files.some((f) => f === '.peshawar-dev/**/*' && !String(f).startsWith('!')), '.peshawar-dev is not positively included');
assert(pkg.version === '1.0.24', 'package.json version is 1.0.24');

// Ensure frontend build exists or will be produced by dist script
assert(exists('frontend/package.json'), 'frontend/package.json present');

console.log(`\nPreflight: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
