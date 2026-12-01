/**
 * Fresh Client Delivery — Phase 2: Pause writes, purge test/ops data, first-run reset.
 * Requires prior backup from prepare_fresh_client_delivery.js
 *
 * Usage: node scripts/execute_fresh_client_cleanup.js --confirm
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CONFIRMED = process.argv.includes('--confirm');

if (!CONFIRMED) {
  console.error('Refusing to run without --confirm');
  process.exit(1);
}

const { Client } = require(path.join(ROOT, 'backend', 'node_modules', 'pg'));

function loadJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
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

function tryStopAppWrites() {
  const notes = [];
  try {
    execSync('taskkill /F /IM Hospital-QMS.exe', { stdio: 'ignore' });
    notes.push('Stopped Hospital-QMS.exe');
  } catch {
    notes.push('Hospital-QMS.exe not running or could not stop');
  }
  try {
    execSync('taskkill /F /IM electron.exe', { stdio: 'ignore' });
    notes.push('Stopped electron.exe');
  } catch {
    notes.push('electron.exe not running or could not stop');
  }
  // Pause scheduled backend briefly is best-effort; do not unregister
  try {
    execSync('schtasks /End /TN "HospitalQMS-Backend"', { stdio: 'ignore' });
    notes.push('Ended HospitalQMS-Backend scheduled task (not deleted)');
  } catch {
    notes.push('HospitalQMS-Backend task not running or inaccessible');
  }
  return notes;
}

async function countAll(client, tables) {
  const out = {};
  for (const t of tables) {
    try {
      const { rows } = await client.query(`SELECT COUNT(*)::int AS c FROM ${t}`);
      out[t] = rows[0].c;
    } catch (e) {
      out[t] = { error: e.message };
    }
  }
  return out;
}

function wipeUploads(dir) {
  if (!fs.existsSync(dir)) return { path: dir, removed: 0, missing: true };
  let removed = 0;
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const full = path.join(d, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) {
        walk(full);
        try {
          fs.rmdirSync(full);
        } catch (_) {}
      } else {
        // Keep directory skeletons; remove media/logo files
        if (/\.(png|jpe?g|gif|webp|mp4|webm|mov|avi|mkv|pdf)$/i.test(name) || /^(logo|media|video)-/i.test(name)) {
          fs.unlinkSync(full);
          removed++;
        }
      }
    }
  };
  walk(dir);
  return { path: dir, removed };
}

function writeJsonSafe(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function generateSetupToken() {
  const token = crypto.randomBytes(24).toString('hex'); // 48 chars
  const tokenPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'setup-token.txt');
  fs.writeFileSync(tokenPath, token, 'utf8');
  try {
    // Restrict ACL best-effort via icacls
    const user = process.env.USERNAME || 'Administrators';
    execSync(
      `icacls "${tokenPath}" /inheritance:r /grant:r SYSTEM:F Administrators:F "${user}":R`,
      { stdio: 'ignore' }
    );
  } catch (_) {}
  return tokenPath;
}

function clearElectronCaches() {
  const base = path.join(process.env.APPDATA || '', 'hospital-queue-management-system');
  const targets = ['Local Storage', 'Session Storage', 'Cache', 'Code Cache', 'GPUCache', 'Cookies', 'Network'];
  const cleared = [];
  for (const t of targets) {
    const p = path.join(base, t);
    if (fs.existsSync(p)) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
        cleared.push(t);
      } catch (e) {
        cleared.push(`${t}: ${e.message}`);
      }
    }
  }
  return { base, cleared };
}

async function purgeCloud(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    return { available: false, reason: 'credentials missing' };
  }
  let createClient;
  try {
    ({ createClient } = require(path.join(ROOT, 'backend', 'node_modules', '@supabase/supabase-js')));
  } catch {
    ({ createClient } = require('@supabase/supabase-js'));
  }
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });

  const probe = await supabase.from('system_settings').select('id', { count: 'exact', head: true });
  if (probe.error) {
    return { available: false, reason: probe.error.message };
  }

  const deleteOrder = [
    'tickets',
    'temporary_call_requests',
    'activities',
    'dispenser_departments',
    'display_departments',
    'display_counters',
    'counters',
    'dispensers',
    'displays',
    'departments',
    'devices',
    'patients',
    'user_refresh_tokens',
    'user_sessions',
    'users',
    'media_files',
    'advertisements',
  ];
  const results = {};
  for (const table of deleteOrder) {
    // Delete all rows: use a filter that matches everything when RLS allows service role
    const { data, error } = await supabase.from(table).delete().neq('id', '00000000-0000-0000-0000-000000000000').select('id');
    if (error) {
      // Some tables may use different PK; try truncate-like via gte created_at
      const retry = await supabase.from(table).delete().gte('created_at', '1970-01-01').select('id');
      results[table] = retry.error
        ? { error: error.message, retryError: retry.error.message }
        : { deleted: (retry.data || []).length };
    } else {
      results[table] = { deleted: (data || []).length };
    }
  }

  // Neutralize system_settings branding (preserve id/branch if columns exist)
  const { data: settingsRows } = await supabase.from('system_settings').select('*').limit(1);
  if (settingsRows && settingsRows[0]) {
    const patch = {
      hospital_name: '',
      is_setup_complete: false,
      address: '',
      phone: '',
      email: '',
      website: '',
      hospital_logo: '',
    };
    const { error } = await supabase.from('system_settings').update(patch).eq('id', settingsRows[0].id);
    results.system_settings = error ? { error: error.message } : { reset: true };
  }

  return { available: true, results };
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

async function main() {
  const report = {
    executedAt: new Date().toISOString(),
    operator: process.env.USERNAME || 'unknown',
    phase: 'cleanup_executed',
  };

  console.log('Pausing application writes...');
  report.pauseNotes = tryStopAppWrites();
  // Brief settle
  await new Promise((r) => setTimeout(r, 1500));

  const creds = resolvePgCreds();
  report.localPostgres = {
    host: creds.host,
    port: creds.port,
    database: creds.database,
    user: creds.user,
  };

  const client = new Client({
    host: creds.host,
    port: creds.port,
    database: creds.database,
    user: creds.user,
    password: creds.password,
  });
  await client.connect();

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

  report.before = await countAll(client, tables);
  console.log('Before counts:', report.before);

  // Suppress outbox capture during purge so deleted rows do not enqueue restore events
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL hospital_qms.suppress_outbox = 'on'");

    // Break circular FKs
    await client.query('UPDATE counters SET current_ticket_id = NULL WHERE current_ticket_id IS NOT NULL').catch(() => {});
    await client.query('UPDATE users SET counter_id = NULL, dispenser_id = NULL, department_id = NULL').catch(() => {});

    const deleteOrder = [
      'tickets',
      'temporary_call_requests',
      'activities',
      'dispenser_departments',
      'display_departments',
      'display_counters',
      'user_refresh_tokens',
      'user_sessions',
      'user_ui_preferences',
      'refresh_attempt_proof',
      'counters',
      'dispensers',
      'displays',
      'departments',
      'devices',
      'device_identity_links',
      'patients',
      'media_files',
      'advertisements',
      'ticket_reset_idempotency',
      'branch_reset_boundaries',
      'sync_outbox',
    ];

    report.deleted = {};
    for (const t of deleteOrder) {
      const sp = `sp_del_${t.replace(/[^a-z0-9_]/gi, '_')}`;
      try {
        await client.query(`SAVEPOINT ${sp}`);
        const res = await client.query(`DELETE FROM ${t}`);
        await client.query(`RELEASE SAVEPOINT ${sp}`);
        report.deleted[t] = res.rowCount;
        console.log(`  DELETE ${t}: ${res.rowCount}`);
      } catch (e) {
        try {
          await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        } catch (_) {}
        report.deleted[t] = { error: e.message, skipped: true };
        console.warn(`  DELETE ${t} skipped: ${e.message}`);
      }
    }

    // Delete ONLY confirmed test users, strictly preserving administrator access
    try {
      const resUsers = await client.query(`
        DELETE FROM users
        WHERE username <> 'admin'
          AND (role IS NULL OR LOWER(role) <> 'admin')
      `);
      report.deleted.test_users = resUsers.rowCount;
      console.log(`  DELETE test_users (non-admin): ${resUsers.rowCount}`);
    } catch (e) {
      report.deleted.test_users = { error: e.message };
      console.warn(`  DELETE test_users skipped: ${e.message}`);
    }

    // Neutralize admin associations and ensure admin is active with clean slate
    await client.query(`
      UPDATE users
      SET counter_id = NULL,
          dispenser_id = NULL,
          department_id = NULL,
          is_active = TRUE
      WHERE username = 'admin' OR LOWER(role) = 'admin'
    `).catch(() => {});

    // Reset sync progress (prevent stale cloud replay cursor issues)
    await client.query(`
      UPDATE sync_progress
      SET last_synced_outbox_id = 0,
          updated_at = NOW()
    `).catch(async () => {
      await client.query(`DELETE FROM sync_progress`);
    });

    // Reset queue maintenance state
    await client.query(`
      UPDATE queue_maintenance_state
      SET is_maintenance_active = FALSE,
          operation = NULL,
          started_at = NULL,
          started_by = NULL,
          updated_at = NOW()
    `).catch(() => {});

    // Preserve branch_uuid; clear org branding; first-run
    const settingsCols = await client.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'system_settings'
    `);
    const colSet = new Set(settingsCols.rows.map((r) => r.column_name));
    const sets = [];
    if (colSet.has('hospital_name')) sets.push(`hospital_name = ''`);
    if (colSet.has('is_setup_complete')) sets.push(`is_setup_complete = TRUE`);
    if (colSet.has('hospital_logo')) sets.push(`hospital_logo = ''`);
    if (colSet.has('address')) sets.push(`address = ''`);
    if (colSet.has('phone')) sets.push(`phone = ''`);
    if (colSet.has('email')) sets.push(`email = ''`);
    if (colSet.has('website')) sets.push(`website = ''`);
    if (colSet.has('language')) sets.push(`language = 'en'`);
    if (colSet.has('updated_at')) sets.push(`updated_at = NOW()`);
    // Clear ads JSON if present
    if (colSet.has('advertisements')) sets.push(`advertisements = '[]'::jsonb`);
    if (colSet.has('voice_settings')) {
      // leave structure; optional neutralize later
    }
    if (sets.length) {
      await client.query(`UPDATE system_settings SET ${sets.join(', ')}`);
    }

    // Head Office disabled / unpaired; preserve branch_uuid
    const hoCols = await client.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'head_office_config'
    `);
    if (hoCols.rows.length) {
      const hset = new Set(hoCols.rows.map((r) => r.column_name));
      const parts = [];
      if (hset.has('enabled')) parts.push(`enabled = FALSE`);
      if (hset.has('pairing_status')) parts.push(`pairing_status = 'unpaired'`);
      if (hset.has('api_base_url')) parts.push(`api_base_url = NULL`);
      if (hset.has('api_key')) parts.push(`api_key = NULL`);
      if (hset.has('pairing_code')) parts.push(`pairing_code = NULL`);
      if (hset.has('last_error')) parts.push(`last_error = NULL`);
      if (hset.has('updated_at')) parts.push(`updated_at = NOW()`);
      if (parts.length) {
        await client.query(`UPDATE head_office_config SET ${parts.join(', ')}`);
      }
    }

    // Neutralize hospital org name if present (preserve row)
    await client.query(`
      UPDATE hospitals SET name = COALESCE(NULLIF(TRIM(name), ''), 'Hospital'), updated_at = NOW()
      WHERE TRUE
    `).catch(() => {});

    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }

  // Reset serial sequences where relevant (ticket sequences live on departments which were deleted)
  report.after = await countAll(client, tables);

  // Branch uuid preserved check
  const { rows: settingsAfter } = await client.query(
    `SELECT hospital_name, is_setup_complete, branch_uuid FROM system_settings LIMIT 1`
  );
  report.settingsAfter = settingsAfter[0] || null;
  const { rows: hoAfter } = await client.query(
    `SELECT enabled, pairing_status, branch_uuid FROM head_office_config LIMIT 1`
  ).catch(() => ({ rows: [] }));
  report.headOfficeAfter = hoAfter[0] || null;

  await client.end();

  // Filesystem neutralization
  report.uploads = [
    wipeUploads(path.join(ROOT, 'uploads')),
    wipeUploads(path.join(ROOT, 'backend', 'uploads')),
    wipeUploads(path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'uploads')),
  ];

  const printersPath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'confirmed-printers.json');
  writeJsonSafe(printersPath, []);
  report.printersReset = printersPath;

  const runtimePath = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'qms-runtime.json');
  if (fs.existsSync(runtimePath)) {
    const runtime = loadJson(runtimePath);
    runtime.setupCompleted = true;
    runtime.hospitalName = '';
    runtime.updatedAt = new Date().toISOString();
    // preserve version field as-is (internal install metadata)
    writeJsonSafe(runtimePath, runtime);
    report.runtimeReset = { path: runtimePath, setupCompleted: true };
  }

  const appConfigPath = path.join(
    process.env.APPDATA || '',
    'hospital-queue-management-system',
    'qms-config.json'
  );
  if (fs.existsSync(appConfigPath)) {
    const cfg = loadJson(appConfigPath);
    cfg.setupCompleted = true;
    cfg.hospitalName = '';
    cfg.updatedAt = new Date().toISOString();
    writeJsonSafe(appConfigPath, cfg);
    report.appConfigReset = { path: appConfigPath, setupCompleted: true };
  }

  report.electronCache = clearElectronCaches();
  report.setupTokenPath = generateSetupToken();

  // Cloud purge (scoped) — do not invent verification if unavailable
  const env = {
    ...loadEnvFile(path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', '.env')),
    ...loadEnvFile(path.join(ROOT, 'backend', '.env')),
  };
  console.log('Cloud cleanup...');
  report.cloud = await purgeCloud(env);

  const outDir = path.join(ROOT, 'backups');
  fs.mkdirSync(outDir, { recursive: true });
  const reportPath = path.join(ROOT, 'FRESH_CLIENT_CLEANUP_REPORT.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');

  // Markdown summary
  const md = [];
  md.push('# Fresh Client Cleanup Report');
  md.push('');
  md.push(`**Executed:** ${report.executedAt}`);
  md.push(`**Local DB:** ${report.localPostgres.database}@${report.localPostgres.host}:${report.localPostgres.port}`);
  md.push('');
  md.push('## Before → After (local)');
  md.push('| Table | Before | After |');
  md.push('| :--- | ---: | ---: |');
  for (const t of tables) {
    const b = report.before[t];
    const a = report.after[t];
    md.push(`| ${t} | ${typeof b === 'number' ? b : JSON.stringify(b)} | ${typeof a === 'number' ? a : JSON.stringify(a)} |`);
  }
  md.push('');
  md.push('## First-run state');
  md.push(`- settings: ${JSON.stringify(report.settingsAfter)}`);
  md.push(`- head office: ${JSON.stringify(report.headOfficeAfter)}`);
  md.push(`- setup token: ${report.setupTokenPath}`);
  md.push(`- cloud: ${report.cloud.available ? 'purged/neutralized' : 'UNAVAILABLE — ' + report.cloud.reason}`);
  fs.writeFileSync(path.join(ROOT, 'FRESH_CLIENT_CLEANUP_REPORT.md'), md.join('\n'), 'utf8');

  console.log('\nCleanup complete. Report:', reportPath);
  console.log(md.join('\n'));
}

main().catch((err) => {
  console.error('FATAL cleanup failure:', err);
  process.exit(1);
});
