#!/usr/bin/env node
'use strict';

/**
 * IBCC Lahore — internal/automation helper for isolated runtime + ProgramData markers.
 *
 * Primary first-run UX is the packaged app InitialSetup wizard (and npm start / installer).
 * This script is for CI/tests and offline automation only — not a user launcher.
 *
 * Auto-manages: runtime paths, HTTP/DB ports, local Postgres credentials,
 * migrations, and cloud-sync pause. Never prints secrets. Never touches Peshawar.
 *
 * Usage:
 *   node scripts/lahore-site-setup.js --from-file <answers.json>
 *   node scripts/lahore-site-setup.js --offline-only --hospital "IBCC Lahore Branch"
 *   node scripts/lahore-site-setup.js --role client --server-host 192.168.1.10
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const WORKSPACE = path.resolve(__dirname, '..');
const {
  RUNTIME,
  APP_ENV,
  SUPABASE_ENV,
  assertSafeLahoreSupabaseTarget,
  isPlaceholder,
  maskUrl,
  redactDbUrl,
  setLahoreCloudSyncPaused,
  ensureExamplePresent,
  writeEnvKey,
  FORBIDDEN_PESHAWAR_PROJECT_REFS,
} = require('./lahore-supabase-env');
const {
  LAHORE_DEFAULT_HTTP_PORT,
  LAHORE_DIR_NAME,
  getLahoreDefaults,
} = require('../backend/config/qmsRuntimePaths');

const LAHORE_ROOT = path.join(WORKSPACE, '.lahore-dev');
const USER_DATA = path.join(LAHORE_ROOT, 'electron-user-data');
const CONFIG_PATH = path.join(USER_DATA, 'qms-config.json');
const PROGRAM_DATA = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', LAHORE_DIR_NAME);

function fail(msg, code = 1) {
  console.error(`❌ ${msg}`);
  process.exit(code);
}

function parseArgs(argv) {
  const out = {
    fromFile: null,
    offlineOnly: false,
    role: 'server',
    hospital: 'IBCC Lahore Branch',
    serverHost: '',
    serverPort: String(LAHORE_DEFAULT_HTTP_PORT),
    supabaseUrl: '',
    supabaseAnon: '',
    supabaseServiceRole: '',
    supabaseDbUrl: '',
    enableSync: false,
    launch: false,
    skipInitDb: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--from-file') out.fromFile = next();
    else if (a === '--offline-only') out.offlineOnly = true;
    else if (a === '--role') out.role = String(next() || 'server').toLowerCase();
    else if (a === '--hospital') out.hospital = next();
    else if (a === '--server-host') out.serverHost = next();
    else if (a === '--server-port') out.serverPort = next();
    else if (a === '--supabase-url') out.supabaseUrl = next();
    else if (a === '--supabase-anon') out.supabaseAnon = next();
    else if (a === '--supabase-service-role') out.supabaseServiceRole = next();
    else if (a === '--supabase-db-url') out.supabaseDbUrl = next();
    else if (a === '--enable-sync') out.enableSync = true;
    else if (a === '--launch') out.launch = true;
    else if (a === '--skip-init-db') out.skipInitDb = true;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

function assertLahoreWorkspace() {
  const leaf = path.basename(WORKSPACE);
  if (!/lahore/i.test(leaf)) {
    fail(
      `Refusing setup: workspace folder name does not look like Lahore ("${leaf}"). ` +
        'Expected a path such as ...\\HITZQMS_IBCC_LAHORE.'
    );
  }
  if (/peshawar/i.test(leaf)) {
    fail('Refusing setup inside a Peshawar workspace folder.');
  }
  // Prefer HITZQMS spelling; warn (do not fail) if HITQMS typo folder is used.
  if (/HITQMS_/i.test(leaf) && !/HITZQMS_/i.test(leaf)) {
    console.warn('⚠️ Folder uses HITQMS_ (missing Z). Continuing, but preferred name is HITZQMS_IBCC_LAHORE.');
  }
  return { workspace: WORKSPACE, leaf };
}

function loadAnswers(opts) {
  if (opts.fromFile) {
    if (!fs.existsSync(opts.fromFile)) fail(`Answers file not found: ${opts.fromFile}`);
    const text = fs.readFileSync(opts.fromFile, 'utf8').replace(/^\uFEFF/, '');
    const raw = JSON.parse(text);
    return {
      role: String(raw.role || opts.role || 'server').toLowerCase(),
      hospital: String(raw.hospitalName || raw.hospital || opts.hospital || 'IBCC Lahore Branch').trim(),
      serverHost: String(raw.serverHost || opts.serverHost || '').trim(),
      serverPort: String(raw.serverPort || opts.serverPort || LAHORE_DEFAULT_HTTP_PORT).trim(),
      offlineOnly: Boolean(raw.offlineOnly || opts.offlineOnly),
      supabaseUrl: String(raw.supabaseUrl || raw.SUPABASE_URL || opts.supabaseUrl || '').trim(),
      supabaseAnon: String(raw.supabaseAnonKey || raw.SUPABASE_ANON_KEY || opts.supabaseAnon || '').trim(),
      supabaseServiceRole: String(
        raw.supabaseServiceRoleKey || raw.SUPABASE_SERVICE_ROLE_KEY || opts.supabaseServiceRole || ''
      ).trim(),
      supabaseDbUrl: String(raw.supabaseDbUrl || raw.SUPABASE_DB_URL || opts.supabaseDbUrl || '').trim(),
      enableSync: Boolean(raw.enableSync || opts.enableSync),
      launch: Boolean(raw.launch || opts.launch),
      skipInitDb: Boolean(raw.skipInitDb || opts.skipInitDb),
    };
  }
  return {
    role: opts.role,
    hospital: opts.hospital,
    serverHost: opts.serverHost,
    serverPort: opts.serverPort,
    offlineOnly: opts.offlineOnly,
    supabaseUrl: opts.supabaseUrl,
    supabaseAnon: opts.supabaseAnon,
    supabaseServiceRole: opts.supabaseServiceRole,
    supabaseDbUrl: opts.supabaseDbUrl,
    enableSync: opts.enableSync,
    launch: opts.launch,
    skipInitDb: opts.skipInitDb,
  };
}

function ensureDir(d) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

function writeSecureFile(filePath, contents) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, contents, { encoding: 'utf8', mode: 0o600 });
}

function runNode(scriptRel, args = [], extraEnv = {}) {
  const script = path.join(WORKSPACE, scriptRel);
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: WORKSPACE,
    env: { ...process.env, ...extraEnv },
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.status !== 0) {
    fail(`${path.basename(script)} failed (exit ${result.status || 1}).`, result.status || 1);
  }
}

function ensureLocalDatabase(answers) {
  const credsPath = path.join(RUNTIME, 'credentials.json');
  const pgVersion = path.join(LAHORE_ROOT, 'pgdata', 'PG_VERSION');
  if (answers.skipInitDb && fs.existsSync(credsPath) && fs.existsSync(pgVersion)) {
    console.log('✅ Local Lahore database already present (skip-init).');
    return;
  }
  if (fs.existsSync(credsPath) && fs.existsSync(pgVersion)) {
    console.log('✅ Local Lahore database already initialized.');
    // Still apply any pending migrations via launch --init-only (safe/idempotent).
  }
  console.log('🔄 Preparing local Lahore database (ports/credentials managed automatically)...');
  runNode('scripts/launch-lahore-dev.js', ['--init-only'], {
    QMS_LAHORE_DEV: '1',
    QMS_LAHORE_PRODUCT: '1',
  });
}

function writeSupabaseEnv(answers) {
  ensureExamplePresent();
  const lines = [
    '# IBCC Lahore — site setup (authoritative runtime env)',
    '# Do not commit. Service-role key is backend-only.',
    `SUPABASE_URL=${answers.supabaseUrl}`,
    `SUPABASE_ANON_KEY=${answers.supabaseAnon}`,
    `SUPABASE_SERVICE_ROLE_KEY=${answers.supabaseServiceRole}`,
    `SUPABASE_DB_URL=${answers.supabaseDbUrl}`,
    'QMS_DISABLE_CLOUD_SYNC=1',
    '',
  ];
  writeSecureFile(SUPABASE_ENV, lines.join('\n'));
  // Mirror into runtime .env cloud keys without wiping DB password managed by launcher.
  if (fs.existsSync(APP_ENV)) {
    writeEnvKey(APP_ENV, 'SUPABASE_URL', answers.supabaseUrl);
    writeEnvKey(APP_ENV, 'SUPABASE_ANON_KEY', answers.supabaseAnon);
    writeEnvKey(APP_ENV, 'SUPABASE_SERVICE_ROLE_KEY', answers.supabaseServiceRole);
    writeEnvKey(APP_ENV, 'SUPABASE_KEY', answers.supabaseServiceRole);
    writeEnvKey(APP_ENV, 'QMS_DISABLE_CLOUD_SYNC', '1');
  }
}

async function updateHospitalBranding(hospitalName) {
  const credsPath = path.join(RUNTIME, 'credentials.json');
  if (!fs.existsSync(credsPath)) return;
  let pool;
  try {
    const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
    const { Pool } = require(path.join(WORKSPACE, 'backend', 'node_modules', 'pg'));
    pool = new Pool({
      host: creds.host,
      port: creds.port,
      database: creds.database,
      user: creds.user,
      password: creds.password,
      connectionTimeoutMillis: 3000,
    });
    const name = String(hospitalName || 'IBCC Lahore Branch').trim() || 'IBCC Lahore Branch';
    await pool.query(
      `UPDATE system_settings
       SET hospital_name = $1, updated_at = NOW()
       WHERE is_setup_complete = FALSE
          OR hospital_name IN ('Hospital Name', 'Organization Name', 'IBCC Peshawar Branch', 'IBCC Lahore Branch')`,
      [name]
    );
    await pool.query(
      `UPDATE hospitals
       SET name = $1, code = 'IBCC-LAHORE'
       WHERE code IN ('HOSP-MAIN', 'IBCC-PESHAWAR', 'IBCC-LAHORE')
          OR name IN ('Hospital Name', 'Organization Name', 'IBCC Peshawar Branch', 'IBCC Lahore Branch')`,
      [name]
    );
    console.log(`✅ Site name saved: ${name}`);
  } catch (err) {
    console.warn(`⚠️ Could not update branding in database (${err.message}). InitialSetup will apply branding on first launch.`);
  } finally {
    if (pool) {
      await pool.end().catch(() => {});
    }
  }
}

function writeServerConfig(answers) {
  ensureDir(USER_DATA);
  ensureDir(PROGRAM_DATA);
  const defaults = getLahoreDefaults();
  const port = Number(answers.serverPort) || defaults.httpPort;
  let prev = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      prev = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (_) {}
  }
  const config = {
    ...prev,
    setupCompleted: false,
    installationMode: 'server',
    deviceRole: 'server',
    serverHost: '127.0.0.1',
    serverPort: port,
    serverUrl: `http://127.0.0.1:${port}`,
    localUrl: `http://localhost:${port}`,
    hospitalName: answers.hospital,
    lahoreDev: true,
    branchKey: 'ibcc-lahore',
    deviceId: prev.deviceId || `lahore-site-${crypto.randomBytes(6).toString('hex')}`,
    updatedAt: new Date().toISOString(),
    siteSetupAt: new Date().toISOString(),
  };
  writeSecureFile(CONFIG_PATH, JSON.stringify(config, null, 2));

  // Machine marker for packaged installs / ProgramData isolation (never Branch 1 HospitalQMS).
  writeSecureFile(path.join(PROGRAM_DATA, 'installation-mode.txt'), 'server');
  writeSecureFile(
    path.join(PROGRAM_DATA, 'branch-identity.json'),
    JSON.stringify(
      {
        branchKey: 'ibcc-lahore',
        product: 'HitzQMS IBCC Lahore',
        hospitalName: answers.hospital,
        httpPort: port,
        programData: PROGRAM_DATA,
        workspace: WORKSPACE,
        updatedAt: new Date().toISOString(),
      },
      null,
      2
    )
  );
}

function writeClientConfig(answers) {
  ensureDir(PROGRAM_DATA);
  const host = String(answers.serverHost || '').trim();
  const port = Number(answers.serverPort) || LAHORE_DEFAULT_HTTP_PORT;
  if (!host || host === '127.0.0.1' || host === 'localhost') {
    fail('Client workstation setup requires the Main Server LAN IP (not localhost).');
  }
  writeSecureFile(path.join(PROGRAM_DATA, 'installation-mode.txt'), 'client');
  const cfg = {
    setupCompleted: false,
    installationMode: 'client',
    deviceRole: 'client',
    serverHost: host,
    serverPort: port,
    serverUrl: `http://${host}:${port}`,
    hospitalName: answers.hospital || 'IBCC Lahore Branch',
    branchKey: 'ibcc-lahore',
    deviceId: `lahore-client-${crypto.randomBytes(6).toString('hex')}`,
    updatedAt: new Date().toISOString(),
  };
  writeSecureFile(path.join(PROGRAM_DATA, 'qms-config.json'), JSON.stringify(cfg, null, 2));
  // Electron userData for unpackaged Lahore client runs under .lahore-dev as well.
  ensureDir(USER_DATA);
  writeSecureFile(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  console.log(`✅ Client workstation configured → ${cfg.serverUrl}`);
  console.log(`   ProgramData: ${PROGRAM_DATA}`);
}

async function provisionCloud(answers) {
  assertSafeLahoreSupabaseTarget(
    {
      SUPABASE_URL: answers.supabaseUrl,
      SUPABASE_ANON_KEY: answers.supabaseAnon,
      SUPABASE_SERVICE_ROLE_KEY: answers.supabaseServiceRole,
      SUPABASE_DB_URL: answers.supabaseDbUrl,
    },
    { requireProvisioned: true }
  );

  writeSupabaseEnv(answers);
  console.log(`☁️  Supabase project: ${maskUrl(answers.supabaseUrl)}`);
  console.log(`☁️  DB migrate URL:   ${redactDbUrl(answers.supabaseDbUrl)}`);
  console.log('☁️  Service-role key:  (saved; not displayed)');

  if (!isPlaceholder(answers.supabaseDbUrl)) {
    console.log('🔄 Applying cloud schema migrations to Lahore project...');
    runNode('scripts/lahore-supabase-migrate.js', [], {
      QMS_LAHORE_DEV: '1',
      QMS_RUNTIME_ROOT: RUNTIME,
    });
  }

  console.log('🔄 Verifying API credentials (sync stays paused unless --enable-sync)...');
  const connectArgs = answers.enableSync ? ['--enable'] : [];
  runNode('scripts/lahore-supabase-connect.js', connectArgs, {
    QMS_LAHORE_DEV: '1',
    QMS_RUNTIME_ROOT: RUNTIME,
    QMS_LAHORE_CLOUD_PROVISION: '1',
  });

  if (!answers.enableSync) {
    setLahoreCloudSyncPaused(true);
    console.log('ℹ️ Cloud sync kept PAUSED until you explicitly enable it later.');
  }
}

function printSummary(meta, answers) {
  console.log('');
  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║   IBCC Lahore — Site setup complete                     ║');
  console.log('╠══════════════════════════════════════════════════════════╣');
  console.log(`║  Folder:   ${String(meta.leaf).padEnd(45)}║`);
  console.log(`║  Role:     ${String(answers.role).padEnd(45)}║`);
  console.log(`║  Hospital: ${String(answers.hospital).slice(0, 45).padEnd(45)}║`);
  if (answers.role === 'server') {
    console.log(`║  Local DB: hospital_qms_lahore_dev @ 5435`.padEnd(61) + '║');
    console.log(`║  HTTP:     ${String(LAHORE_DEFAULT_HTTP_PORT).padEnd(45)}║`);
    console.log(
      `║  Cloud:    ${String(answers.offlineOnly ? 'OFFLINE (not configured)' : answers.enableSync ? 'ENABLED' : 'PAUSED').padEnd(45)}║`
    );
  } else {
    console.log(`║  Server:   ${String(`${answers.serverHost}:${answers.serverPort}`).padEnd(45)}║`);
  }
  console.log('╠══════════════════════════════════════════════════════════╣');
  console.log('║  Start app:  npm start  (InitialSetup on first run)    ║');
  console.log('║  Peshawar:   untouched                                  ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
  console.log('');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`Usage:
  node scripts/lahore-site-setup.js --from-file answers.json
  node scripts/lahore-site-setup.js --offline-only --hospital "IBCC Lahore Branch"
  node scripts/lahore-site-setup.js --role client --server-host 192.168.1.10

Forbidden Peshawar refs: ${FORBIDDEN_PESHAWAR_PROJECT_REFS.join(', ')}`);
    process.exit(0);
  }

  const meta = assertLahoreWorkspace();
  console.log('');
  console.log('=== HitzQMS IBCC Lahore — Site Setup ===');
  console.log(`Project path: ${meta.workspace}`);
  console.log(`Verified folder name: ${meta.leaf} (HITZQMS spelling)`);
  console.log('');

  const answers = loadAnswers(opts);
  if (answers.role !== 'server' && answers.role !== 'client') {
    fail('Role must be "server" (Main Server) or "client" (workstation).');
  }

  if (answers.role === 'client') {
    writeClientConfig(answers);
    printSummary(meta, answers);
    return;
  }

  // Main Server path — validate cloud destination BEFORE any branding/config writes.
  if (!answers.offlineOnly) {
    if (
      isPlaceholder(answers.supabaseUrl) ||
      isPlaceholder(answers.supabaseServiceRole) ||
      isPlaceholder(answers.supabaseDbUrl)
    ) {
      fail(
        'Supabase URL, service-role key, and DB URL are required (or pass --offline-only). ' +
          'Do not reuse Peshawar credentials.'
      );
    }
    assertSafeLahoreSupabaseTarget(
      {
        SUPABASE_URL: answers.supabaseUrl,
        SUPABASE_ANON_KEY: answers.supabaseAnon,
        SUPABASE_SERVICE_ROLE_KEY: answers.supabaseServiceRole,
        SUPABASE_DB_URL: answers.supabaseDbUrl,
      },
      { requireProvisioned: true }
    );
  }

  ensureDir(RUNTIME);
  ensureLocalDatabase(answers);
  writeServerConfig(answers);
  await updateHospitalBranding(answers.hospital);

  if (answers.offlineOnly) {
    setLahoreCloudSyncPaused(true);
    console.log('ℹ️ Offline-only setup: local QMS ready; cloud sync not configured (paused).');
  } else {
    await provisionCloud(answers);
  }

  printSummary(meta, answers);

  if (answers.launch) {
    console.log('🚀 Launching Lahore app...');
    runNode('scripts/launch-lahore-dev.js', [], {
      QMS_LAHORE_DEV: '1',
      QMS_LAHORE_PRODUCT: '1',
    });
  } else {
    console.log('Next: npm start (or install the Lahore Setup EXE). Configure Supabase in InitialSetup if needed.');
  }
}

main().catch((e) => {
  console.error('❌ Setup failed:', e.message || e);
  process.exit(1);
});
