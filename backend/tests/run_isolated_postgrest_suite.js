/**
 * run_isolated_postgrest_suite.js
 *
 * Fully Isolated End-to-End Release Verification Suite:
 * 1. Connects to local PostgreSQL (127.0.0.1:5432) using PG_TEST_PASSWORD
 * 2. Purges and isolates the `qms_test` database to a clean slate
 * 3. Applies canonical repository schema: supabase/migrations/001_initial_qms_schema.sql
 *    (creates hospitals, system_settings, departments, counters with foreign keys, dispensers, tickets, activities, users, RLS)
 * 4. Seeds synthetic test entities matching production structure (Pharmacy, Reception, Counters, Dispenser)
 * 5. Applies production migration: supabase/migrations/20260914000001_ticket_issuance_idempotency.sql
 * 6. Verifies PostgREST db-uri connection string, target database, exposed schemas, and role switching
 * 7. Configures and launches local PostgREST 12.2 on port 3001 with continuous diagnostic log capture
 * 8. Awaits database-backed readiness:
 *    - HTTP 200 on GET / (OpenAPI schema compiled)
 *    - HTTP 200 on database-backed table query (GET /departments?limit=1) using application request role (service_role)
 * 9. Starts local Supabase API Gateway on port 3000 (rewriting /rest/v1 -> PostgREST /)
 * 10. Executes Setup Readiness Check:
 *    - Database table existence (system_settings, counters, etc.)
 *    - Foreign key integrity (counters -> departments)
 *    - Idempotency column, index, and 7-parameter function verification
 *    - PostgREST schema cache relationship probe (/departments?select=*,counters:counters(*)) requiring HTTP 200
 * 11. Launches isolated backend server (free port, default 5005) pointing strictly to the local Gateway
 * 12. Verifies backend /api/health and /api/departments before running HTTP test scenarios
 * 13. Executes full 7-scenario HTTP verification suite:
 *     - Legacy issuance after migration
 *     - Request-ID issuance
 *     - Idempotent replay
 *     - 10-caller concurrency deduplication
 *     - Conflicting parameters rejection
 *     - Ticket recovery via /api/tickets/recovery/:requestId
 *     - Recovered print-token authorization
 * 14. Shuts down gateway, PostgREST, and test backend cleanly
 *
 * Usage:
 *   node backend/tests/run_isolated_postgrest_suite.js
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('pg');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

// ─── Production Safety Check ──────────────────────────────────────────────────
const PROD_REF = 'lsteitoetjgidjbfktag';
if (process.env.SUPABASE_URL && process.env.SUPABASE_URL.includes(PROD_REF)) {
  console.error('\n🛑 SAFETY HALT: Refusing to run — SUPABASE_URL contains production project ref.');
  console.error('   This test suite runs strictly against local PostgreSQL and local PostgREST.\n');
  process.exit(1);
}

const PG_PASSWORD = process.env.PG_TEST_PASSWORD;
if (!PG_PASSWORD) {
  console.error('═══════════════════════════════════════════════════════════════');
  console.error('🛑 BLOCKER: PG_TEST_PASSWORD environment variable is required.');
  console.error('   Please provide your local PostgreSQL password securely:');
  console.error('');
  console.error('   PowerShell (Secure Prompt — does not record in command history):');
  console.error('   $env:PG_TEST_PASSWORD = [System.Net.NetworkCredential]::new(\'\', (Read-Host -AsSecureString "Enter PostgreSQL Password")).Password; node backend/tests/run_isolated_postgrest_suite.js');
  console.error('');
  console.error('   Or if already set in your current session:');
  console.error('   node backend/tests/run_isolated_postgrest_suite.js');
  console.error('═══════════════════════════════════════════════════════════════\n');
  process.exit(1);
}

const PG_PORT = parseInt(process.env.PG_TEST_PORT || '5432', 10);
const PG_USER = process.env.PG_TEST_USER || 'postgres';
const PG_DB = 'qms_test';
const POSTGREST_INTERNAL_PORT = 3001; // Raw PostgREST listens here
const GATEWAY_PORT = 3000;            // Supabase API gateway (/rest/v1) listens here
let backendPort = 5005;               // Backend will bind here (or next free port)
const JWT_SECRET = 'super-secret-jwt-token-with-at-least-32-characters-for-postgrest';

let gatewayServer = null;
let postgrestProcess = null;
let backendProcess = null;

// RFC 3986 percent-encoding for URI credentials
function encodeRFC3986(str) {
  if (!str) return '';
  return encodeURIComponent(str).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

// Redact secrets from output
function redact(str) {
  if (!str) return '';
  let clean = String(str);
  if (PG_PASSWORD) {
    const rawPass = PG_PASSWORD.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    clean = clean.replace(new RegExp(rawPass, 'g'), '***');
    const encPass = encodeRFC3986(PG_PASSWORD).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    clean = clean.replace(new RegExp(encPass, 'g'), '***');
  }
  clean = clean.replace(new RegExp(JWT_SECRET.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '***');
  clean = clean.replace(/postgresql:\/\/[^:]+:([^@]+)@/g, 'postgresql://***:***@');
  return clean;
}

// PostgREST diagnostic log capture buffer
const postgrestLogs = [];
let postgrestExited = false;
let postgrestExitCode = null;

function handlePostgrestOutput(chunk, isStderr = false) {
  const lines = chunk.toString().split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    const clean = redact(line);
    postgrestLogs.push(clean);
    if (postgrestLogs.length > 300) postgrestLogs.shift();
    if (process.env.DEBUG_POSTGREST === 'true') {
      const prefix = isStderr ? '  [POSTGREST-ERR]' : '  [POSTGREST]';
      console.log(`${prefix} ${clean}`);
    }
  }
}

// Backend diagnostic log capture buffer
const backendLogs = [];
let backendExitedEarly = false;
let backendExitCode = null;
let backendExitSignal = null;
let backendSpawnError = null;

function handleBackendOutput(chunk, isStderr = false) {
  const lines = chunk.toString().split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    const clean = redact(line);
    backendLogs.push(clean);
    if (backendLogs.length > 300) backendLogs.shift();
    if (process.env.DEBUG_BACKEND === 'true' || isStderr) {
      const prefix = isStderr ? '  [BACKEND-ERR]' : '  [BACKEND]';
      console.log(`${prefix} ${clean}`);
    }
  }
}

// Find an available local port
function findAvailablePort(startPort) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(startPort, '127.0.0.1', () => {
      server.close(() => resolve(startPort));
    });
    server.on('error', () => {
      resolve(findAvailablePort(startPort + 1));
    });
  });
}

function makeRequest(urlStr, method = 'GET', body = null, headers = {}) {
  return new Promise((resolve) => {
    const url = new URL(urlStr);
    const options = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...headers
      },
      timeout: 15000
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch (e) { parsed = data; }
        resolve({ status: res.statusCode, headers: res.headers, data: parsed });
      });
    });

    req.on('error', (err) => resolve({ status: 0, error: err.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 408, error: 'Timeout' }); });

    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

// Database-backed readiness check:
// 1. PostgREST must return HTTP 200 on GET / (schema cache compiled)
// 2. PostgREST must return HTTP 200 on an actual database table query using the application's actual request role:
//    GET /departments?limit=1 with Authorization: Bearer <serviceRoleToken>
async function waitForPostgrestDbReadiness(internalPort, serviceRoleToken, maxRetries = 60, intervalMs = 500) {
  const rootUrl = `http://127.0.0.1:${internalPort}/`;
  const tableUrl = `http://127.0.0.1:${internalPort}/departments?select=id,name&limit=1`;
  const authHeaders = {
    'apikey': serviceRoleToken,
    'Authorization': `Bearer ${serviceRoleToken}`
  };

  const startTime = Date.now();
  let lastStatus = 0;
  let lastData = null;
  let schemaCacheReady = false;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (postgrestExited) {
      const logDump = postgrestLogs.slice(-25).join('\n');
      throw new Error(
        `PostgREST process exited prematurely with code ${postgrestExitCode} before database readiness was established.\n` +
        `Captured PostgREST Diagnostics (redacted):\n${logDump || '  (No logs captured)'}`
      );
    }

    // Step A: Await OpenAPI schema cache readiness on GET /
    if (!schemaCacheReady) {
      const rootRes = await makeRequest(rootUrl);
      lastStatus = rootRes.status;
      lastData = rootRes.data;

      if (rootRes.status === 200) {
        schemaCacheReady = true;
      } else {
        if (attempt % 6 === 0 || attempt === 1) {
          const stateDesc = rootRes.status === 503 ? 'schema cache compiling (HTTP 503 PGRST002)' : (rootRes.status === 0 ? 'socket connecting' : `HTTP ${rootRes.status}`);
          process.stdout.write(`    ⏳ Awaiting PostgREST schema cache (${stateDesc}, attempt ${attempt}/${maxRetries})...\n`);
        }
        await new Promise(r => setTimeout(r, intervalMs));
        continue;
      }
    }

    // Step B: Await database-backed table query using application's actual request role (service_role)
    const tableRes = await makeRequest(tableUrl, 'GET', null, authHeaders);
    lastStatus = tableRes.status;
    lastData = tableRes.data;

    if (tableRes.status === 200 && Array.isArray(tableRes.data)) {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      return { ready: true, elapsed, attempts: attempt, sampleRow: tableRes.data[0] || null };
    }

    if (attempt % 6 === 0 || attempt === 1) {
      process.stdout.write(`    ⏳ Awaiting PostgREST database table query execution (HTTP ${tableRes.status}, attempt ${attempt}/${maxRetries})...\n`);
    }

    await new Promise(r => setTimeout(r, intervalMs));
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  const logDump = postgrestLogs.slice(-30).join('\n');
  throw new Error(
    `PostgREST failed to achieve database readiness within ${elapsed}s (${maxRetries} attempts).\n` +
    `Last HTTP status: ${lastStatus}\n` +
    `Last response: ${typeof lastData === 'object' ? JSON.stringify(lastData) : lastData}\n\n` +
    `Captured PostgREST Diagnostics (redacted):\n${logDump || '  (No logs captured)'}`
  );
}

// Backend HTTP readiness and diagnostic inspection
async function waitForBackendReadiness(backendUrl, maxRetries = 40, intervalMs = 500) {
  const startTime = Date.now();
  let lastStatus = 0;
  let lastBody = null;
  let lastError = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (backendExitedEarly) {
      const logDump = backendLogs.slice(-30).join('\n');
      throw new Error(
        `Backend process crashed prematurely with code ${backendExitCode} (signal: ${backendExitSignal || 'none'}).\n` +
        `Captured Backend Diagnostics (redacted):\n${logDump || '  (No logs captured)'}`
      );
    }

    const res = await makeRequest(backendUrl);
    lastStatus = res.status;
    lastBody = res.data;
    lastError = res.error || null;

    if (res.status === 200) {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      return { ready: true, elapsed, attempts: attempt, data: res.data };
    }

    if (attempt % 6 === 0 || attempt === 1) {
      const stateDesc = res.status === 503 
        ? `database initializing (HTTP 503 - ${typeof res.data === 'object' && res.data ? (res.data.databaseStatus || res.data.message) : 'degraded'})`
        : (res.status === 0 ? `socket connecting (${res.error || 'refused'})` : `HTTP ${res.status}`);
      process.stdout.write(`    ⏳ Awaiting Isolated Backend readiness (${stateDesc}, attempt ${attempt}/${maxRetries})...\n`);
    }

    await new Promise(r => setTimeout(r, intervalMs));
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  const logDump = backendLogs.slice(-30).join('\n');
  const bodySnippet = typeof lastBody === 'object' ? JSON.stringify(lastBody, null, 2) : String(lastBody);
  throw new Error(
    `Isolated test backend failed to achieve readiness within ${elapsed}s (${maxRetries} attempts).\n` +
    `Process state: ${backendProcess && !backendExitedEarly ? `ALIVE (PID ${backendProcess.pid})` : `EXITED (code: ${backendExitCode}, signal: ${backendExitSignal || 'none'})`}\n` +
    `Last HTTP status: ${lastStatus}\n` +
    `Last connection error: ${lastError || 'None'}\n` +
    `Last response body: ${bodySnippet || '(empty)'}\n\n` +
    `Captured Backend Diagnostics (redacted):\n${logDump || '  (No logs captured)'}`
  );
}

async function run() {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(' Isolated Local PostgREST + PostgreSQL Release Verification Suite');
  console.log(' Environment: Local PostgreSQL 15 + Standalone PostgREST 12.2');
  console.log(' Target DB: Local qms_test (Zero mutation to live Supabase)');
  console.log('═══════════════════════════════════════════════════════════════\n');

  // Verify port availability
  backendPort = await findAvailablePort(5005);
  console.log(`  Target Backend Port: ${backendPort}`);

  // ──────────────────────────────────────────────────────────────────────────
  // Step 1: Ensure Local PostgreSQL Database
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n── Step 1: Database Setup & Canonical Baseline Migration ──');
  const adminClient = new Client({
    host: '127.0.0.1',
    port: PG_PORT,
    user: PG_USER,
    password: PG_PASSWORD,
    database: 'postgres'
  });

  try {
    await adminClient.connect();
    console.log('  ✅ Connected to local PostgreSQL admin database.');
  } catch (err) {
    console.error(`  🛑 Failed to connect to local PostgreSQL: ${redact(err.message)}`);
    process.exit(1);
  }

  try {
    const dbCheck = await adminClient.query('SELECT 1 FROM pg_database WHERE datname = $1', [PG_DB]);
    if (dbCheck.rows.length === 0) {
      await adminClient.query(`CREATE DATABASE ${PG_DB};`);
      console.log(`  ✅ Created test database: ${PG_DB}`);
    } else {
      console.log(`  ℹ️  Test database ${PG_DB} exists.`);
    }
  } finally {
    await adminClient.end();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Step 2: Build Canonical Schema & Roles in qms_test
  // ──────────────────────────────────────────────────────────────────────────
  const dbClient = new Client({
    host: '127.0.0.1',
    port: PG_PORT,
    user: PG_USER,
    password: PG_PASSWORD,
    database: PG_DB
  });

  await dbClient.connect();
  try {
    // Reset schema to clean slate
    await dbClient.query(`
      DROP SCHEMA IF EXISTS public CASCADE;
      CREATE SCHEMA public;
      GRANT ALL ON SCHEMA public TO ${PG_USER};
      GRANT ALL ON SCHEMA public TO public;
    `);
    console.log('  ✅ Cleaned public schema in local qms_test.');

    // Ensure extensions
    await dbClient.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp";');
    await dbClient.query('CREATE EXTENSION IF NOT EXISTS "pgcrypto";');

    // Ensure Supabase-style roles
    for (const role of ['anon', 'authenticated', 'service_role']) {
      await dbClient.query(`
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
            CREATE ROLE ${role} NOLOGIN;
          END IF;
        END $$;
      `);
    }
    // Grant roles to PG_USER so PostgreSQL login user can act as PostgREST authenticator
    // In live Supabase managed PostgreSQL, service_role has BYPASSRLS
    await dbClient.query(`
      ALTER ROLE service_role BYPASSRLS;
      GRANT anon, authenticated, service_role TO ${PG_USER};
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    `);

    // Load Canonical Master Migration: 001_initial_qms_schema.sql
    // (creates tables and defines RLS policies, including service_role_full_access and anon public read policies)
    const masterMigrationPath = path.join(__dirname, '..', '..', 'supabase', 'migrations', '001_initial_qms_schema.sql');
    console.log(`  📦 Loading canonical repository schema from: 001_initial_qms_schema.sql`);
    const masterSql = fs.readFileSync(masterMigrationPath, 'utf8');
    await dbClient.query(masterSql);
    console.log('  ✅ Canonical schema created: tables, constraints, foreign keys, triggers & RLS policies.');

    // Apply seed data / synthetic test records matching production structure
    console.log('  🌱 Seeding synthetic test departments, counters, dispensers, and patients...');
    await dbClient.query(`
      -- Ensure system_settings is configured
      UPDATE system_settings
      SET is_setup_complete = TRUE, hospital_name = 'Hospital Name', updated_at = NOW();

      -- Ensure default hospital exists
      INSERT INTO hospitals (id, name, code, is_active)
      VALUES ('00000000-0000-0000-0000-000000000001'::uuid, 'Hospital Name', 'HOSP-MAIN', TRUE)
      ON CONFLICT (id) DO NOTHING;

      -- Insert canonical test departments
      INSERT INTO departments (id, name, code, prefix, estimated_wait_time, active, queue_status, current_sequence)
      VALUES 
        ('53f5b17a-302d-4cb0-90c2-158ad226bc0b'::uuid, 'Pharmacy', 'P', '2', 15, TRUE, 'active', 100),
        ('1898de49-01fd-436e-bdd5-54bc31c787c7'::uuid, 'Reception', 'R', '1', 15, TRUE, 'active', 100)
      ON CONFLICT (id) DO UPDATE SET 
        name = EXCLUDED.name,
        code = EXCLUDED.code,
        prefix = EXCLUDED.prefix,
        active = EXCLUDED.active,
        queue_status = EXCLUDED.queue_status;

      -- Insert canonical test counters with explicit foreign key to departments
      INSERT INTO counters (id, counter_number, name, department_id, type, status, enabled, is_deleted)
      VALUES 
        ('0473c4eb-e535-47ae-80b3-e958ae341427'::uuid, 1, 'Pharmacy Counter 1', '53f5b17a-302d-4cb0-90c2-158ad226bc0b'::uuid, 'department', 'active', TRUE, FALSE),
        ('42388be0-c45a-4c0b-ad7e-10111223f34e'::uuid, 2, 'Reception Counter 1', '1898de49-01fd-436e-bdd5-54bc31c787c7'::uuid, 'department', 'active', TRUE, FALSE)
      ON CONFLICT (id) DO UPDATE SET
        department_id = EXCLUDED.department_id,
        status = EXCLUDED.status,
        enabled = EXCLUDED.enabled;

      -- Insert test dispensers
      INSERT INTO dispensers (id, dispenser_id, name, enabled, status, is_deleted)
      VALUES 
        ('1bd633a6-3605-4edb-941a-cf26a3c8004c'::uuid, 'TEST-DISP-01', 'Main Kiosk', TRUE, 'online', FALSE),
        ('2cd633a6-3605-4edb-941a-cf26a3c8004d'::uuid, 'TEST-DISP-02', 'Secondary Kiosk', TRUE, 'online', FALSE)
      ON CONFLICT (id) DO UPDATE SET 
        dispenser_id = EXCLUDED.dispenser_id,
        enabled = EXCLUDED.enabled;

      -- Link dispensers to departments
      INSERT INTO dispenser_departments (dispenser_id, department_id, sort_order)
      VALUES 
        ('1bd633a6-3605-4edb-941a-cf26a3c8004c'::uuid, '53f5b17a-302d-4cb0-90c2-158ad226bc0b'::uuid, 1),
        ('1bd633a6-3605-4edb-941a-cf26a3c8004c'::uuid, '1898de49-01fd-436e-bdd5-54bc31c787c7'::uuid, 2),
        ('2cd633a6-3605-4edb-941a-cf26a3c8004d'::uuid, '53f5b17a-302d-4cb0-90c2-158ad226bc0b'::uuid, 1),
        ('2cd633a6-3605-4edb-941a-cf26a3c8004d'::uuid, '1898de49-01fd-436e-bdd5-54bc31c787c7'::uuid, 2)
      ON CONFLICT (dispenser_id, department_id) DO NOTHING;

      -- Insert canonical synthetic test patients (parent fixtures for tickets.patient_id FK)
      INSERT INTO patients (id, hospital_id, patient_id, name, phone, gender)
      VALUES 
        ('3fa85f64-5717-4562-b3fc-2c963f66afa6'::uuid, '00000000-0000-0000-0000-000000000001'::uuid, 'PAT-TEST-001', 'Test Patient Alpha', '03001234567', 'male'),
        ('4fa85f64-5717-4562-b3fc-2c963f66afa7'::uuid, '00000000-0000-0000-0000-000000000001'::uuid, 'PAT-TEST-002', 'Test Patient Beta', '03007654321', 'female')
      ON CONFLICT (id) DO UPDATE SET 
        name = EXCLUDED.name,
        phone = EXCLUDED.phone,
        patient_id = EXCLUDED.patient_id;
    `);
    console.log('  ✅ Seeded synthetic departments, counters (with foreign keys), dispensers, and patient fixtures.');

    // Fingerprint and apply the reconciled idempotency migration
    const migrationPath = path.join(__dirname, '..', '..', 'supabase', 'migrations', '20260914000001_ticket_issuance_idempotency.sql');
    const migrationSql = fs.readFileSync(migrationPath, 'utf8');
    const migrationSha256 = crypto.createHash('sha256').update(migrationSql).digest('hex');
    const migrationMd5 = crypto.createHash('md5').update(migrationSql).digest('hex');
    console.log('  🚀 Applying reconciled migration: 20260914000001_ticket_issuance_idempotency.sql');
    console.log(`     SHA-256: ${migrationSha256}`);
    console.log(`     MD5:     ${migrationMd5}`);
    console.log(`     Size:    ${Buffer.byteLength(migrationSql, 'utf8')} bytes`);
    await dbClient.query(migrationSql);
    console.log('  ✅ Applied reconciled idempotency migration to local qms_test.');

    // [VERIFIED PRODUCTION CATALOG PARITY]
    // Production audit confirmed:
    // 1. service_role has public schema USAGE, CRUD privileges on all 5 audited tables, and BYPASSRLS.
    // 2. All 5 tables have RLS enabled.
    // 3. No public PostgreSQL sequences exist.
    // Grant exact permissions matching verified production:
    await dbClient.query(`
      ALTER ROLE service_role BYPASSRLS;
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO service_role;
    `);
    console.log('  ✅ Reconciled verified production privileges: service_role USAGE + CRUD + BYPASSRLS.');

    // Reload schema notification
    await dbClient.query("NOTIFY pgrst, 'reload schema';");
  } finally {
    await dbClient.end();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Step 2a: Verify PostgREST Connection String & Login Roles
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n── Step 2a: Verifying PostgREST Actual Connection & Login Roles ──');
  const encodedUser = encodeRFC3986(PG_USER);
  const encodedPassword = encodeRFC3986(PG_PASSWORD);
  const postgrestDbUri = `postgresql://${encodedUser}:${encodedPassword}@127.0.0.1:${PG_PORT}/${PG_DB}`;

  const postgrestConnClient = new Client({ connectionString: postgrestDbUri });
  try {
    await postgrestConnClient.connect();
    console.log('  ✅ PostgREST actual connection string connected successfully.');
  } catch (err) {
    console.error(`  🛑 PostgREST connection string failed: ${redact(err.message)}`);
    console.error('     Check credential encoding, port, or user permissions.');
    throw err;
  }

  try {
    // 1. Verify target database is local qms_test
    const targetCheck = await postgrestConnClient.query('SELECT current_database(), current_user');
    const currentDb = targetCheck.rows[0].current_database;
    const currentUser = targetCheck.rows[0].current_user;
    if (currentDb !== PG_DB) {
      throw new Error(`Target database mismatch: expected ${PG_DB}, got ${currentDb}`);
    }
    console.log(`  ✅ PostgREST target verified: database="${currentDb}", login_user="${currentUser}"`);

    // 2. Verify all configured exposed schemas exist
    const exposedSchemas = ['public'];
    for (const schema of exposedSchemas) {
      const sRes = await postgrestConnClient.query('SELECT schema_name FROM information_schema.schemata WHERE schema_name = $1', [schema]);
      if (sRes.rows.length === 0) {
        throw new Error(`Configured exposed schema "${schema}" does not exist in database "${PG_DB}"`);
      }
    }
    console.log(`  ✅ Configured exposed schemas verified: ${exposedSchemas.join(', ')}`);

    // 3. Verify PostgREST role switching to application request role (service_role)
    await postgrestConnClient.query('SET ROLE service_role');
    const srRes = await postgrestConnClient.query('SELECT current_user');
    if (srRes.rows[0].current_user !== 'service_role') {
      throw new Error(`Role switch to service_role failed: current_user is ${srRes.rows[0].current_user}`);
    }

    // Verify service_role can query tables defined by schema
    const deptSr = await postgrestConnClient.query('SELECT count(*) FROM departments');
    const ctrSr = await postgrestConnClient.query('SELECT count(*) FROM counters');

    // Verify login role can switch to anon role (as defined in postgrest.conf db-anon-role)
    await postgrestConnClient.query('SET ROLE anon');
    const anonRes = await postgrestConnClient.query('SELECT current_user');
    if (anonRes.rows[0].current_user !== 'anon') {
      throw new Error(`Role switch to anon failed: current_user is ${anonRes.rows[0].current_user}`);
    }
    // Note: We do NOT require anon to read departments or counters, respecting the application contract.

    await postgrestConnClient.query('RESET ROLE');
    console.log(`  ✅ PostgREST login role verified: can switch to anon and service_role (${deptSr.rows[0].count} depts, ${ctrSr.rows[0].count} counters accessible by service_role)`);
  } finally {
    await postgrestConnClient.end();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Step 2b: Configure and Start PostgREST & Gateway
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n── Step 2b: Starting Local PostgREST & API Gateway ──');
  const postgrestConfPath = path.join(__dirname, 'postgrest_test.conf');
  const postgrestConf = [
    `db-uri = "${postgrestDbUri}"`,
    `db-schemas = "public"`,
    `db-anon-role = "anon"`,
    `db-extra-search-path = "public"`,
    `server-port = ${POSTGREST_INTERNAL_PORT}`,
    `jwt-secret = "${JWT_SECRET}"`,
    `log-level = "info"`
  ].join('\n');

  fs.writeFileSync(postgrestConfPath, postgrestConf, 'utf8');

  // Locate PostgreSQL bin directory containing libpq.dll
  const possiblePgBins = [
    process.env.PG_BIN_PATH,
    'C:\\Program Files\\PostgreSQL\\15\\bin',
    'C:\\Program Files\\PostgreSQL\\16\\bin',
    'C:\\Program Files\\PostgreSQL\\14\\bin'
  ].filter(Boolean);
  const foundPgBin = possiblePgBins.find(p => fs.existsSync(path.join(p, 'libpq.dll')));
  const pgBinDir = foundPgBin || 'C:\\Program Files\\PostgreSQL\\15\\bin';
  const envWithPath = {
    ...process.env,
    PATH: `${pgBinDir};${process.env.PATH}`
  };

  const postgrestBin = path.join(__dirname, '..', 'tools', 'postgrest.exe');
  postgrestLogs.length = 0;
  postgrestExited = false;
  postgrestExitCode = null;

  postgrestProcess = spawn(postgrestBin, [postgrestConfPath], {
    env: envWithPath,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  postgrestProcess.stdout.on('data', d => handlePostgrestOutput(d, false));
  postgrestProcess.stderr.on('data', d => handlePostgrestOutput(d, true));

  postgrestProcess.on('exit', (code, sig) => {
    postgrestExited = true;
    postgrestExitCode = code;
  });

  postgrestProcess.on('error', (err) => {
    console.error('🛑 PostgREST launch error:', redact(err.message));
  });

  // Generate distinct anon and service_role JWT tokens signed with JWT_SECRET
  const anonToken = jwt.sign(
    { role: 'anon', iss: 'supabase' },
    JWT_SECRET,
    { algorithm: 'HS256' }
  );

  const serviceRoleToken = jwt.sign(
    { role: 'service_role', iss: 'supabase' },
    JWT_SECRET,
    { algorithm: 'HS256' }
  );

  // Database-backed readiness: Wait for PostgREST to return HTTP 200 on root OpenAPI schema
  // AND return HTTP 200 on an actual database-backed table query using the application's actual request role
  console.log(`  ⏳ Polling PostgREST on port ${POSTGREST_INTERNAL_PORT} for database-backed readiness (OpenAPI + table query)...`);
  const pgrstReadiness = await waitForPostgrestDbReadiness(POSTGREST_INTERNAL_PORT, serviceRoleToken, 60, 500);
  console.log(`  ✅ PostgREST database-backed readiness confirmed: OpenAPI + table query succeeded (HTTP 200 in ${pgrstReadiness.elapsed}s after ${pgrstReadiness.attempts} probe(s))`);

  // Start Supabase API Gateway on port 3000 to bridge /rest/v1/* -> PostgREST /*
  gatewayServer = http.createServer((clientReq, clientRes) => {
    const targetPath = clientReq.url.replace(/^\/rest\/v1/, '') || '/';
    const proxyReq = http.request({
      hostname: '127.0.0.1',
      port: POSTGREST_INTERNAL_PORT,
      path: targetPath,
      method: clientReq.method,
      headers: {
        ...clientReq.headers,
        host: `127.0.0.1:${POSTGREST_INTERNAL_PORT}`
      }
    }, (proxyRes) => {
      clientRes.writeHead(proxyRes.statusCode, proxyRes.headers);
      proxyRes.pipe(clientRes, { end: true });
    });

    proxyReq.on('error', (err) => {
      clientRes.writeHead(502, { 'Content-Type': 'application/json' });
      clientRes.end(JSON.stringify({ error: `Gateway Proxy Error: ${err.message}` }));
    });

    clientReq.pipe(proxyReq, { end: true });
  });

  await new Promise((resolve) => gatewayServer.listen(GATEWAY_PORT, '127.0.0.1', resolve));
  console.log(`  ✅ Supabase API Gateway is online at http://127.0.0.1:${GATEWAY_PORT} (mapping /rest/v1 -> PostgREST)`);

  // ──────────────────────────────────────────────────────────────────────────
  // Step 3: Setup Readiness Check (Pre-Flight Verification)
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n── Step 3: Setup Readiness Check ──');
  const verifyClient = new Client({
    host: '127.0.0.1',
    port: PG_PORT,
    user: PG_USER,
    password: PG_PASSWORD,
    database: PG_DB
  });

  await verifyClient.connect();
  try {
    // 1. Check system_settings exists
    const ssCheck = await verifyClient.query("SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'system_settings'");
    if (ssCheck.rows.length === 0) throw new Error("Missing schema dependency: public.system_settings table not found");
    console.log('  ✅ Schema Dependency: public.system_settings exists');

    // 2. Check foreign key relationship counters -> departments
    const fkCheck = await verifyClient.query(`
      SELECT tc.constraint_name 
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name
      JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name
      WHERE tc.constraint_type = 'FOREIGN KEY' 
        AND tc.table_name = 'counters' 
        AND kcu.column_name = 'department_id'
        AND ccu.table_name = 'departments';
    `);
    if (fkCheck.rows.length === 0) throw new Error("Missing schema relationship: counters.department_id -> departments.id foreign key not found");
    console.log('  ✅ Schema Relationship: counters.department_id -> departments.id foreign key verified');

    // 3. Check idempotency migration: request_id and dispenser_id columns and 7-parameter function
    const reqColCheck = await verifyClient.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'tickets' AND column_name = 'request_id'");
    if (reqColCheck.rows.length === 0) throw new Error("Missing idempotency column: tickets.request_id not found");
    console.log('  ✅ Idempotency Migration: tickets.request_id column verified');

    const dispColCheck = await verifyClient.query("SELECT data_type, udt_name FROM information_schema.columns WHERE table_name = 'tickets' AND column_name = 'dispenser_id'");
    if (dispColCheck.rows.length === 0) throw new Error("Missing dispenser column: tickets.dispenser_id not found");
    if (dispColCheck.rows[0].udt_name !== 'uuid') throw new Error(`Invalid dispenser column type: expected uuid, found ${dispColCheck.rows[0].udt_name}`);
    console.log('  ✅ Idempotency Migration: tickets.dispenser_id column verified as UUID');

    const dispFkCheck = await verifyClient.query(`
      SELECT 
        c.conname,
        c.confdeltype,
        c.convalidated,
        cardinality(c.conkey) AS src_col_count,
        cardinality(c.confkey) AS target_col_count
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
      WHERE c.conrelid = 'public.tickets'::regclass
        AND c.confrelid = 'public.dispensers'::regclass
        AND c.contype = 'f'
        AND a.attname = 'dispenser_id'
        AND c.conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.tickets'::regclass AND attname = 'dispenser_id')]
        AND c.confkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.dispensers'::regclass AND attname = 'id')]
        AND c.confdeltype = 'n'
        AND c.convalidated = TRUE
    `);
    if (dispFkCheck.rows.length === 0) {
      throw new Error("Missing or incompatible foreign key: expected exact single-column tickets.dispenser_id -> dispensers.id with ON DELETE SET NULL (confdeltype='n') and convalidated=true");
    }
    console.log(`  ✅ Idempotency Migration: tickets.dispenser_id -> dispensers.id exact FK verified (${dispFkCheck.rows[0].conname}, ON DELETE SET NULL, validated)`);

    const funcCheck = await verifyClient.query("SELECT pronargs, prosecdef FROM pg_proc WHERE proname = 'fn_generate_ticket' AND pronamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')");
    if (funcCheck.rows.length === 0 || funcCheck.rows[0].pronargs !== 7) {
      throw new Error(`fn_generate_ticket parameter mismatch: expected 7 parameters, found ${funcCheck.rows[0]?.pronargs || 0}`);
    }
    if (funcCheck.rows[0].prosecdef !== false) {
      throw new Error(`fn_generate_ticket security mode mismatch: expected SECURITY INVOKER (prosecdef=false), found prosecdef=${funcCheck.rows[0].prosecdef}`);
    }
    console.log('  ✅ Stored Procedure: fn_generate_ticket verified with 7 parameters and SECURITY INVOKER (prosecdef=false)');

    // Verify all 5 audited tables have RLS enabled (reconciled audit finding)
    const rlsCheck = await verifyClient.query(`
      SELECT relname, relrowsecurity 
      FROM pg_class 
      WHERE relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')
        AND relname IN ('tickets', 'departments', 'dispensers', 'patients', 'activities')
      ORDER BY relname;
    `);
    const disabledRls = rlsCheck.rows.filter(r => !r.relrowsecurity);
    if (disabledRls.length > 0) {
      throw new Error(`RLS disabled on audited tables: ${disabledRls.map(r => r.relname).join(', ')}`);
    }
    console.log(`  ✅ Audited Tables RLS: All 5 tables verified with RLS enabled (${rlsCheck.rows.map(r => r.relname).join(', ')})`);

    // Verify service_role has BYPASSRLS attribute (reconciled audit finding)
    const srCheck = await verifyClient.query("SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname = 'service_role'");
    if (srCheck.rows.length === 0 || !srCheck.rows[0].rolbypassrls) {
      throw new Error("service_role missing BYPASSRLS attribute in pg_roles");
    }
    console.log('  ✅ Audited Role: service_role verified with BYPASSRLS attribute enabled');

    // 4. Verify tickets_patient_id_fkey foreign key integrity
    const patientFkCheck = await verifyClient.query(`
      SELECT 
        c.conname,
        c.confdeltype,
        c.convalidated,
        cardinality(c.conkey) AS src_col_count,
        cardinality(c.confkey) AS target_col_count
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
      WHERE c.conrelid = 'public.tickets'::regclass
        AND c.confrelid = 'public.patients'::regclass
        AND c.contype = 'f'
        AND a.attname = 'patient_id'
        AND c.conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.tickets'::regclass AND attname = 'patient_id')]
        AND c.confkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.patients'::regclass AND attname = 'id')]
        AND c.confdeltype = 'n'
        AND c.convalidated = TRUE
    `);
    if (patientFkCheck.rows.length === 0) {
      throw new Error("Missing or incompatible foreign key: expected exact single-column tickets.patient_id -> patients.id with ON DELETE SET NULL (confdeltype='n') and convalidated=true");
    }
    console.log(`  ✅ Foreign Key: tickets.patient_id -> patients.id exact FK verified (${patientFkCheck.rows[0].conname}, ON DELETE SET NULL, validated)`);

    // 5. Verify tickets_priority_check constraint
    const priorityCheck = await verifyClient.query(`
      SELECT conname, pg_get_constraintdef(oid) as def
      FROM pg_constraint
      WHERE conrelid = 'public.tickets'::regclass
        AND contype = 'c'
        AND conname = 'tickets_priority_check'
    `);
    if (priorityCheck.rows.length === 0) {
      throw new Error("Missing check constraint: tickets_priority_check not found on public.tickets");
    }
    console.log(`  ✅ Check Constraint: tickets_priority_check verified (${priorityCheck.rows[0].def})`);

    // 6. Verify synthetic patient fixtures in database
    const patientRowsCheck = await verifyClient.query(`
      SELECT id, name, patient_id, hospital_id
      FROM patients
      WHERE id IN ('3fa85f64-5717-4562-b3fc-2c963f66afa6'::uuid, '4fa85f64-5717-4562-b3fc-2c963f66afa7'::uuid)
    `);
    if (patientRowsCheck.rows.length < 2) {
      throw new Error(`Missing synthetic patient fixtures: expected 2, found ${patientRowsCheck.rows.length}`);
    }
    console.log(`  ✅ Synthetic Patient Fixtures: verified 2 valid parent records in public.patients (${patientRowsCheck.rows.map(r => r.patient_id).join(', ')})`);

    // 7. Verify dispenser fixtures and dispenser_departments relationships
    const dispRowsCheck = await verifyClient.query(`
      SELECT d.id, d.dispenser_id, count(dd.department_id) as dept_count
      FROM dispensers d
      LEFT JOIN dispenser_departments dd ON dd.dispenser_id = d.id
      WHERE d.id IN ('1bd633a6-3605-4edb-941a-cf26a3c8004c'::uuid, '2cd633a6-3605-4edb-941a-cf26a3c8004d'::uuid)
        AND d.enabled = TRUE AND d.is_deleted = FALSE
      GROUP BY d.id, d.dispenser_id
    `);
    if (dispRowsCheck.rows.length < 2 || dispRowsCheck.rows.some(r => parseInt(r.dept_count, 10) === 0)) {
      throw new Error("Missing or unlinked dispenser fixtures: both dispensers must exist, be enabled, and link to departments");
    }
    console.log(`  ✅ Dispenser Fixtures & Relationships: verified 2 enabled dispensers linked to departments`);

    // 8. PostgREST Schema Cache Relationship Probe: departments-to-counters embedded resource query
    console.log('  🔍 Probing PostgREST schema cache relationship (/departments?select=*,counters:counters(*))...');
    const pgrstProbe = await makeRequest(
      `http://127.0.0.1:${GATEWAY_PORT}/rest/v1/departments?select=*,counters:counters(*)`,
      'GET',
      null,
      {
        'apikey': serviceRoleToken,
        'Authorization': `Bearer ${serviceRoleToken}`
      }
    );

    if (pgrstProbe.status !== 200) {
      const logDump = postgrestLogs.slice(-20).join('\n');
      throw new Error(
        `PostgREST relationship probe failed with HTTP ${pgrstProbe.status}: ${JSON.stringify(pgrstProbe.data)}\n` +
        `Captured PostgREST Diagnostics (redacted):\n${logDump || '  (No logs captured)'}`
      );
    }
    const deptsFound = Array.isArray(pgrstProbe.data) ? pgrstProbe.data : [];
    if (deptsFound.length === 0) throw new Error("PostgREST returned empty department list");
    const pharmacy = deptsFound.find(d => d.name === 'Pharmacy');
    if (!pharmacy || !Array.isArray(pharmacy.counters) || pharmacy.counters.length === 0) {
      throw new Error("PostgREST departments-to-counters embedded join returned no counters for Pharmacy");
    }
    console.log(`  ✅ PostgREST Schema Cache: Successfully resolved /departments with embedded counters (${deptsFound.length} departments found)`);

    // 9. PostgREST Schema Cache Probe for Patients
    console.log('  🔍 Probing PostgREST schema cache for patients (/patients?select=id,name,patient_id)...');
    const pgrstPatientProbe = await makeRequest(
      `http://127.0.0.1:${GATEWAY_PORT}/rest/v1/patients?select=id,name,patient_id`,
      'GET',
      null,
      {
        'apikey': serviceRoleToken,
        'Authorization': `Bearer ${serviceRoleToken}`
      }
    );
    if (pgrstPatientProbe.status !== 200 || !Array.isArray(pgrstPatientProbe.data) || pgrstPatientProbe.data.length < 2) {
      throw new Error(`PostgREST patients probe failed with HTTP ${pgrstPatientProbe.status}: ${JSON.stringify(pgrstPatientProbe.data)}`);
    }
    console.log(`  ✅ PostgREST Schema Cache: Successfully resolved /patients (${pgrstPatientProbe.data.length} patients accessible)`);
  } finally {
    await verifyClient.end();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Step 4: Launch Isolated Backend Server
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n── Step 4: Starting Isolated Backend Server ──');
  backendPort = await findAvailablePort(backendPort);
  console.log(`  Target Backend Port: ${backendPort}`);

  const serverPath = path.join(__dirname, '..', 'server.js');
  const backendEnv = {
    ...process.env,
    PORT: String(backendPort),
    SUPABASE_URL: `http://127.0.0.1:${GATEWAY_PORT}`,
    SUPABASE_ANON_KEY: anonToken,
    SUPABASE_SERVICE_ROLE_KEY: serviceRoleToken,
    JWT_SECRET: 'test-backend-jwt-secret',
    NODE_ENV: 'test',
    ISOLATED_TEST_DB: 'true',
    AUTO_OFFLINE_FALLBACK: 'false',
    OFFLINE_MODE: 'false'
  };

  backendExitedEarly = false;
  backendExitCode = null;
  backendExitSignal = null;
  backendSpawnError = null;

  backendProcess = spawn(process.execPath, [serverPath], {
    cwd: path.join(__dirname, '..'),
    env: backendEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  backendProcess.stdout.on('data', d => handleBackendOutput(d, false));
  backendProcess.stderr.on('data', d => handleBackendOutput(d, true));

  backendProcess.on('exit', (code, sig) => {
    backendExitedEarly = true;
    backendExitCode = code;
    backendExitSignal = sig;
  });

  backendProcess.on('error', (err) => {
    backendSpawnError = err;
    console.error('  🛑 Backend process spawn error:', redact(err.message));
  });

  try {
    const readiness = await waitForBackendReadiness(`http://127.0.0.1:${backendPort}/api/health`, 40, 500);
    console.log(`  ✅ Isolated backend is online at http://127.0.0.1:${backendPort} (HTTP 200 in ${readiness.elapsed}s after ${readiness.attempts} probe(s))`);
  } catch (err) {
    console.error(`\n🛑 ${err.message}`);
    cleanup();
    process.exit(1);
  }

  // Test backend GET /api/departments
  const deptHealthCheck = await makeRequest(`http://127.0.0.1:${backendPort}/api/departments`);
  if (deptHealthCheck.status !== 200) {
    const logDump = backendLogs.slice(-25).join('\n');
    console.error(`🛑 GET /api/departments failed on isolated backend: HTTP ${deptHealthCheck.status}`);
    console.error(`Captured Backend Diagnostics (redacted):\n${logDump || '  (No logs captured)'}`);
    cleanup();
    process.exit(1);
  }
  console.log(`  ✅ Backend GET /api/departments responded with HTTP 200 OK (${deptHealthCheck.data?.length} departments resolved)`);

  // ──────────────────────────────────────────────────────────────────────────
  // Step 5: Execute Full HTTP Verification Suite
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n── Step 5: Running 7-Scenario HTTP Verification Suite ──');
  const testScriptPath = path.join(__dirname, 'verify_post_migration_integration.js');
  
  const testProc = spawn(process.execPath, [testScriptPath], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      TEST_SERVER_URL: `http://127.0.0.1:${backendPort}`,
      SUPABASE_URL: `http://127.0.0.1:${GATEWAY_PORT}`,
      SUPABASE_SERVICE_ROLE_KEY: serviceRoleToken,
      PG_TEST_PASSWORD: PG_PASSWORD,
      PG_TEST_PORT: String(PG_PORT),
      PG_TEST_USER: PG_USER,
      PG_TEST_DB: PG_DB,
      ISOLATED_TEST_DB: 'true'
    },
    stdio: 'inherit'
  });

  testProc.on('close', (code) => {
    cleanup();
    console.log('\n═══════════════════════════════════════════════════════════════');
    if (code === 0) {
      console.log('🎉 100% VERIFICATION PASSED IN FULLY ISOLATED ENVIRONMENT!');
      console.log('   All HTTP endpoints, RPC resolution, idempotency, deduplication,');
      console.log('   parameter conflicts, recovery, and print security verified.');
    } else {
      console.error(`❌ Verification suite finished with exit code ${code}`);
    }
    console.log('═══════════════════════════════════════════════════════════════\n');
    process.exit(code);
  });
}

function cleanup() {
  console.log('\n🧹 Cleaning up isolated processes...');
  if (backendProcess && !backendProcess.killed) {
    backendProcess.kill();
    console.log('  🔌 Backend server stopped.');
  }
  if (gatewayServer) {
    gatewayServer.close();
    console.log('  🔌 Gateway stopped.');
  }
  if (postgrestProcess && !postgrestProcess.killed) {
    postgrestProcess.kill();
    console.log('  🔌 PostgREST stopped.');
  }
  const confPath = path.join(__dirname, 'postgrest_test.conf');
  if (fs.existsSync(confPath)) {
    try { fs.unlinkSync(confPath); } catch (e) {}
  }
}

process.on('SIGINT', () => { cleanup(); process.exit(1); });
process.on('SIGTERM', () => { cleanup(); process.exit(1); });

run().catch(err => {
  console.error('💥 Unhandled error:', redact(err.message));
  cleanup();
  process.exit(1);
});
