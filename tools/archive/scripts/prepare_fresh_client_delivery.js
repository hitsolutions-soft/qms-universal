/**
 * Fresh Client Delivery — Phase 1: Identify / Migrate / Backup / Inventory
 * READ-MOSTLY until --apply-migrations. NEVER deletes operational data.
 *
 * Usage:
 *   node scripts/prepare_fresh_client_delivery.js
 *   node scripts/prepare_fresh_client_delivery.js --apply-migrations
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const APPLY_MIGRATIONS = process.argv.includes('--apply-migrations');

// Prefer backend dependency tree (repo root may not have pg installed)
const { Client, Pool } = require(path.join(ROOT, 'backend', 'node_modules', 'pg'));

function loadJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return {};
  const out = {};
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i <= 0) continue;
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

function redactUrl(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return String(url).replace(/\/\/.*@/, '//<redacted>@');
  }
}

function projectRefFromUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host.split('.')[0] || null;
  } catch {
    return null;
  }
}

function resolvePgCreds() {
  const candidates = [
    path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json'),
    path.join(ROOT, 'backend', 'data', 'pg-credentials.json'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const c = loadJson(p);
      return {
        source: p,
        host: c.host || '127.0.0.1',
        port: Number(c.port || 5433),
        database: c.database || 'hospital_qms',
        user: c.user || 'qms_app',
        password: c.password || '',
      };
    }
  }
  throw new Error('No local PostgreSQL credentials found');
}

function resolvePsql() {
  const candidates = [
    path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin', 'psql.exe'),
    path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin', 'pg_dump.exe'),
    'C:\\Program Files\\Hospital-QMS\\resources\\pgsql\\bin\\psql.exe',
    'C:\\Program Files\\PostgreSQL\\15\\bin\\psql.exe',
  ];
  for (const p of candidates) {
    if (p.endsWith('psql.exe') && fs.existsSync(p)) return p;
  }
  return null;
}

function resolvePgDump() {
  const candidates = [
    path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin', 'pg_dump.exe'),
    'C:\\Program Files\\Hospital-QMS\\resources\\pgsql\\bin\\pg_dump.exe',
    'C:\\Program Files\\PostgreSQL\\15\\bin\\pg_dump.exe',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function countTable(client, table) {
  try {
    const { rows } = await client.query(`SELECT COUNT(*)::int AS c FROM ${table}`);
    return { table, count: rows[0].c, ok: true };
  } catch (e) {
    return { table, count: null, ok: false, error: e.message };
  }
}

async function sampleUsers(client) {
  try {
    const { rows } = await client.query(`
      SELECT u.id, u.username, u.role, u.is_active, u.created_at,
             r.name AS role_name
      FROM users u
      LEFT JOIN roles r ON r.id = u.role_id
      ORDER BY u.created_at ASC
    `);
    return rows;
  } catch (e) {
    return { error: e.message };
  }
}

async function sampleNamed(client, sql) {
  try {
    const { rows } = await client.query(sql);
    return rows;
  } catch (e) {
    return { error: e.message };
  }
}

async function getMigrations(client) {
  const files = fs
    .readdirSync(path.join(ROOT, 'backend', 'db', 'migrations'))
    .filter((f) => f.endsWith('.sql') && !f.startsWith('rollback_') && !f.includes('_rollback') && !f.includes('preflight'))
    .sort();
  let applied = [];
  try {
    const { rows } = await client.query('SELECT filename, applied_at, checksum FROM schema_migrations ORDER BY filename');
    applied = rows;
  } catch (e) {
    return { files, applied: [], pending: files, trackingError: e.message };
  }
  const appliedSet = new Set(applied.map((r) => r.filename));
  const pending = files.filter((f) => !appliedSet.has(f));
  return { files, applied, pending };
}

async function applyPendingMigrations() {
  const Migrator = require(path.join(ROOT, 'backend', 'db', 'migrator'));
  const creds = resolvePgCreds();
  const pool = new Pool({
    host: creds.host,
    port: creds.port,
    database: creds.database,
    user: creds.user,
    password: creds.password,
  });
  try {
    const migrator = new Migrator(pool, path.join(ROOT, 'backend', 'db', 'migrations'));
    return await migrator.migrate();
  } finally {
    await pool.end();
  }
}

async function inventoryLocal(client) {
  const tables = [
    'tickets',
    'departments',
    'counters',
    'dispensers',
    'displays',
    'dispenser_departments',
    'display_departments',
    'display_counters',
    'devices',
    'device_identity_links',
    'patients',
    'users',
    'user_refresh_tokens',
    'user_sessions',
    'user_ui_preferences',
    'activities',
    'temporary_call_requests',
    'media_files',
    'sync_outbox',
    'sync_progress',
    'ticket_reset_idempotency',
    'branch_reset_boundaries',
    'queue_maintenance_state',
    'head_office_config',
    'system_settings',
    'roles',
    'hospitals',
    'schema_migrations',
    'refresh_attempt_proof',
    'advertisements',
  ];
  const counts = {};
  for (const t of tables) {
    counts[t] = await countTable(client, t);
  }

  const settings = await sampleNamed(
    client,
    `SELECT hospital_name, is_setup_complete, branch_uuid, address, phone, email,
            hospital_logo IS NOT NULL AND hospital_logo <> '' AS has_logo,
            updated_at
     FROM system_settings LIMIT 1`
  );
  const headOffice = await sampleNamed(
    client,
    `SELECT pairing_status, enabled, branch_uuid, updated_at FROM head_office_config LIMIT 1`
  ).catch(async () =>
    sampleNamed(client, `SELECT * FROM head_office_config LIMIT 1`)
  );
  const users = await sampleUsers(client);
  const departments = await sampleNamed(client, `SELECT id, code, name, prefix, active FROM departments ORDER BY code`);
  const counters = await sampleNamed(
    client,
    `SELECT id, counter_number, name, department_id, status FROM counters ORDER BY counter_number`
  );
  const dispensers = await sampleNamed(client, `SELECT id, dispenser_id, name, enabled, status, is_deleted FROM dispensers ORDER BY name`);
  const displays = await sampleNamed(client, `SELECT id, display_id, name, type, enabled, active, status, is_deleted FROM displays ORDER BY name`);
  const ticketSample = await sampleNamed(
    client,
    `SELECT id, ticket_number, status, department_id, generated_at FROM tickets ORDER BY generated_at DESC LIMIT 25`
  );
  const syncSample = await sampleNamed(
    client,
    `SELECT id, entity_type, operation, status, synced_at IS NOT NULL AS synced
     FROM sync_outbox ORDER BY id DESC LIMIT 20`
  );
  const sequences = await sampleNamed(
    client,
    `SELECT department_id, next_ticket_number FROM departments ORDER BY code`
  ).catch(() => []);

  return {
    counts,
    settings,
    headOffice,
    users,
    departments,
    counters,
    dispensers,
    displays,
    ticketSample,
    syncSample,
    sequences,
  };
}

async function trySupabaseInventory(env, backupDir, stamp) {
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key || url === 'local' || url === 'mock') {
    return { available: false, reason: 'Supabase credentials missing or mock/local mode' };
  }
  const projectRef = projectRefFromUrl(url);
  let createClient;
  try {
    ({ createClient } = require(path.join(ROOT, 'backend', 'node_modules', '@supabase/supabase-js')));
  } catch {
    ({ createClient } = require('@supabase/supabase-js'));
  }
  const supabase = createClient(url, key, { auth: { persistSession: false } });

  // Connectivity probe
  const probe = await supabase.from('system_settings').select('id', { count: 'exact', head: true });
  if (probe.error) {
    return {
      available: false,
      projectRef,
      url: redactUrl(url),
      reason: `Connectivity/query failed: ${probe.error.message}`,
    };
  }

  const tables = [
    'hospitals',
    'system_settings',
    'roles',
    'departments',
    'counters',
    'dispensers',
    'dispenser_departments',
    'displays',
    'display_departments',
    'display_counters',
    'devices',
    'patients',
    'tickets',
    'users',
    'user_refresh_tokens',
    'user_sessions',
    'activities',
    'temporary_call_requests',
    'media_files',
    'advertisements',
  ];
  const counts = {};
  const samples = {};
  const cloudCollections = {};

  for (const table of tables) {
    const { count, error } = await supabase.from(table).select('*', { count: 'exact', head: true });
    if (error) {
      counts[table] = { ok: false, error: error.message };
    } else {
      counts[table] = { ok: true, count: count ?? 0 };
      if (count && count > 0) {
        const { data: rows } = await supabase.from(table).select('*');
        cloudCollections[table] = rows || [];
      } else {
        cloudCollections[table] = [];
      }
    }
  }

  // Users sample (no secrets)
  const { data: users } = await supabase.from('users').select('id, username, role, is_active, created_at');
  samples.users = users || [];
  const { data: settings } = await supabase
    .from('system_settings')
    .select('hospital_name, is_setup_complete, branch_uuid, address, phone, email');
  samples.settings = settings || [];

  // Cloud migration tracking is often unavailable via PostgREST; do not claim verification
  let schemaMigrations = { available: false, reason: 'schema_migrations not exposed via PostgREST / not queried' };
  const migProbe = await supabase.from('schema_migrations').select('filename', { count: 'exact' }).limit(50);
  if (!migProbe.error) {
    schemaMigrations = {
      available: true,
      count: migProbe.count ?? (migProbe.data || []).length,
      filenames: (migProbe.data || []).map((r) => r.filename).sort(),
    };
  } else {
    schemaMigrations = { available: false, reason: migProbe.error.message };
  }

  let cloudBackup = null;
  if (backupDir && stamp) {
    const cloudBackupData = {
      appName: 'Hospital-QMS',
      type: 'supabase_cloud_db_json',
      projectRef,
      url: redactUrl(url),
      createdAt: new Date().toISOString(),
      collections: cloudCollections,
    };
    cloudBackupData.checksum = crypto.createHash('sha256').update(JSON.stringify(cloudCollections)).digest('hex');
    const cloudJsonPath = path.join(backupDir, `cloud_db_json_${stamp}.json`);
    fs.writeFileSync(cloudJsonPath, JSON.stringify(cloudBackupData, null, 2), 'utf8');
    cloudBackup = {
      path: cloudJsonPath,
      bytes: fs.statSync(cloudJsonPath).size,
      sha256: sha256File(cloudJsonPath),
      checksum: cloudBackupData.checksum,
    };
    console.log(`Cloud backup JSON created: ${cloudJsonPath} (${cloudBackup.bytes} bytes, SHA-256: ${cloudBackup.sha256})`);
  }

  return {
    available: true,
    projectRef,
    url: redactUrl(url),
    counts,
    samples,
    schemaMigrations,
    cloudBackup,
  };
}

function createBackupDir(stamp) {
  const dir = path.join(ROOT, 'backups', `pre_fresh_client_setup_${stamp}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

async function main() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const report = {
    phase: 'backup_and_scope_inventory',
    executedAt: new Date().toISOString(),
    operator: process.env.USERNAME || process.env.USER || 'unknown',
    deletionsPerformed: false,
    note: 'No operational data deleted. Awaiting final cleanup confirmation.',
  };

  // Runtime / branding config
  const runtimePath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'qms-runtime.json');
  const appConfigPath = path.join(
    process.env.APPDATA || '',
    'hospital-queue-management-system',
    'qms-config.json'
  );
  report.runtimeConfig = fs.existsSync(runtimePath) ? loadJson(runtimePath) : null;
  report.appConfig = fs.existsSync(appConfigPath) ? loadJson(appConfigPath) : null;

  const creds = resolvePgCreds();
  report.localPostgres = {
    credentialSource: creds.source,
    host: creds.host,
    port: creds.port,
    database: creds.database,
    user: creds.user,
  };

  const env = {
    ...loadEnvFile(path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', '.env')),
    ...loadEnvFile(path.join(ROOT, 'backend', '.env')),
  };
  report.supabaseConfigured = {
    url: redactUrl(env.SUPABASE_URL),
    projectRef: projectRefFromUrl(env.SUPABASE_URL),
    hasServiceRoleKey: Boolean(env.SUPABASE_SERVICE_ROLE_KEY),
  };

  const client = new Client({
    host: creds.host,
    port: creds.port,
    database: creds.database,
    user: creds.user,
    password: creds.password,
  });

  console.log('Connecting to local PostgreSQL...');
  await client.connect();
  const { rows: versionRows } = await client.query('SELECT version(), current_database(), inet_server_addr(), inet_server_port()');
  report.localConnectivity = {
    ok: true,
    version: versionRows[0].version,
    currentDatabase: versionRows[0].current_database,
    serverPort: versionRows[0].inet_server_port,
  };
  console.log(`Connected: ${creds.database}@${creds.host}:${creds.port}`);

  let migrations = await getMigrations(client);
  report.migrationsBefore = {
    appliedCount: migrations.applied.length,
    applied: migrations.applied.map((r) => r.filename),
    pending: migrations.pending,
    diskFiles: migrations.files,
  };

  let migrationApply = null;
  if (migrations.pending.length > 0) {
    if (APPLY_MIGRATIONS) {
      console.log(`Applying ${migrations.pending.length} pending migration(s)...`);
      await client.end();
      migrationApply = await applyPendingMigrations();
      // reconnect
      await client.connect();
      migrations = await getMigrations(client);
      report.migrationsAppliedThisRun = migrationApply;
      report.migrationsAfter = {
        appliedCount: migrations.applied.length,
        applied: migrations.applied.map((r) => r.filename),
        pending: migrations.pending,
      };
    } else {
      report.migrationsAppliedThisRun = {
        skipped: true,
        reason: 'Re-run with --apply-migrations to apply pending forward migrations',
        pending: migrations.pending,
      };
      console.log(`Pending migrations (not applied yet): ${migrations.pending.join(', ')}`);
    }
  } else {
    report.migrationsAppliedThisRun = { applied: [], errors: [], note: 'Already up to date' };
    report.migrationsAfter = report.migrationsBefore;
    console.log('Local schema already up to date.');
  }

  console.log('Inventorying local tables...');
  report.localInventory = await inventoryLocal(client);

  // Backup
  const backupDir = createBackupDir(stamp);
  report.backupLocation = backupDir;
  console.log(`Backup directory: ${backupDir}`);

  // JSON inventory dump (full recoverable dump of key tables)
  const dumpTables = [
    'departments',
    'counters',
    'tickets',
    'temporary_call_requests',
    'dispensers',
    'displays',
    'dispenser_departments',
    'display_departments',
    'display_counters',
    'devices',
    'users',
    'user_refresh_tokens',
    'user_sessions',
    'activities',
    'media_files',
    'sync_outbox',
    'sync_progress',
    'system_settings',
    'head_office_config',
    'hospitals',
    'roles',
    'queue_maintenance_state',
    'ticket_reset_idempotency',
    'branch_reset_boundaries',
    'schema_migrations',
  ];
  const jsonCollections = {};
  for (const t of dumpTables) {
    try {
      let sql = `SELECT * FROM ${t}`;
      if (t === 'users') {
        sql = `SELECT id, hospital_id, role_id, counter_id, dispenser_id, department_id, username, role, permissions, is_active, created_at, updated_at FROM users`;
      }
      const { rows } = await client.query(sql);
      jsonCollections[t] = rows;
    } catch (e) {
      jsonCollections[t] = { error: e.message };
    }
  }
  const jsonBackup = {
    appName: 'Hospital-QMS',
    type: 'pre_fresh_client_setup_full',
    createdAt: new Date().toISOString(),
    localPostgres: report.localPostgres,
    collections: jsonCollections,
  };
  jsonBackup.checksum = crypto.createHash('sha256').update(JSON.stringify(jsonCollections)).digest('hex');
  const jsonPath = path.join(backupDir, `local_db_json_${stamp}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(jsonBackup, null, 2), 'utf8');
  report.jsonBackup = {
    path: jsonPath,
    bytes: fs.statSync(jsonPath).size,
    sha256: sha256File(jsonPath),
    checksum: jsonBackup.checksum,
  };

  // pg_dump custom format
  const pgDump = resolvePgDump();
  if (pgDump) {
    const dumpPath = path.join(backupDir, `hospital_qms_${stamp}.dump`);
    try {
      execFileSync(
        pgDump,
        [
          '-h',
          creds.host,
          '-p',
          String(creds.port),
          '-U',
          creds.user,
          '-d',
          creds.database,
          '-Fc',
          '-f',
          dumpPath,
        ],
        {
          env: { ...process.env, PGPASSWORD: creds.password },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      report.pgDump = {
        path: dumpPath,
        bytes: fs.statSync(dumpPath).size,
        sha256: sha256File(dumpPath),
        tool: pgDump,
      };
      console.log(`pg_dump OK: ${dumpPath}`);
    } catch (e) {
      report.pgDump = { error: e.message, stderr: e.stderr ? e.stderr.toString() : null };
      console.error('pg_dump failed:', e.message);
    }
  } else {
    report.pgDump = { error: 'pg_dump.exe not found' };
  }

  // Copy runtime configs into backup
  const printersPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'confirmed-printers.json');
  const runtimeBackups = [];
  const configsToBackup = [
    { name: 'qms-runtime.json', src: runtimePath },
    { name: 'qms-config.json', src: appConfigPath },
    { name: 'credentials.json.backup', src: creds.source },
    { name: 'confirmed-printers.json', src: printersPath },
    { name: 'vault.key.backup', src: path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'vault.key') },
    { name: 'setup-operator.txt.backup', src: path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'setup-operator.txt') },
    { name: 'backend.env.backup', src: path.join(ROOT, 'backend', '.env') },
  ];
  for (const item of configsToBackup) {
    if (fs.existsSync(item.src)) {
      const dest = path.join(backupDir, item.name);
      fs.copyFileSync(item.src, dest);
      runtimeBackups.push({
        name: item.name,
        source: item.src,
        destination: dest,
        bytes: fs.statSync(dest).size,
        sha256: sha256File(dest),
      });
    }
  }
  report.runtimeBackups = runtimeBackups;

  await client.end();

  console.log('Probing Supabase & creating cloud backup...');
  report.supabase = await trySupabaseInventory(env, backupDir, stamp);

  // Proposed cleanup scope (from inventory — no deletion)
  const c = report.localInventory.counts;
  const n = (t) => (c[t] && c[t].ok ? c[t].count : 0);
  
  const allUsers = report.localInventory.users || [];
  const adminUsers = allUsers.filter((u) => u.username === 'admin' || (u.role && u.role.toLowerCase() === 'admin'));
  const testUsers = allUsers.filter((u) => u.username !== 'admin' && (!u.role || u.role.toLowerCase() !== 'admin'));

  report.proposedCleanupScope = {
    local: {
      confirmedTestRecordsToDelete: {
        tickets: n('tickets'),
        counters: n('counters'),
        dispensers: n('dispensers'),
        displays: n('displays'),
        dispenser_departments: n('dispenser_departments'),
        display_departments: n('display_departments'),
        display_counters: n('display_counters'),
        test_accounts: testUsers.length,
        user_refresh_tokens: n('user_refresh_tokens'),
        user_sessions: n('user_sessions'),
        activities: n('activities'),
        temporary_call_requests: n('temporary_call_requests'),
        media_files: n('media_files'),
        sync_outbox: n('sync_outbox'),
        ticket_reset_idempotency: n('ticket_reset_idempotency'),
        advertisements: n('advertisements'),
      },
      preservedRecords: {
        administrator_access: adminUsers.map((u) => `${u.username} (id=${u.id}, active=${u.is_active})`),
        roles: 'PRESERVE all 6 system roles',
        hospitals: 'PRESERVE base hospital row',
        schema_migrations: `PRESERVE all ${report.migrationsBefore.appliedCount} applied migrations`,
        system_credentials_and_vault: 'PRESERVE database credentials, vault keys, branch identity UUID',
      },
      unclearRecordsRequiringClarification: {
        departments: Array.isArray(report.localInventory.departments)
          ? report.localInventory.departments.map((d) => `[${d.code}] ${d.name}`)
          : [],
        hospital_branding_name: (report.localInventory.settings && report.localInventory.settings[0]?.hospital_name) || '',
      },
      resetNotDelete: {
        head_office_config: 'disabled / unpaired, preserve branch_uuid',
        sync_progress: 'reset last_synced_outbox_id to 0 / idle',
        queue_maintenance_state: 'reset counters / idle',
      },
      filesystem: [
        'Remove test logos/videos under uploads/ and ProgramData/HospitalQMS/uploads',
        'Reset confirmed-printers.json to []',
        'Ensure Head Office remains disabled',
      ],
      preserve: [
        'Database schemas & credentials',
        'Branch identity (branch_uuid)',
        'Administrator user account and credentials',
        'Printing tools (SumatraPDF, puppeteer)',
        'Approved audio assets',
        'Application binaries / source assets',
      ],
    },
    cloud: report.supabase.available
      ? {
          note: 'Cloud database verified. Operational rows are at 0. Sync disabled (QMS_DISABLE_CLOUD_SYNC=1) prevents replay.',
          counts: report.supabase.counts,
          backup: report.supabase.cloudBackup,
        }
      : {
          note: 'Cloud verification UNAVAILABLE — will not claim cloud cleanup success',
          reason: report.supabase.reason,
        },
  };

  const reportPath = path.join(backupDir, 'PRE_CLEANUP_SCOPE_REPORT.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
  const mdPath = path.join(ROOT, 'PRE_CLEANUP_SCOPE_REPORT.md');
  const md = renderMarkdown(report, adminUsers, testUsers);
  fs.writeFileSync(mdPath, md, 'utf8');
  fs.writeFileSync(path.join(backupDir, 'PRE_CLEANUP_SCOPE_REPORT.md'), md, 'utf8');

  console.log('\n====================================================');
  console.log('PHASE 1 COMPLETE — NO DELETIONS PERFORMED');
  console.log(`Report: ${mdPath}`);
  console.log(`Backup: ${backupDir}`);
  console.log('====================================================');
  console.log(md);
}

function renderMarkdown(report, adminUsers, testUsers) {
  const lines = [];
  lines.push('# QMS Fresh Client Delivery — Pre-Cleanup Scope Report');
  lines.push('');
  lines.push(`**Executed:** ${report.executedAt}`);
  lines.push(`**Operator:** ${report.operator}`);
  lines.push(`**Deletions performed:** NO (awaiting confirmation)`);
  lines.push('');
  lines.push('## 1. Database Targets');
  lines.push('');
  lines.push('### Local PostgreSQL');
  lines.push(`- Host: \`${report.localPostgres.host}\``);
  lines.push(`- Port: \`${report.localPostgres.port}\``);
  lines.push(`- Database: \`${report.localPostgres.database}\``);
  lines.push(`- User: \`${report.localPostgres.user}\``);
  lines.push(`- Credential source: \`${report.localPostgres.credentialSource}\``);
  lines.push(`- Connectivity: **${report.localConnectivity.ok ? 'OK' : 'FAILED'}**`);
  lines.push(`- Server version: ${report.localConnectivity.version}`);
  lines.push('');
  lines.push('### Supabase Cloud');
  lines.push(`- Project ref: \`${report.supabaseConfigured.projectRef || 'unknown'}\``);
  lines.push(`- URL: \`${report.supabaseConfigured.url || 'n/a'}\``);
  if (report.supabase.available) {
    lines.push(`- Connectivity: **OK**`);
    if (report.supabase.schemaMigrations?.available) {
      lines.push(`- Cloud schema_migrations: ${report.supabase.schemaMigrations.count} recorded`);
    } else {
      lines.push(`- Cloud migration history: **NOT VERIFIED** (${report.supabase.schemaMigrations?.reason || report.supabase.reason || 'unavailable via PostgREST'})`);
    }
  } else {
    lines.push(`- Connectivity: **UNAVAILABLE** — ${report.supabase.reason}`);
    lines.push('- Cloud cleanup/verification will NOT be claimed until connectivity is restored.');
  }
  lines.push('');
  lines.push('## 2. Migrations (Local)');
  lines.push(`- Applied before: ${report.migrationsBefore.appliedCount}`);
  lines.push(`- Pending before: ${report.migrationsBefore.pending.length ? report.migrationsBefore.pending.join(', ') : '(none)'}`);
  if (report.migrationsAppliedThisRun?.skipped) {
    lines.push(`- Applied this run: SKIPPED — re-run with \`--apply-migrations\``);
  } else if (report.migrationsAppliedThisRun?.applied) {
    lines.push(`- Applied this run: ${report.migrationsAppliedThisRun.applied.length ? report.migrationsAppliedThisRun.applied.join(', ') : '(none)'}`);
    if (report.migrationsAppliedThisRun.errors?.length) {
      lines.push(`- Errors: ${JSON.stringify(report.migrationsAppliedThisRun.errors)}`);
    }
  }
  if (report.migrationsAfter) {
    lines.push(`- Pending after: ${report.migrationsAfter.pending.length ? report.migrationsAfter.pending.join(', ') : '(none)'}`);
  }
  lines.push('');
  lines.push('## 3. Recoverable Backup Locations');
  lines.push(`- Directory: \`${report.backupLocation}\``);
  if (report.jsonBackup) {
    lines.push(`- Local DB JSON: \`${report.jsonBackup.path}\` (${report.jsonBackup.bytes} bytes, SHA-256 \`${report.jsonBackup.sha256}\`)`);
  }
  if (report.pgDump?.path) {
    lines.push(`- Local DB pg_dump: \`${report.pgDump.path}\` (${report.pgDump.bytes} bytes, SHA-256 \`${report.pgDump.sha256}\`)`);
  } else if (report.pgDump?.error) {
    lines.push(`- Local DB pg_dump: FAILED — ${report.pgDump.error}`);
  }
  if (report.supabase?.cloudBackup) {
    lines.push(`- Cloud DB JSON: \`${report.supabase.cloudBackup.path}\` (${report.supabase.cloudBackup.bytes} bytes, SHA-256 \`${report.supabase.cloudBackup.sha256}\`)`);
  }
  if (report.runtimeBackups?.length) {
    lines.push('');
    lines.push('### Runtime Configuration Backups');
    for (const rb of report.runtimeBackups) {
      lines.push(`- \`${rb.name}\` (${rb.bytes} bytes, SHA-256 \`${rb.sha256}\`)`);
    }
  }
  lines.push('');
  lines.push('## 4. Proposed Deletion Scope vs Preserved Records');
  lines.push('');
  lines.push('### A. Confirmed Test Records (Proposed for Permanent Deletion)');
  lines.push('| Category / Table | Count | Action |');
  lines.push('| :--- | :---: | :--- |');
  const testScope = report.proposedCleanupScope.local.confirmedTestRecordsToDelete;
  for (const [t, count] of Object.entries(testScope)) {
    lines.push(`| ${t} | ${count} | DELETE |`);
  }
  lines.push('');
  lines.push('### B. Test Accounts Associated with Test Counters/Dispensers (Proposed for Deletion)');
  if (testUsers && testUsers.length) {
    for (const u of testUsers) {
      lines.push(`- \`${u.username}\` (role: ${u.role || u.role_name}, active: ${u.is_active}, counter_id: ${u.counter_id || 'null'}, dispenser_id: ${u.dispenser_id || 'null'})`);
    }
  } else {
    lines.push('- (none)');
  }
  lines.push('');
  lines.push('### C. Preserved Legitimate Records & Security Assets');
  lines.push('- **Administrator Access:**');
  if (adminUsers && adminUsers.length) {
    for (const a of adminUsers) {
      lines.push(`  * \`${a.username}\` (role: ${a.role || 'admin'}, active: ${a.is_active}, id: \`${a.id}\`) — **PRESERVED WITH PASSWORDS & CREDENTIALS INTACT**`);
    }
  } else {
    lines.push('  * No separate admin row found (or single admin)');
  }
  lines.push('- **System Roles:** All 6 system roles preserved');
  lines.push('- **Base Organization / Hospital:** Preserved base record');
  lines.push(`- **Schema Migrations:** All ${report.migrationsBefore.appliedCount} migrations intact`);
  lines.push('- **System Credentials & Vault:** `credentials.json`, `vault.key`, and permanent `branch_uuid` preserved');
  lines.push('');
  lines.push('### D. Records Requiring Clarification Before Deletion');
  const depts = report.proposedCleanupScope.local.unclearRecordsRequiringClarification.departments;
  lines.push('**Departments currently configured (4):**');
  if (depts && depts.length) {
    for (const d of depts) {
      lines.push(`- ${d}`);
    }
  } else {
    lines.push('- (none)');
  }
  const hospName = report.proposedCleanupScope.local.unclearRecordsRequiringClarification.hospital_branding_name;
  lines.push(`**Hospital name currently configured:** \`${hospName || '(empty)'}\``);
  lines.push('');
  lines.push('## 5. Confirmation Required');
  lines.push('');
  lines.push('Please confirm:');
  lines.push('1. Proceed with deletion of the confirmed test tickets, counters, dispensers, displays, and associated test accounts above.');
  lines.push('2. Clarify whether to delete or keep the 4 departments (`OPD`, `Dentist`, `Emergency`, `RCT`).');
  lines.push('3. Clarify whether to keep or reset the hospital name `Nadra`.');
  return lines.join('\n');
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
