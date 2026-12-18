'use strict';

/**
 * Isolated Disposable-Cluster Regression Suite for Migration 047 & install-pg.ps1
 *
 * Covers on ephemeral PG 15.19 clusters in os.tmpdir():
 *   1. Fresh installation + non-admin startup & re-run handover via install-pg.ps1 (-AllowNonAdmin)
 *   2. Pre-047 (001..046 + seeded operational rows) upgrade + non-admin startup via install-pg.ps1
 *   3. Mixed-role shared PG cluster isolation (qms_app, qms_lahore_dev, qms_peshawar_dev, unauthorized role)
 *   4. Superuser-owned databases & removal of unsafe DB-owner fallback on unmapped/mixed-role DBs
 *   5. Explicit Stage 10 migration classification & single-execution check (non-idempotent 048 + comment keywords)
 *
 * NEVER touches ProgramData, production PostgreSQL ports (5432-5435), or Supabase.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { Pool } = require('../backend/node_modules/pg');

const Migrator = require('../backend/db/migrator');
const supervisorKeyService = require('../backend/services/supervisorKeyService');

const ROOT = path.resolve(__dirname, '..');
const PG_BIN_DIR = path.join(ROOT, 'installer', 'postgresql', 'pgsql', 'bin');
const MIGRATIONS_DIR = path.join(ROOT, 'backend', 'db', 'migrations');
const INSTALL_PG_PS1 = path.join(ROOT, 'installer', 'postgresql', 'install-pg.ps1');

const INITDB_EXE = path.join(PG_BIN_DIR, 'initdb.exe');
const PG_CTL_EXE = path.join(PG_BIN_DIR, 'pg_ctl.exe');
const PSQL_EXE = path.join(PG_BIN_DIR, 'psql.exe');

const FN_SIG = 'fn_supervisor_override_sequence_reset(uuid,uuid,text,text,uuid,bigint,bigint,uuid,character varying,character varying)';

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err && err.stack ? err.stack : err}`);
    failed += 1;
  }
}

function getEphemeralPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function canListenPort(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true));
    });
  });
}

async function pickFreeBoundedPort(startPort = 5439, endPort = 5445) {
  for (let p = endPort; p >= startPort; p -= 1) {
    if (await canListenPort(p)) return p;
  }
  throw new Error(`No free bounded installer test port available in ${startPort}..${endPort}`);
}

function stopCluster(dataDir) {
  if (!dataDir || !fs.existsSync(dataDir)) return;
  const pidFile = path.join(dataDir, 'postmaster.pid');
  if (!fs.existsSync(pidFile)) return;
  try {
    execFileSync(PG_CTL_EXE, ['-D', dataDir, '-m', 'fast', '-w', 'stop'], {
      stdio: 'ignore',
      timeout: 15000,
      windowsHide: true,
    });
  } catch (_) {
    try {
      execFileSync(PG_CTL_EXE, ['-D', dataDir, '-m', 'immediate', '-w', 'stop'], {
        stdio: 'ignore',
        timeout: 10000,
        windowsHide: true,
      });
    } catch (_) {}
  }
}

function cleanupTempDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch (_) {}
}

function runInstallPg({ dataDir, port, credsPath, runtimePath, logPath, consolidatedLog, migrationsDir = MIGRATIONS_DIR }) {
  const args = [
    '-ExecutionPolicy', 'Bypass',
    '-NoProfile',
    '-NonInteractive',
    '-File', INSTALL_PG_PS1,
    '-PgBinDir', PG_BIN_DIR,
    '-MigrationsDir', migrationsDir,
    '-DataDir', dataDir,
    '-Port', String(port),
    '-ServiceName', `QmsTestSvc-${process.pid}-${port}`,
    '-CredentialsPath', credsPath,
    '-RuntimeConfigPath', runtimePath,
    '-LogPath', logPath,
    '-AllowNonAdmin',
  ];

  return spawnSync('powershell.exe', args, {
    encoding: 'utf8',
    timeout: 180000,
    windowsHide: true,
    env: {
      ...process.env,
      QMS_CONSOLIDATED_LOG: consolidatedLog,
      QMS_ALLOW_NON_ADMIN: '1',
      QMS_DISABLE_CLOUD_SYNC: '1',
    },
  });
}

function listOrderedMigrations(maxFilename = null, migrationsDir = MIGRATIONS_DIR) {
  return fs.readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql') && !f.startsWith('rollback_') && !f.includes('_rollback') && !f.includes('preflight'))
    .filter((f) => !maxFilename || f <= maxFilename)
    .sort();
}

async function applyPre047AsAppRole(appPool, migrationsDir = MIGRATIONS_DIR) {
  await appPool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id SERIAL PRIMARY KEY,
      filename TEXT NOT NULL UNIQUE,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      checksum TEXT
    );
  `);
  const pre047 = listOrderedMigrations('046_database_trusted_supervisor_override.sql', migrationsDir);
  assert.ok(pre047.length >= 40, 'Expected pre-047 baseline migrations');
  for (const f of pre047) {
    const sql = fs.readFileSync(path.join(migrationsDir, f), 'utf8');
    const hash = crypto.createHash('md5').update(sql).digest('hex');
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [f, hash]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  }
}

function assertCleanPgLogNoMigrationErrors(dataDir) {
  const pgLogFile = path.join(dataDir, 'postgres.log');
  if (!fs.existsSync(pgLogFile)) return;
  const text = fs.readFileSync(pgLogFile, 'utf8');
  assert.ok(
    !text.includes('permission denied to create role'),
    `postgres.log must not show migration 047 attempted as unprivileged qms_app:\n${text}`
  );
  assert.ok(
    !text.includes('must be owner of table qms_supervisor_override'),
    `postgres.log must not show failed duplicate 047 execution as non-superuser:\n${text}`
  );
}

async function assertDirectCallDenied42501(rolePool, roleLabel) {
  let errCode = null;
  try {
    await rolePool.query(
      `SELECT fn_supervisor_override_sequence_reset(
        $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
      )`,
      [
        crypto.randomUUID(),
        crypto.randomUUID(),
        'OVERRIDE ACTIVE TICKETS',
        'Unauthorized call probe',
        crypto.randomUUID(),
        1700000000,
        1700000180,
        crypto.randomUUID(),
        'missing-key',
        '00'.repeat(32),
      ]
    );
  } catch (e) {
    errCode = e.code;
  }
  assert.strictEqual(errCode, '42501', `${roleLabel} live call to fn_supervisor_override_sequence_reset must fail with 42501`);
}

async function verifyM23H2SecurityModel({ superPool, appPool, appRoleName, unexpectedRoles = [], disallowedExecRoles = [] }) {
  // 1. qms_security_owner attributes: NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
  const { rows: secRoleRows } = await superPool.query(`
    SELECT rolname, rolcanlogin, rolinherit, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
    FROM pg_roles WHERE rolname = 'qms_security_owner'
  `);
  assert.strictEqual(secRoleRows.length, 1, 'qms_security_owner must exist');
  assert.strictEqual(secRoleRows[0].rolcanlogin, false, 'qms_security_owner must be NOLOGIN');
  assert.strictEqual(secRoleRows[0].rolinherit, false, 'qms_security_owner must be NOINHERIT');
  assert.strictEqual(secRoleRows[0].rolsuper, false, 'qms_security_owner must be NOSUPERUSER');
  assert.strictEqual(secRoleRows[0].rolcreatedb, false, 'qms_security_owner must be NOCREATEDB');
  assert.strictEqual(secRoleRows[0].rolcreaterole, false, 'qms_security_owner must be NOCREATEROLE');

  // 2. App role attributes: unprivileged LOGIN role, not member of qms_security_owner
  const { rows: appRoleRows } = await superPool.query(`
    SELECT rolname, rolcanlogin, rolsuper, rolcreaterole, rolbypassrls
    FROM pg_roles WHERE rolname = $1
  `, [appRoleName]);
  assert.strictEqual(appRoleRows.length, 1, `Role ${appRoleName} must exist`);
  assert.strictEqual(appRoleRows[0].rolcanlogin, true, `${appRoleName} must be LOGIN`);
  assert.strictEqual(appRoleRows[0].rolsuper, false, `${appRoleName} must NOT be SUPERUSER`);
  assert.strictEqual(appRoleRows[0].rolcreaterole, false, `${appRoleName} must NOT have CREATEROLE`);
  assert.strictEqual(appRoleRows[0].rolbypassrls, false, `${appRoleName} must NOT have BYPASSRLS`);

  const { rows: membershipRows } = await superPool.query(`
    SELECT 1
    FROM pg_auth_members m
    JOIN pg_roles r ON r.oid = m.roleid
    JOIN pg_roles mem ON mem.oid = m.member
    WHERE r.rolname = 'qms_security_owner' AND mem.rolname = $1
  `, [appRoleName]);
  assert.strictEqual(membershipRows.length, 0, `${appRoleName} must NOT be a member of qms_security_owner`);

  for (const rName of unexpectedRoles) {
    const { rows: extra } = await superPool.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [rName]);
    assert.strictEqual(extra.length, 0, `Unexpected role ${rName} must not be required or created`);
  }

  // 3. SET ROLE qms_security_owner as app role must fail with 42501
  let setRoleErr = null;
  try {
    await appPool.query('SET ROLE qms_security_owner');
  } catch (e) {
    setRoleErr = e.code;
  }
  assert.strictEqual(setRoleErr, '42501', `${appRoleName} must NOT be able to SET ROLE qms_security_owner`);

  // 4. Protected security tables owned by qms_security_owner and zero privileges for app role & PUBLIC
  const protectedTables = [
    'qms_supervisor_override_keys',
    'qms_supervisor_override_nonces',
    'qms_supervisor_override_active_overrides',
    'qms_supervisor_override_authorizations',
  ];

  const { rows: ownerRows } = await superPool.query(`
    SELECT tablename, tableowner
    FROM pg_tables
    WHERE schemaname = 'public' AND tablename = ANY($1)
  `, [protectedTables]);
  assert.strictEqual(ownerRows.length, protectedTables.length, 'All 4 protected tables must exist');
  for (const row of ownerRows) {
    assert.strictEqual(row.tableowner, 'qms_security_owner', `${row.tablename} must be owned by qms_security_owner`);
  }

  for (const tbl of protectedTables) {
    const { rows: privRows } = await superPool.query(`
      SELECT
        has_table_privilege($1, $2, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS app_has,
        has_table_privilege('public', $2, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS pub_has
    `, [appRoleName, `public.${tbl}`]);
    assert.strictEqual(privRows[0].app_has, false, `${appRoleName} must have NO table privileges on ${tbl}`);
    assert.strictEqual(privRows[0].pub_has, false, `PUBLIC must have NO table privileges on ${tbl}`);

    let selectErr = null;
    try {
      await appPool.query(`SELECT 1 FROM public.${tbl} LIMIT 1`);
    } catch (e) {
      selectErr = e.code;
    }
    assert.strictEqual(selectErr, '42501', `Direct SELECT by ${appRoleName} on ${tbl} must fail with 42501`);
  }

  let insErr = null;
  try {
    await appPool.query("INSERT INTO public.qms_supervisor_override_keys (key_id, key_secret, status) VALUES ('k', 's', 'active')");
  } catch (e) {
    insErr = e.code;
  }
  assert.strictEqual(insErr, '42501', `Direct INSERT by ${appRoleName} into override keys must fail with 42501`);

  // 5. Function ownership, SECURITY DEFINER, search_path, and strict EXECUTE permissions
  const { rows: fnRows } = await superPool.query(`
    SELECT p.proname, r.rolname AS owner_name, p.prosecdef, p.proconfig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_roles r ON r.oid = p.proowner
    WHERE n.nspname = 'public'
      AND p.proname IN ('fn_check_sequence_reset_active_tickets', 'fn_supervisor_override_sequence_reset')
  `);
  assert.strictEqual(fnRows.length, 2, 'Exactly 2 hardened functions must exist (046 6-arg overload must be dropped)');
  for (const fn of fnRows) {
    assert.strictEqual(fn.owner_name, 'qms_security_owner', `${fn.proname} must be owned by qms_security_owner`);
    assert.strictEqual(fn.prosecdef, true, `${fn.proname} must be SECURITY DEFINER`);
    assert.ok(
      Array.isArray(fn.proconfig) && fn.proconfig.some((c) => c === 'search_path=pg_catalog, public'),
      `${fn.proname} must pin search_path = pg_catalog, public`
    );
  }

  const { rows: execPrivRows } = await superPool.query(`
    SELECT
      has_function_privilege('public', $2, 'EXECUTE') AS pub_exec,
      has_function_privilege($1, $2, 'EXECUTE') AS app_exec
  `, [appRoleName, `public.${FN_SIG}`]);
  assert.strictEqual(execPrivRows[0].pub_exec, false, 'PUBLIC must NOT have EXECUTE on fn_supervisor_override_sequence_reset');
  assert.strictEqual(execPrivRows[0].app_exec, true, `${appRoleName} MUST have EXECUTE on fn_supervisor_override_sequence_reset`);

  for (const otherRole of disallowedExecRoles) {
    const { rows: otherExecRows } = await superPool.query(
      'SELECT has_function_privilege($1, $2, $3) AS has_exec',
      [otherRole, `public.${FN_SIG}`, 'EXECUTE']
    );
    assert.strictEqual(otherExecRows[0].has_exec, false, `Other role ${otherRole} must NOT have EXECUTE in ${appRoleName} DB`);
  }

  // Arbitrary unauthorized role cannot execute fn_supervisor_override_sequence_reset
  await superPool.query("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qms_unauth_probe') THEN CREATE ROLE qms_unauth_probe WITH NOLOGIN; END IF; END $$;");
  try {
    const { rows: unauthRows } = await superPool.query(
      'SELECT has_function_privilege($1, $2, $3) AS has_exec',
      ['qms_unauth_probe', `public.${FN_SIG}`, 'EXECUTE']
    );
    assert.strictEqual(unauthRows[0].has_exec, false, 'Unauthorized role must NOT have EXECUTE privilege');
  } finally {
    await superPool.query('DROP ROLE IF EXISTS qms_unauth_probe');
  }

  // 6. Real functional supervisor override invocation as app role
  const keyId = `test-key-${crypto.randomBytes(6).toString('hex')}`;
  const keySecret = crypto.randomBytes(32);
  await superPool.query(
    "INSERT INTO public.qms_supervisor_override_keys (key_id, key_secret, status) VALUES ($1, $2, 'active')",
    [keyId, keySecret]
  );

  const testDeptId = crypto.randomUUID();
  const testAdminId = crypto.randomUUID();
  const testTicketId = crypto.randomUUID();
  const prefix = `T${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

  await appPool.query(
    `INSERT INTO public.users (id, username, password, role, is_active)
     VALUES ($1, $2, 'test-hash', 'admin', TRUE)`,
    [testAdminId, `admin_${crypto.randomBytes(4).toString('hex')}`]
  );
  await appPool.query(
    `INSERT INTO public.departments (id, name, code, prefix, current_sequence, active)
     VALUES ($1, $2, $3, $4, 3, TRUE)`,
    [testDeptId, `Dept-${prefix}`, `CODE-${prefix}`, prefix]
  );
  await appPool.query(
    `INSERT INTO public.tickets (id, ticket_number, department_id, status, priority)
     VALUES ($1, $2, $3, 'called', 'normal')`,
    [testTicketId, `${prefix}-001`, testDeptId]
  );

  let directResetErr = null;
  try {
    await appPool.query('UPDATE public.departments SET current_sequence = 0 WHERE id = $1', [testDeptId]);
  } catch (e) {
    directResetErr = e.code;
  }
  assert.strictEqual(directResetErr, '23514', 'Trigger must block unverified direct sequence reset with active ticket');

  const nowEpoch = Math.floor(Date.now() / 1000);
  const badReqId = crypto.randomUUID();
  const badNonce = crypto.randomUUID();
  let badHmacErr = null;
  try {
    await appPool.query(
      `SELECT fn_supervisor_override_sequence_reset(
        $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
      )`,
      [testDeptId, testAdminId, 'OVERRIDE ACTIVE TICKETS', 'Bad HMAC verification check', badReqId, nowEpoch, nowEpoch + 180, badNonce, keyId, 'ff'.repeat(32)]
    );
  } catch (e) {
    badHmacErr = e.code;
  }
  assert.strictEqual(badHmacErr, '42501', 'Forged/tampered HMAC must fail with 42501');

  const goodReqId = crypto.randomUUID();
  const goodNonce = crypto.randomUUID();
  const reason = 'Verified M2.3-H2 override after migration 047';
  const payload = supervisorKeyService.buildCanonicalPayload({
    adminId: testAdminId,
    departmentId: testDeptId,
    requestId: goodReqId,
    confirmation: 'OVERRIDE ACTIVE TICKETS',
    reason,
    issuedAt: nowEpoch,
    expiresAt: nowEpoch + 180,
    nonce: goodNonce,
  });
  const sig = supervisorKeyService.signPayload(keySecret, payload);

  const overrideRes = await appPool.query(
    `SELECT fn_supervisor_override_sequence_reset(
      $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::bigint, $7::bigint, $8::uuid, $9::varchar, $10::varchar
    ) AS result`,
    [testDeptId, testAdminId, 'OVERRIDE ACTIVE TICKETS', reason, goodReqId, nowEpoch, nowEpoch + 180, goodNonce, keyId, sig]
  );
  assert.strictEqual(overrideRes.rows[0].result.success, true, 'Authenticated HMAC supervisor override must succeed as app role');

  const { rows: postResetDept } = await appPool.query('SELECT current_sequence FROM public.departments WHERE id = $1', [testDeptId]);
  assert.strictEqual(Number(postResetDept[0].current_sequence), 0, 'Department sequence must be reset to 0 after valid override');
}

(async () => {
  console.log('=== Migration 047 & install-pg.ps1 Isolated Disposable Cluster Tests ===');
  assert.ok(fs.existsSync(INITDB_EXE), `initdb.exe missing at ${INITDB_EXE}`);
  assert.ok(fs.existsSync(PG_CTL_EXE), `pg_ctl.exe missing at ${PG_CTL_EXE}`);
  assert.ok(fs.existsSync(PSQL_EXE), `psql.exe missing at ${PSQL_EXE}`);

  // ---------------------------------------------------------------------------
  // 1. Fresh Installation + Non-Admin Detached Startup & Idempotent Re-Run
  // ---------------------------------------------------------------------------
  await runTest('1. Fresh install & non-admin startup via install-pg.ps1 runs cleanly once per migration', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-mig047-fresh-'));
    const dataDir = path.join(tmpRoot, 'pgdata');
    const credsPath = path.join(tmpRoot, 'credentials.json');
    const runtimePath = path.join(tmpRoot, 'qms-runtime.json');
    const logPath = path.join(tmpRoot, 'pg-install.log');
    const consolidatedLog = path.join(tmpRoot, 'install.log');
    let superPool = null;
    let appPool = null;

    try {
      const port = await pickFreeBoundedPort(5440, 5445);
      const res = runInstallPg({ dataDir, port, credsPath, runtimePath, logPath, consolidatedLog });
      assert.strictEqual(res.status, 0, `install-pg.ps1 failed (exit=${res.status}):\n${res.stdout}\n${res.stderr}\n${fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''}`);
      assertCleanPgLogNoMigrationErrors(dataDir);

      // Verify idempotent non-admin re-run against the already-running detached cluster
      const rerunRes = runInstallPg({ dataDir, port, credsPath, runtimePath, logPath, consolidatedLog });
      assert.strictEqual(rerunRes.status, 0, `Idempotent non-admin re-run failed (exit=${rerunRes.status}):\n${rerunRes.stdout}\n${rerunRes.stderr}`);
      assertCleanPgLogNoMigrationErrors(dataDir);

      const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      assert.strictEqual(creds.user, 'qms_app');
      assert.strictEqual(creds.database, 'hospital_qms');
      assert.strictEqual(Number(creds.port), port);

      superPool = new Pool({ host: '127.0.0.1', port, database: 'hospital_qms', user: 'postgres', password: creds.password, max: 5 });
      appPool = new Pool({ host: '127.0.0.1', port, database: 'hospital_qms', user: 'qms_app', password: creds.password, max: 5 });

      const expectedMigrations = listOrderedMigrations();
      const { rows: migRows } = await appPool.query('SELECT filename FROM schema_migrations ORDER BY filename');
      assert.strictEqual(migRows.length, expectedMigrations.length, 'Every forward migration must be recorded once');
      assert.ok(migRows.some((r) => r.filename === '047_privileged_authorization_cryptographic_trust.sql'), '047 must be recorded');

      const { rows: appOwners } = await appPool.query(`
        SELECT tablename, tableowner FROM pg_tables
        WHERE schemaname = 'public' AND tablename IN ('hospitals', 'system_settings', 'departments', 'users', 'tickets', 'schema_migrations')
      `);
      assert.strictEqual(appOwners.length, 6);
      for (const row of appOwners) {
        assert.strictEqual(row.tableowner, 'qms_app', `App table ${row.tablename} must remain owned by qms_app`);
      }

      const migCheck = await new Migrator(appPool, MIGRATIONS_DIR).migrate();
      assert.deepStrictEqual(migCheck.errors, [], 'Migrator re-run as qms_app must have zero errors');
      assert.deepStrictEqual(migCheck.applied, [], 'Migrator re-run must have zero pending migrations');

      await verifyM23H2SecurityModel({
        superPool,
        appPool,
        appRoleName: 'qms_app',
        unexpectedRoles: ['qms_lahore_dev'],
      });
    } finally {
      if (appPool) await appPool.end().catch(() => {});
      if (superPool) await superPool.end().catch(() => {});
      stopCluster(dataDir);
      cleanupTempDir(tmpRoot);
    }
  });

  // ---------------------------------------------------------------------------
  // 2. Upgrade from Pre-047 Database (001..046 + seeded rows) + Non-Admin Startup
  // ---------------------------------------------------------------------------
  await runTest('2. Upgrade pre-047 cluster (001..046 + existing rows) via install-pg.ps1 preserves data & applies 047 cleanly', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-mig047-upgrade-'));
    const dataDir = path.join(tmpRoot, 'pgdata');
    const credsPath = path.join(tmpRoot, 'credentials.json');
    const runtimePath = path.join(tmpRoot, 'qms-runtime.json');
    const logPath = path.join(tmpRoot, 'pg-install.log');
    const consolidatedLog = path.join(tmpRoot, 'install.log');
    const pwFile = path.join(tmpRoot, 'pg.pw');
    const pgLog = path.join(tmpRoot, 'pre047-pg.log');
    const appPassword = `Pre047_${crypto.randomBytes(12).toString('hex')}`;
    const port = await pickFreeBoundedPort(5439, 5445);

    let seedAppPool = null;
    let postSuperPool = null;
    let postAppPool = null;

    const existingHospitalId = crypto.randomUUID();
    const existingDeptId = crypto.randomUUID();
    const existingAdminId = crypto.randomUUID();
    const existingTicketId = crypto.randomUUID();

    try {
      fs.writeFileSync(pwFile, appPassword, { encoding: 'utf8' });
      execFileSync(INITDB_EXE, ['-D', dataDir, '-U', 'postgres', '-A', 'md5', '-E', 'UTF8', `--pwfile=${pwFile}`], {
        stdio: 'ignore',
        timeout: 30000,
        windowsHide: true,
      });
      fs.unlinkSync(pwFile);

      fs.appendFileSync(path.join(dataDir, 'postgresql.conf'), `\nlisten_addresses = '127.0.0.1'\nport = ${port}\n`, 'utf8');
      fs.writeFileSync(path.join(dataDir, 'pg_hba.conf'), 'host all all 127.0.0.1/32 md5\nhost all all ::1/128 md5\n', 'utf8');

      execFileSync(PG_CTL_EXE, ['-D', dataDir, '-l', pgLog, '-o', `-p ${port}`, '-w', 'start'], {
        stdio: 'ignore',
        timeout: 20000,
        windowsHide: true,
      });

      const escapedPw = appPassword.replace(/'/g, "''");
      execFileSync(PSQL_EXE, [
        '-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', 'postgres',
        '-v', 'ON_ERROR_STOP=1',
        '-c', `CREATE ROLE qms_app WITH LOGIN PASSWORD '${escapedPw}' CREATEDB;`,
        '-c', 'CREATE DATABASE hospital_qms OWNER qms_app;',
        '-c', 'GRANT ALL PRIVILEGES ON DATABASE hospital_qms TO qms_app;',
      ], {
        stdio: 'ignore',
        timeout: 15000,
        windowsHide: true,
        env: { ...process.env, PGPASSWORD: appPassword },
      });

      seedAppPool = new Pool({ host: '127.0.0.1', port, database: 'hospital_qms', user: 'qms_app', password: appPassword, max: 5 });
      await applyPre047AsAppRole(seedAppPool);

      await seedAppPool.query("INSERT INTO hospitals (id, name, code) VALUES ($1, 'IBCC Legacy Branch', 'IBCC-PRE047')", [existingHospitalId]);
      await seedAppPool.query("INSERT INTO system_settings (hospital_id, hospital_name, is_setup_complete) VALUES ($1, 'IBCC Legacy Branch', TRUE)", [existingHospitalId]);
      await seedAppPool.query("INSERT INTO users (id, username, password, role, is_active) VALUES ($1, 'legacy_admin', 'hash', 'admin', TRUE)", [existingAdminId]);
      await seedAppPool.query("INSERT INTO departments (id, name, code, prefix, current_sequence, active) VALUES ($1, 'Attestation Desk', 'ATTEST-LEGACY', 'AT', 14, TRUE)", [existingDeptId]);
      await seedAppPool.query("INSERT INTO tickets (id, ticket_number, department_id, status, priority) VALUES ($1, 'AT-014', $2, 'serving', 'normal')", [existingTicketId, existingDeptId]);

      const { rows: preOwner } = await seedAppPool.query(
        "SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'qms_supervisor_override_authorizations'"
      );
      assert.strictEqual(preOwner[0].tableowner, 'qms_app');
      const { rows: preSec } = await seedAppPool.query("SELECT 1 FROM pg_roles WHERE rolname = 'qms_security_owner'");
      assert.strictEqual(preSec.length, 0);

      await seedAppPool.end();
      seedAppPool = null;
      stopCluster(dataDir);

      fs.writeFileSync(credsPath, JSON.stringify({ host: '127.0.0.1', port, database: 'hospital_qms', user: 'qms_app', password: appPassword }, null, 2), 'utf8');
      fs.writeFileSync(runtimePath, JSON.stringify({ role: 'server', databasePort: port, serverPort: 5200 }, null, 2), 'utf8');

      const upgRes = runInstallPg({ dataDir, port, credsPath, runtimePath, logPath, consolidatedLog });
      assert.strictEqual(upgRes.status, 0, `Upgrade install-pg.ps1 failed (exit=${upgRes.status}):\n${upgRes.stdout}\n${upgRes.stderr}\n${fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''}`);
      assertCleanPgLogNoMigrationErrors(dataDir);

      postSuperPool = new Pool({ host: '127.0.0.1', port, database: 'hospital_qms', user: 'postgres', password: appPassword, max: 5 });
      postAppPool = new Pool({ host: '127.0.0.1', port, database: 'hospital_qms', user: 'qms_app', password: appPassword, max: 5 });

      const { rows: hRows } = await postAppPool.query('SELECT name, code FROM hospitals WHERE id = $1', [existingHospitalId]);
      assert.strictEqual(hRows.length, 1);
      assert.strictEqual(hRows[0].name, 'IBCC Legacy Branch');

      const { rows: sRows } = await postAppPool.query('SELECT hospital_name, is_setup_complete FROM system_settings WHERE hospital_id = $1', [existingHospitalId]);
      assert.strictEqual(sRows.length, 1);
      assert.strictEqual(sRows[0].is_setup_complete, true);

      const { rows: dRows } = await postAppPool.query('SELECT name, prefix, current_sequence FROM departments WHERE id = $1', [existingDeptId]);
      assert.strictEqual(dRows.length, 1);
      assert.strictEqual(Number(dRows[0].current_sequence), 14);

      const { rows: tRows } = await postAppPool.query('SELECT ticket_number, status FROM tickets WHERE id = $1', [existingTicketId]);
      assert.strictEqual(tRows.length, 1);
      assert.strictEqual(tRows[0].ticket_number, 'AT-014');
      assert.strictEqual(tRows[0].status, 'serving');

      const { rows: mig047 } = await postAppPool.query(
        "SELECT filename FROM schema_migrations WHERE filename = '047_privileged_authorization_cryptographic_trust.sql'"
      );
      assert.strictEqual(mig047.length, 1, 'Migration 047 must be recorded after upgrade');

      await verifyM23H2SecurityModel({
        superPool: postSuperPool,
        appPool: postAppPool,
        appRoleName: 'qms_app',
        unexpectedRoles: ['qms_lahore_dev'],
      });
    } finally {
      if (seedAppPool) await seedAppPool.end().catch(() => {});
      if (postAppPool) await postAppPool.end().catch(() => {});
      if (postSuperPool) await postSuperPool.end().catch(() => {});
      stopCluster(dataDir);
      cleanupTempDir(tmpRoot);
    }
  });

  // ---------------------------------------------------------------------------
  // 3. Mixed-Role Shared Cluster Isolation (all 3 branch roles + intruder present)
  // ---------------------------------------------------------------------------
  await runTest('3. Mixed-role shared cluster grants EXECUTE strictly to designated role per database', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-mig047-mixed-'));
    const dataDir = path.join(tmpRoot, 'pgdata');
    const pgLog = path.join(tmpRoot, 'pg.log');
    const port = await getEphemeralPort();
    const poolsToClose = [];

    const targets = [
      { db: 'hospital_qms', designated: 'qms_app', others: ['qms_lahore_dev', 'qms_peshawar_dev', 'qms_intruder'] },
      { db: 'hospital_qms_lahore_dev', designated: 'qms_lahore_dev', others: ['qms_app', 'qms_peshawar_dev', 'qms_intruder'] },
      { db: 'hospital_qms_peshawar_dev', designated: 'qms_peshawar_dev', others: ['qms_app', 'qms_lahore_dev', 'qms_intruder'] },
    ];

    try {
      execFileSync(INITDB_EXE, ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--no-locale'], {
        stdio: 'ignore', timeout: 25000, windowsHide: true,
      });
      execFileSync(PG_CTL_EXE, ['-D', dataDir, '-l', pgLog, '-o', `-p ${port} -h 127.0.0.1 -F`, '-w', 'start'], {
        stdio: 'ignore', timeout: 20000, windowsHide: true,
      });
      execFileSync(PSQL_EXE, [
        '-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', 'postgres',
        '-v', 'ON_ERROR_STOP=1',
        '-c', "CREATE ROLE qms_app WITH LOGIN PASSWORD 'test';",
        '-c', "CREATE ROLE qms_lahore_dev WITH LOGIN PASSWORD 'test';",
        '-c', "CREATE ROLE qms_peshawar_dev WITH LOGIN PASSWORD 'test';",
        '-c', "CREATE ROLE qms_intruder WITH LOGIN PASSWORD 'test';",
        '-c', 'CREATE DATABASE hospital_qms OWNER qms_app;',
        '-c', 'CREATE DATABASE hospital_qms_lahore_dev OWNER qms_lahore_dev;',
        '-c', 'CREATE DATABASE hospital_qms_peshawar_dev OWNER qms_peshawar_dev;',
      ], { stdio: 'ignore', timeout: 15000, windowsHide: true });

      for (const t of targets) {
        const superPool = new Pool({ host: '127.0.0.1', port, database: t.db, user: 'postgres', max: 5 });
        const appPool = new Pool({ host: '127.0.0.1', port, database: t.db, user: t.designated, password: 'test', max: 5 });
        poolsToClose.push(superPool, appPool);

        await applyPre047AsAppRole(appPool);
        const migRes = await new Migrator(superPool, MIGRATIONS_DIR).migrate();
        assert.deepStrictEqual(migRes.errors, [], `Mixed-role migration failed for ${t.db}: ${JSON.stringify(migRes.errors)}`);
        assert.strictEqual(
          migRes.applied[0],
          '047_privileged_authorization_cryptographic_trust.sql',
          `Expected 047 to apply first on pre-047 DB ${t.db}, got: ${JSON.stringify(migRes.applied)}`
        );
        assert.ok(
          migRes.applied.every((f) => parseInt(f.slice(0, 3), 10) >= 47),
          `Unexpected pre-047 migration re-applied on ${t.db}: ${JSON.stringify(migRes.applied)}`
        );

        await verifyM23H2SecurityModel({
          superPool,
          appPool,
          appRoleName: t.designated,
          disallowedExecRoles: t.others,
        });

        for (const other of t.others) {
          await superPool.query(`GRANT CONNECT ON DATABASE ${t.db} TO ${other}`);
          const otherPool = new Pool({ host: '127.0.0.1', port, database: t.db, user: other, password: 'test', max: 2 });
          poolsToClose.push(otherPool);
          await assertDirectCallDenied42501(otherPool, `${other} on ${t.db}`);
        }
      }
    } finally {
      for (const p of poolsToClose) await p.end().catch(() => {});
      stopCluster(dataDir);
      cleanupTempDir(tmpRoot);
    }
  });

  // ---------------------------------------------------------------------------
  // 4. Superuser-Owned Databases & Removal of Unsafe DB-Owner Fallback
  // ---------------------------------------------------------------------------
  await runTest('4. Superuser-owned DBs grant only designated role and unmapped DBs have no DB-owner fallback', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-mig047-superdb-'));
    const dataDir = path.join(tmpRoot, 'pgdata');
    const pgLog = path.join(tmpRoot, 'pg.log');
    const port = await getEphemeralPort();
    const poolsToClose = [];

    try {
      execFileSync(INITDB_EXE, ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--no-locale'], {
        stdio: 'ignore', timeout: 25000, windowsHide: true,
      });
      execFileSync(PG_CTL_EXE, ['-D', dataDir, '-l', pgLog, '-o', `-p ${port} -h 127.0.0.1 -F`, '-w', 'start'], {
        stdio: 'ignore', timeout: 20000, windowsHide: true,
      });
      execFileSync(PSQL_EXE, [
        '-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', 'postgres',
        '-v', 'ON_ERROR_STOP=1',
        '-c', "CREATE ROLE qms_app WITH LOGIN PASSWORD 'test';",
        '-c', "CREATE ROLE qms_lahore_dev WITH LOGIN PASSWORD 'test';",
        '-c', "CREATE ROLE qms_peshawar_dev WITH LOGIN PASSWORD 'test';",
        '-c', "CREATE ROLE custom_db_owner WITH LOGIN PASSWORD 'test';",
        '-c', 'CREATE DATABASE hospital_qms OWNER postgres;',
        '-c', 'CREATE DATABASE hospital_qms_lahore_dev OWNER postgres;',
        '-c', 'CREATE DATABASE hospital_qms_custom OWNER custom_db_owner;',
        '-c', 'CREATE DATABASE hospital_qms_super_custom OWNER postgres;',
      ], { stdio: 'ignore', timeout: 15000, windowsHide: true });

      // 4a & 4b: Superuser-owned mapped DBs on mixed-role cluster
      for (const spec of [
        { db: 'hospital_qms', allowed: 'qms_app', denied: ['qms_lahore_dev', 'qms_peshawar_dev', 'custom_db_owner'] },
        { db: 'hospital_qms_lahore_dev', allowed: 'qms_lahore_dev', denied: ['qms_app', 'qms_peshawar_dev', 'custom_db_owner'] },
      ]) {
        const superPool = new Pool({ host: '127.0.0.1', port, database: spec.db, user: 'postgres', max: 5 });
        poolsToClose.push(superPool);

        const migRes = await new Migrator(superPool, MIGRATIONS_DIR).migrate();
        assert.deepStrictEqual(migRes.errors, [], `Migration on postgres-owned ${spec.db} failed: ${JSON.stringify(migRes.errors)}`);

        const { rows: allowRows } = await superPool.query(
          'SELECT has_function_privilege($1, $2, $3) AS has_exec',
          [spec.allowed, `public.${FN_SIG}`, 'EXECUTE']
        );
        assert.strictEqual(allowRows[0].has_exec, true, `${spec.allowed} must receive EXECUTE on ${spec.db}`);

        const { rows: pubRows } = await superPool.query(
          'SELECT has_function_privilege($1, $2, $3) AS has_exec',
          ['public', `public.${FN_SIG}`, 'EXECUTE']
        );
        assert.strictEqual(pubRows[0].has_exec, false, `PUBLIC must NOT have EXECUTE on ${spec.db}`);

        for (const r of spec.denied) {
          const { rows: rRows } = await superPool.query(
            'SELECT has_function_privilege($1, $2, $3) AS has_exec',
            [r, `public.${FN_SIG}`, 'EXECUTE']
          );
          assert.strictEqual(rRows[0].has_exec, false, `Superuser-owned ${spec.db} must NOT grant EXECUTE to ${r}`);

          const deniedPool = new Pool({ host: '127.0.0.1', port, database: spec.db, user: r, password: 'test', max: 2 });
          poolsToClose.push(deniedPool);
          await assertDirectCallDenied42501(deniedPool, `${r} on postgres-owned ${spec.db}`);
        }
      }

      // 4c: Unmapped DBs (custom_db_owner-owned & postgres-owned) must grant ZERO non-superuser EXECUTE
      for (const unmapped of [
        { db: 'hospital_qms_custom', initUser: 'custom_db_owner' },
        { db: 'hospital_qms_super_custom', initUser: 'postgres' },
      ]) {
        const superPool = new Pool({ host: '127.0.0.1', port, database: unmapped.db, user: 'postgres', max: 5 });
        const initPool = new Pool({ host: '127.0.0.1', port, database: unmapped.db, user: unmapped.initUser, password: 'test', max: 5 });
        poolsToClose.push(superPool, initPool);

        await applyPre047AsAppRole(initPool);
        const migRes = await new Migrator(superPool, MIGRATIONS_DIR).migrate();
        assert.deepStrictEqual(migRes.errors, [], `Unmapped DB ${unmapped.db} migration failed closed cleanly without error`);

        for (const roleName of ['custom_db_owner', 'qms_app', 'qms_lahore_dev', 'qms_peshawar_dev', 'public']) {
          const { rows } = await superPool.query(
            'SELECT has_function_privilege($1, $2, $3) AS has_exec',
            [roleName, `public.${FN_SIG}`, 'EXECUTE']
          );
          assert.strictEqual(rows[0].has_exec, false, `Unmapped DB ${unmapped.db} must NOT fallback-grant EXECUTE to ${roleName}`);
        }

        const probePool = new Pool({ host: '127.0.0.1', port, database: unmapped.db, user: 'custom_db_owner', password: 'test', max: 2 });
        poolsToClose.push(probePool);
        await assertDirectCallDenied42501(probePool, `custom_db_owner on unmapped ${unmapped.db}`);
      }
    } finally {
      for (const p of poolsToClose) await p.end().catch(() => {});
      stopCluster(dataDir);
      cleanupTempDir(tmpRoot);
    }
  });

  // ---------------------------------------------------------------------------
  // 5. Explicit Classification & Single-Execution Check via install-pg.ps1
  // ---------------------------------------------------------------------------
  await runTest('5. Stage 10 explicit classification keeps non-listed migrations under qms_app and executes once', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-mig047-classify-'));
    const dataDir = path.join(tmpRoot, 'pgdata');
    const tmpMigDir = path.join(tmpRoot, 'migrations');
    const credsPath = path.join(tmpRoot, 'credentials.json');
    const runtimePath = path.join(tmpRoot, 'qms-runtime.json');
    const logPath = path.join(tmpRoot, 'pg-install.log');
    const consolidatedLog = path.join(tmpRoot, 'install.log');
    let appPool = null;

    try {
      fs.cpSync(MIGRATIONS_DIR, tmpMigDir, { recursive: true });
      // Non-idempotent INSERT + text matching old regex ('CREATE ROLE ... OWNER TO qms_security_owner')
      fs.writeFileSync(
        path.join(tmpMigDir, '048_test_explicit_classification.sql'),
        [
          '-- Verify explicit classification ignores comments mentioning CREATE ROLE or OWNER TO qms_security_owner',
          'CREATE TABLE public.test_classification_guard (id INT PRIMARY KEY, label TEXT NOT NULL);',
          "INSERT INTO public.test_classification_guard (id, label) VALUES (1, 'ran-once');",
        ].join('\n') + '\n',
        'utf8'
      );

      const port = await pickFreeBoundedPort(5440, 5445);
      const res = runInstallPg({
        dataDir,
        port,
        credsPath,
        runtimePath,
        logPath,
        consolidatedLog,
        migrationsDir: tmpMigDir,
      });
      assert.strictEqual(res.status, 0, `Classification test install-pg.ps1 failed (exit=${res.status}):\n${res.stdout}\n${res.stderr}\n${fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''}`);
      assertCleanPgLogNoMigrationErrors(dataDir);

      const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      appPool = new Pool({ host: '127.0.0.1', port, database: 'hospital_qms', user: 'qms_app', password: creds.password, max: 5 });

      const { rows: tblRows } = await appPool.query(
        "SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'test_classification_guard'"
      );
      assert.strictEqual(tblRows.length, 1);
      assert.strictEqual(tblRows[0].tableowner, 'qms_app', '048 app migration must run as qms_app and stay owned by qms_app');

      const { rows: countRows } = await appPool.query('SELECT COUNT(*)::int AS cnt FROM public.test_classification_guard');
      assert.strictEqual(countRows[0].cnt, 1, '048 non-idempotent INSERT must execute exactly once');

      const installLogText = fs.readFileSync(logPath, 'utf8');
      assert.ok(installLogText.includes('Executing privileged security migration 047_privileged_authorization_cryptographic_trust.sql as \'postgres\''));
      assert.ok(!installLogText.includes('Executing privileged security migration 048_test_explicit_classification.sql'));
    } finally {
      if (appPool) await appPool.end().catch(() => {});
      stopCluster(dataDir);
      cleanupTempDir(tmpRoot);
    }
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  process.exit(failed > 0 ? 1 : 0);
})();
