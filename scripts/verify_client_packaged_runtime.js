/**
 * Post-build verification for the dedicated CLIENT installer / unpacked dir.
 * Ensures PostgreSQL binaries and common secrets are absent; client marker present.
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const candidates = [
  path.join(root, 'dist-installer-client', 'win-unpacked'),
  path.join(root, 'dist-installer-client')
];

function findUnpacked() {
  for (const c of candidates) {
    const exe = path.join(c, 'Hospital-QMS-Client.exe');
    if (fs.existsSync(exe)) return c;
  }
  const dist = path.join(root, 'dist-installer-client');
  if (!fs.existsSync(dist)) return null;
  for (const name of fs.readdirSync(dist)) {
    const full = path.join(dist, name);
    if (fs.existsSync(path.join(full, 'Hospital-QMS-Client.exe'))) return full;
  }
  return null;
}

function walkFiles(dir, max = 50000) {
  const out = [];
  const stack = [dir];
  while (stack.length && out.length < max) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch (_) { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else out.push(full);
    }
  }
  return out;
}

const unpacked = findUnpacked();
if (!unpacked) {
  console.error('FAIL: Client unpacked directory not found under dist-installer-client/');
  process.exit(1);
}

const failures = [];
const passes = [];

const marker = path.join(unpacked, 'resources', 'app', 'packaging', 'client-package.marker');
if (fs.existsSync(marker)) passes.push('client-package.marker present');
else failures.push('client-package.marker missing');

const exe = path.join(unpacked, 'Hospital-QMS-Client.exe');
if (fs.existsSync(exe)) passes.push('Hospital-QMS-Client.exe present');
else failures.push('Hospital-QMS-Client.exe missing');

const discoveryJs = path.join(unpacked, 'resources', 'app', 'backend', 'utils', 'qmsLanDiscovery.js');
if (fs.existsSync(discoveryJs)) passes.push('qmsLanDiscovery.js present');
else failures.push('qmsLanDiscovery.js missing — client LAN auto-discovery will fail');

const clientMain = path.join(unpacked, 'resources', 'app', 'main.js');
try {
  const mainSrc = fs.readFileSync(clientMain, 'utf8');
  if (/discoverQmsServers/.test(mainSrc) && !/const host = config\.serverHost \|\| 'localhost'/.test(mainSrc)) {
    passes.push('client main.js has discovery and no silent localhost fallback');
  } else {
    failures.push('client main.js missing discovery or still has localhost fallback');
  }
} catch (_) {
  failures.push('unable to read client main.js');
}

const forbiddenExact = [
  path.join(unpacked, 'resources', 'pgsql', 'bin', 'postgres.exe'),
  path.join(unpacked, 'resources', 'pgsql', 'bin', 'pg_ctl.exe'),
  path.join(unpacked, 'resources', 'app', '.peshawar-dev'),
  path.join(unpacked, 'resources', 'app', 'backend', 'credentials.json')
];
for (const f of forbiddenExact) {
  if (fs.existsSync(f)) failures.push('FORBIDDEN present: ' + path.relative(unpacked, f));
  else passes.push('excluded: ' + path.relative(unpacked, f));
}

const secretNameRe = /(^|\\|\/)(\.env|supabase\.env|credentials\.json|pg-credentials\.json)$/i;
// Only flag literal assignment of secret VALUES (not process.env.X or documentation).
const secretContentHints = [
  /SUPABASE_SERVICE_ROLE_KEY\s*=\s*['"]eyJ[A-Za-z0-9_-]+\./i,
  /LOCAL_PG_PASSWORD\s*=\s*['"][^'"\s]{4,}['"]/i,
  /JWT_SECRET\s*=\s*['"][^'"\s]{8,}['"]/i
];

const files = walkFiles(path.join(unpacked, 'resources', 'app'));
for (const file of files) {
  const rel = path.relative(unpacked, file);
  if (secretNameRe.test(file)) {
    failures.push('Secret-like filename packaged: ' + rel);
    continue;
  }
  const base = path.basename(file).toLowerCase();
  if (!(/\.(js|json|html|txt|env|yml|yaml|md)$/i.test(base))) continue;
  let text = '';
  try {
    const st = fs.statSync(file);
    if (st.size > 2_000_000) continue;
    text = fs.readFileSync(file, 'utf8');
  } catch (_) { continue; }
  for (const re of secretContentHints) {
    if (re.test(text)) {
      failures.push('Possible secret content in: ' + rel);
      break;
    }
  }
}

console.log('Client package root:', unpacked);
for (const p of passes) console.log('PASS:', p);
for (const f of failures) console.error('FAIL:', f);

if (failures.length) {
  console.error(`Client package verification FAILED (${failures.length} issue(s)).`);
  process.exit(1);
}
console.log('Client package verification PASSED.');
