/**
 * Preflight for the dedicated CLIENT installer build.
 * Does not require PostgreSQL binaries (unlike the Main Server package).
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const required = [
  'main.js',
  'preload.js',
  'db-error.html',
  'packaging/client-package.marker',
  'electron-builder.client.yml',
  'installer/nsis/client-installer-hooks.nsh',
  'backend/server.js',
  'backend/package-lock.json',
  'backend/SumatraPDF-3.4.6-32.exe',
  'backend/audio/ur',
  'frontend/src/App.js',
  'frontend/package-lock.json',
  'build/icon.ico',
  'LICENSE',
  'THIRD-PARTY-LICENSES.md'
];

let bad = false;
for (const f of required) {
  if (!fs.existsSync(path.join(root, f))) {
    console.error('Missing required client build input: ' + f);
    bad = true;
  }
}

for (const dir of ['', 'backend', 'frontend']) {
  for (const f of ['.env', '.env.local', '.env.production', '.env.development']) {
    if (fs.existsSync(path.join(root, dir, f))) {
      console.error('Remove private environment file from this fresh build copy: ' + path.join(dir || '.', f));
      bad = true;
    }
  }
}

if (bad) process.exit(1);
console.log('Client build inputs present. PostgreSQL binaries are intentionally excluded from the client package.');
console.log('Client PCs connect to the Main Server over LAN; cloud sync remains a server-side concern.');
