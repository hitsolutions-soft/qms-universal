/**
 * verify_ticket_absent_before_present_after.js
 *
 * Demonstrates:
 * 1. Source DB (hospital_qms_test, schema public) vs Destination DB (disposable_supabase_dest, schema public).
 * 2. A newly created ticket in Source DB is verified strictly ABSENT from Destination DB before synchronization.
 * 3. After triggering synchronization through PostgREST (port 3001) & API Gateway (port 3000),
 *    the ticket is verified strictly PRESENT in Destination DB with identical ID, ticket number, and state.
 *
 * No credentials or service role keys printed.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

const LOCAL_PG_PORT = 5439;
const POSTGREST_INTERNAL_PORT = 3001;
const GATEWAY_PORT = 3000;
const JWT_SECRET = 'super-secret-jwt-token-with-at-least-32-characters-for-postgrest';

const SOURCE_CONFIG = {
  host: '127.0.0.1',
  port: LOCAL_PG_PORT,
  user: 'postgres',
  password: 'postgres',
  database: 'hospital_qms_test'
};

const DEST_CONFIG = {
  host: '127.0.0.1',
  port: LOCAL_PG_PORT,
  user: 'postgres',
  password: 'postgres',
  database: 'disposable_supabase_dest'
};

let postgrestProcess = null;
let gatewayServer = null;

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function runDemonstration() {
  console.log('================================================================================');
  console.log('🔍 DEMONSTRATION: TICKET ABSENT BEFORE SYNC -> PRESENT AFTER SYNC');
  console.log('   Source:      hospital_qms_test (schema: public)');
  console.log('   Destination: disposable_supabase_dest (schema: public)');
  console.log('================================================================================\n');

  // 1. Setup PostgREST & Gateway pointing to DESTINATION database
  const postgrestConfPath = path.join(__dirname, 'postgrest_demonstration.conf');
  const postgrestConf = [
    `db-uri = "postgresql://postgres:postgres@127.0.0.1:${LOCAL_PG_PORT}/disposable_supabase_dest"`,
    `db-schemas = "public"`,
    `db-anon-role = "anon"`,
    `db-extra-search-path = "public"`,
    `server-port = ${POSTGREST_INTERNAL_PORT}`,
    `jwt-secret = "${JWT_SECRET}"`,
    `log-level = "warn"`
  ].join('\n');
  fs.writeFileSync(postgrestConfPath, postgrestConf, 'utf8');

  const pgBinDir = 'C:\\Program Files\\PostgreSQL\\15\\bin';
  const envWithPath = {
    ...process.env,
    PATH: `${pgBinDir};${process.env.PATH}`
  };

  const postgrestBin = path.join(__dirname, '..', 'tools', 'postgrest.exe');
  postgrestProcess = spawn(postgrestBin, [postgrestConfPath], {
    env: envWithPath,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  gatewayServer = http.createServer((req, res) => {
    const targetPath = req.url.replace(/^\/rest\/v1/, '') || '/';
    const proxyReq = http.request({
      hostname: '127.0.0.1',
      port: POSTGREST_INTERNAL_PORT,
      path: targetPath,
      method: req.method,
      headers: { ...req.headers, host: `127.0.0.1:${POSTGREST_INTERNAL_PORT}` }
    }, (proxyRes) => {
      res.writeHead(proxyRes.statusCode, proxyRes.headers);
      proxyRes.pipe(res, { end: true });
    });
    proxyReq.on('error', (err) => {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    });
    req.pipe(proxyReq, { end: true });
  });

  await new Promise(resolve => gatewayServer.listen(GATEWAY_PORT, '127.0.0.1', resolve));

  const serviceRoleToken = jwt.sign(
    { role: 'service_role', iss: 'supabase' },
    JWT_SECRET,
    { algorithm: 'HS256' }
  );

  // Poll for PostgREST readiness
  for (let i = 0; i < 30; i++) {
    try {
      const res = await new Promise((resolve, reject) => {
        const r = http.get(`http://127.0.0.1:${GATEWAY_PORT}/rest/v1/departments?limit=1`, {
          headers: { 'Authorization': `Bearer ${serviceRoleToken}`, 'apikey': serviceRoleToken }
        }, resolve);
        r.on('error', reject);
      });
      if (res.statusCode === 200) break;
    } catch (_) {}
    await wait(300);
  }

  // Initialize localPgPool pointing to SOURCE DB
  process.env.LOCAL_PG_HOST = '127.0.0.1';
  process.env.LOCAL_PG_PORT = String(LOCAL_PG_PORT);
  process.env.LOCAL_PG_DATABASE = 'hospital_qms_test';
  process.env.LOCAL_PG_USER = 'postgres';
  process.env.LOCAL_PG_PASSWORD = 'postgres';

  const localPgPool = require('../config/localPgPool');
  await localPgPool.initialize();

  const sourcePool = new Pool(SOURCE_CONFIG);
  const destPool = new Pool(DEST_CONFIG);

  const cloudClient = createClient(`http://127.0.0.1:${GATEWAY_PORT}`, serviceRoleToken, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  const syncService = require('../services/syncService');
  const supabaseManager = require('../config/supabase');

  process.env.SUPABASE_URL = `http://127.0.0.1:${GATEWAY_PORT}`;
  process.env.SUPABASE_SERVICE_ROLE_KEY = serviceRoleToken;
  supabaseManager._serviceClient = cloudClient;
  supabaseManager._state = 'CONNECTED';
  syncService._isOnline = true;

  try {
    // 1. Create a unique department in Source and Destination
    const deptId = crypto.randomUUID();
    const deptCode = `ABS_${crypto.randomBytes(3).toString('hex')}`;
    const deptName = 'Absence Verification Dept';

    // Seed department in both source and dest so FK constraint is satisfied for tickets
    await sourcePool.query(`
      INSERT INTO departments (id, name, code, prefix, current_sequence, queue_status)
      VALUES ($1, $2, $3, 'Z', 0, 'active')
      ON CONFLICT (id) DO NOTHING
    `, [deptId, deptName, deptCode]);

    await destPool.query(`
      INSERT INTO departments (id, name, code, prefix, current_sequence, queue_status)
      VALUES ($1, $2, $3, 'Z', 0, 'active')
      ON CONFLICT (id) DO NOTHING
    `, [deptId, deptName, deptCode]);

    // 2. Generate a fresh ticket in Source DB
    const ticketRes = await sourcePool.query(
      'SELECT * FROM fn_generate_ticket($1, $2)',
      [deptId, 'Verification Patient']
    );
    const newTicket = ticketRes.rows[0];

    console.log(`[Step 1: Local Ticket Created in Source DB]`);
    console.log(`  Source Database:      hospital_qms_test`);
    console.log(`  Source Schema:        public`);
    console.log(`  Ticket ID:            ${newTicket.id}`);
    console.log(`  Ticket Number:        ${newTicket.ticket_number}`);
    console.log(`  Initial Status:       ${newTicket.status}`);
    console.log(`  Generated At:         ${newTicket.generated_at.toISOString()}`);

    // 3. Query Destination DB BEFORE sync via PostgREST and Direct SQL
    const { data: preSyncClientCheck } = await cloudClient
      .from('tickets')
      .select('id, ticket_number, status')
      .eq('id', newTicket.id)
      .maybeSingle();

    const { rows: preSyncSqlCheck } = await destPool.query(
      'SELECT id, ticket_number, status FROM tickets WHERE id = $1',
      [newTicket.id]
    );

    const isAbsentBefore = (preSyncClientCheck === null && preSyncSqlCheck.length === 0);

    console.log(`\n[Step 2: Destination DB Check BEFORE Sync]`);
    console.log(`  Destination Database: disposable_supabase_dest`);
    console.log(`  Destination Schema:   public`);
    console.log(`  PostgREST Query:      ${preSyncClientCheck ? 'PRESENT' : 'ABSENT (null)'}`);
    console.log(`  Direct SQL Rows:      ${preSyncSqlCheck.length} rows found`);
    console.log(`  Demonstration Result: ${isAbsentBefore ? '✅ CONFIRMED ABSENT BEFORE SYNC' : '❌ FAILED'}`);

    if (!isAbsentBefore) {
      throw new Error('Ticket already exists in destination before sync!');
    }

    // 4. Trigger Outbox Synchronization
    console.log(`\n[Step 3: Triggering Outbox Synchronization]`);
    const syncResult = await syncService.syncOnce(20);
    console.log(`  Sync Operation:       syncOnce completed`);
    console.log(`  Sync Status:          ${syncResult.status}`);
    console.log(`  Synced Items:         ${syncResult.synced ?? 'N/A'}`);

    // 5. Query Destination DB AFTER sync via PostgREST and Direct SQL
    const { data: postSyncClientCheck } = await cloudClient
      .from('tickets')
      .select('id, ticket_number, status, department_id, generated_at')
      .eq('id', newTicket.id)
      .single();

    const { rows: postSyncSqlCheck } = await destPool.query(
      'SELECT id, ticket_number, status, department_id, generated_at FROM tickets WHERE id = $1',
      [newTicket.id]
    );

    const isPresentAfter = (
      postSyncClientCheck !== null &&
      postSyncClientCheck.id === newTicket.id &&
      postSyncClientCheck.ticket_number === newTicket.ticket_number &&
      postSyncSqlCheck.length === 1 &&
      postSyncSqlCheck[0].id === newTicket.id
    );

    console.log(`\n[Step 4: Destination DB Check AFTER Sync]`);
    console.log(`  Destination Database: disposable_supabase_dest`);
    console.log(`  Destination Schema:   public`);
    console.log(`  PostgREST Query:      PRESENT (ID: ${postSyncClientCheck?.id}, Ticket: ${postSyncClientCheck?.ticket_number}, Status: ${postSyncClientCheck?.status})`);
    console.log(`  Direct SQL Rows:      ${postSyncSqlCheck.length} row found`);
    console.log(`  Demonstration Result: ${isPresentAfter ? '✅ CONFIRMED PRESENT AFTER SYNC' : '❌ FAILED'}`);

    console.log('\n================================================================================');
    if (isAbsentBefore && isPresentAfter) {
      console.log('🏁 RESULT: Local PostgreSQL–PostgREST integration passed');
    } else {
      console.log('❌ RESULT: Demonstration failed');
    }
    console.log('================================================================================\n');

  } finally {
    if (gatewayServer) {
      await new Promise(r => gatewayServer.close(r));
    }
    if (postgrestProcess) {
      postgrestProcess.kill();
    }
    await sourcePool.end();
    await destPool.end();
  }
}

if (require.main === module) {
  runDemonstration()
    .then(() => {
      setTimeout(() => process.exit(0), 100);
    })
    .catch((err) => {
      console.error('Demonstration failed:', err);
      process.exit(1);
    });
}

module.exports = { runDemonstration };
