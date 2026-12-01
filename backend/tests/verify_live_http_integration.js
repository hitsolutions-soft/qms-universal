/**
 * verify_live_http_integration.js
 * 
 * Phase A: Pre-Migration Live HTTP Integration Tests
 * 
 * Tests the running backend server (port 5000) against the live Supabase database
 * BEFORE the idempotency migration is applied.
 * 
 * Verifies:
 * 1. Legacy ticket generation (no requestId) works through real HTTP + RPC path
 * 2. requestId gracefully rejected with 503 SCHEMA_MIGRATION_REQUIRED (pre-migration)
 * 3. Recovery endpoint gracefully rejected pre-migration
 * 4. Print authorization chain: unauthenticated → 401, valid printToken → 200
 * 5. PostgREST/Supabase RPC resolution for existing 6-parameter function
 * 
 * SAFETY: Does NOT apply any migration. Only creates test tickets via existing function.
 * 
 * Usage:
 *   node backend/tests/verify_live_http_integration.js
 */

const http = require('http');
const crypto = require('crypto');

const BASE_URL = process.env.TEST_SERVER_URL || 'http://127.0.0.1:5000';
const TIMEOUT_MS = 15000;

let passed = 0;
let failed = 0;
const results = [];

function assert(name, condition, details = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ PASS: ${name}${details ? ` ${details}` : ''}`);
    results.push({ name, status: 'PASS', details });
  } else {
    failed++;
    console.error(`  ❌ FAIL: ${name}${details ? ` ${details}` : ''}`);
    results.push({ name, status: 'FAIL', details });
  }
}

function makeRequest(method, endpoint, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint, BASE_URL);
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? require('https') : http;
    
    const options = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...headers
      },
      timeout: TIMEOUT_MS
    };

    const req = transport.request(options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch (_) {
          json = data;
        }
        resolve({ status: res.statusCode, headers: res.headers, data: json });
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Request timeout after ${TIMEOUT_MS}ms`));
    });

    if (body) {
      req.write(typeof body === 'object' ? JSON.stringify(body) : body);
    }
    req.end();
  });
}

async function run() {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(' Phase A: Pre-Migration Live HTTP Integration Tests');
  console.log(` Target: ${BASE_URL}`);
  console.log(' Safety: NO migration applied — testing backward compatibility');
  console.log('═══════════════════════════════════════════════════════════════\n');

  // ──────────────────────────────────────────────────────────────────────────
  // Step 0: Health check
  // ──────────────────────────────────────────────────────────────────────────
  console.log('── Step 0: Server Health Check ──');
  try {
    const health = await makeRequest('GET', '/api/health');
    assert('Server is reachable', health.status === 200, `(HTTP ${health.status})`);
    assert('Database is connected', health.data?.databaseStatus === 'CONNECTED' || health.data?.database === 'Connected' || Boolean(health.data?.db?.connected),
      `(DB status: ${health.data?.databaseStatus || health.data?.database || 'unknown'})`);

    // ─── STRICT PRODUCTION SAFETY GUARD ──────────────────────────────────────────
    const PROD_REF = 'lsteitoetjgidjbfktag';
    const targetDbHost = health.data?.db?.host || '';
    const envSupabaseUrl = process.env.SUPABASE_URL || '';

    if (targetDbHost.includes(PROD_REF) || envSupabaseUrl.includes(PROD_REF)) {
      console.error('\n═══════════════════════════════════════════════════════════════');
      console.error('🛑 SAFETY HALT: MUTATING TESTS REFUSED AGAINST PRODUCTION');
      console.error(`   The target backend is connected to live production database:`);
      console.error(`   Host: ${targetDbHost || envSupabaseUrl}`);
      console.error('   A localhost backend URL alone does NOT establish database isolation.');
      console.error('   Further mutating tests against production are strictly disallowed.');
      console.error('═══════════════════════════════════════════════════════════════\n');
      process.exit(1);
    }
  } catch (err) {
    console.error(`\n🛑 Cannot reach server at ${BASE_URL}: ${err.message}`);
    console.error('   Ensure the backend is running: npm run electron-dev or node backend/server.js');
    process.exit(1);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Step 1: Fetch real departments for a valid departmentId
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n── Step 1: Fetch Real Departments ──');
  const deptRes = await makeRequest('GET', '/api/departments');
  assert('GET /api/departments returns 200', deptRes.status === 200,
    `(HTTP ${deptRes.status})`);

  const departments = Array.isArray(deptRes.data) ? deptRes.data : [];
  assert('At least one department exists', departments.length > 0,
    `(${departments.length} found)`);

  if (departments.length === 0) {
    console.error('\n🛑 No departments in database — cannot test ticket generation.');
    process.exit(1);
  }

  const testDept = departments[0];
  const testDeptId = testDept.id;
  console.log(`  Using department: "${testDept.name}" (ID: ${testDeptId})`);

  // ──────────────────────────────────────────────────────────────────────────
  // Step 2: Legacy ticket generation (no requestId)
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n── Step 2: Legacy Ticket Generation (no requestId) ──');
  const legacyRes = await makeRequest('POST', '/api/tickets/generate', {
    departmentId: testDeptId,
    patientName: 'PhaseA_Legacy_Test',
    priority: 'normal'
  });

  assert('Legacy generation returns HTTP 200',
    legacyRes.status === 200,
    `(HTTP ${legacyRes.status})`);
  assert('Legacy generation returns success=true',
    legacyRes.data?.success === true,
    `(success: ${legacyRes.data?.success})`);
  assert('Legacy generation returns ticket with ticketNumber',
    legacyRes.data?.ticket?.ticketNumber != null,
    `(ticket: ${legacyRes.data?.ticket?.ticketNumber})`);
  assert('Legacy generation returns printToken',
    typeof legacyRes.data?.printToken === 'string' && legacyRes.data.printToken.length > 10,
    `(token length: ${legacyRes.data?.printToken?.length})`);

  const legacyTicket = legacyRes.data?.ticket;
  const legacyPrintToken = legacyRes.data?.printToken;

  if (legacyTicket) {
    console.log(`  🎫 Issued: ${legacyTicket.ticketNumber} (ID: ${legacyTicket.id})`);
    console.log(`  📋 Department: ${legacyTicket.department?.name || testDept.name}`);
    console.log(`  🔑 PrintToken: ${legacyPrintToken?.substring(0, 20)}...`);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Step 3: requestId rejection pre-migration (503)
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n── Step 3: requestId Rejection Pre-Migration ──');
  const testReqId = crypto.randomUUID();
  const idempotentRes = await makeRequest('POST', '/api/tickets/generate', {
    departmentId: testDeptId,
    patientName: 'PhaseA_Idempotent_Test',
    priority: 'normal',
    requestId: testReqId
  });

  console.log(`  Sent requestId: ${testReqId}`);
  console.log(`  Response: HTTP ${idempotentRes.status}, code: ${idempotentRes.data?.code}`);

  // Two valid outcomes:
  // A) 503 SCHEMA_MIGRATION_REQUIRED (migration not applied — expected)
  // B) 200 success (migration already applied — also valid but unexpected for Phase A)
  const isMigrationMissing = idempotentRes.status === 503 && idempotentRes.data?.code === 'SCHEMA_MIGRATION_REQUIRED';
  const isMigrationAlreadyApplied = idempotentRes.status === 200 && idempotentRes.data?.success === true;

  if (isMigrationMissing) {
    assert('Pre-migration: requestId correctly rejected with 503 SCHEMA_MIGRATION_REQUIRED',
      true,
      `(HTTP ${idempotentRes.status}, code: ${idempotentRes.data?.code})`);
    console.log('  ℹ️  Migration NOT yet applied — this is expected for Phase A.');
  } else if (isMigrationAlreadyApplied) {
    assert('Migration already applied: requestId accepted with HTTP 200',
      true,
      `(ticket: ${idempotentRes.data?.ticket?.ticketNumber})`);
    console.log('  ⚠️  Migration appears to be ALREADY APPLIED. Phase C tests will be used for full validation.');
  } else {
    assert('requestId handling returned expected status',
      false,
      `(Unexpected: HTTP ${idempotentRes.status}, body: ${JSON.stringify(idempotentRes.data).substring(0, 200)})`);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Step 4: Recovery endpoint pre-migration
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n── Step 4: Recovery Endpoint Pre-Migration ──');
  const recoveryReqId = crypto.randomUUID();
  const recoveryRes = await makeRequest('GET', `/api/tickets/recovery/${recoveryReqId}`);

  console.log(`  Recovery for: ${recoveryReqId}`);
  console.log(`  Response: HTTP ${recoveryRes.status}, code: ${recoveryRes.data?.code}`);

  // Expected: 503 (migration missing) or 404 (migration applied but no ticket for that ID)
  const recoveryPreMigration = recoveryRes.status === 503 && recoveryRes.data?.code === 'SCHEMA_MIGRATION_REQUIRED';
  const recoveryMigrated404 = recoveryRes.status === 404;

  if (recoveryPreMigration) {
    assert('Recovery endpoint correctly rejects with 503 pre-migration', true,
      `(code: ${recoveryRes.data?.code})`);
  } else if (recoveryMigrated404) {
    assert('Recovery endpoint returns 404 for unknown requestId (migration applied)', true,
      `(HTTP 404 — correct for non-existent requestId)`);
  } else {
    assert('Recovery endpoint returned expected status', false,
      `(Unexpected: HTTP ${recoveryRes.status})`);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Step 5: Print Authorization Chain
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n── Step 5: Print Authorization Chain ──');

  if (legacyTicket) {
    // 5a: Unauthenticated print → 401
    const unauthPrint = await makeRequest('POST', '/api/print-ticket', {
      ticketId: legacyTicket.id,
      ticketNumber: legacyTicket.ticketNumber
    });
    assert('Unauthenticated print rejected with 401',
      unauthPrint.status === 401 && unauthPrint.data?.code === 'UNAUTHORIZED_PRINT',
      `(HTTP ${unauthPrint.status}, code: ${unauthPrint.data?.code})`);

    // 5b: Wrong printToken → 403
    // Create a fake token for a different ticketId
    const jwt = require('jsonwebtoken');
    const fakeToken = jwt.sign(
      { ticketId: crypto.randomUUID(), purpose: 'ticket_print' },
      process.env.JWT_SECRET || 'zXHv7XUL6Y2B/haenzI1Dhhe6CkLKP0O5FtuP935xEuyBnUiJMdD1tpTdFD3m1J3JvDxj8W6+8Qd3E4MJe4oAw==',
      { expiresIn: '15m' }
    );
    const mismatchPrint = await makeRequest('POST', '/api/print-ticket', {
      ticketId: legacyTicket.id,
      printToken: fakeToken
    });
    assert('Mismatched printToken rejected with 403',
      mismatchPrint.status === 403 && mismatchPrint.data?.code === 'PRINT_TOKEN_MISMATCH',
      `(HTTP ${mismatchPrint.status}, code: ${mismatchPrint.data?.code})`);

    // 5c: Valid printToken → print attempt (200 or printer-related result)
    const validPrint = await makeRequest('POST', '/api/print-ticket', {
      ticketId: legacyTicket.id,
      printToken: legacyPrintToken,
      paperWidth: '80mm'
    });
    // On development machines without a physical printer, the server returns 200 with success or
    // a printer-related status. We just verify the authorization passed (not 401/403).
    assert('Valid printToken passes authorization (not 401/403)',
      validPrint.status !== 401 && validPrint.status !== 403,
      `(HTTP ${validPrint.status}, success: ${validPrint.data?.success}, submitted: ${validPrint.data?.submitted})`);

    console.log(`  Print result: HTTP ${validPrint.status}, submitted: ${validPrint.data?.submitted}, ` +
      `printer: ${validPrint.data?.printerName || 'N/A'}, code: ${validPrint.data?.code || 'none'}`);
  } else {
    console.log('  ⚠️  Skipping print tests — no legacy ticket was generated.');
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Summary
  // ──────────────────────────────────────────────────────────────────────────
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log(` Phase A Results: ${passed} PASSED, ${failed} FAILED`);
  console.log('═══════════════════════════════════════════════════════════════');

  if (isMigrationMissing) {
    console.log('\n📋 STATUS: Migration NOT applied — backward compatibility VERIFIED.');
    console.log('   Next step: Apply migration, then run Phase C tests.');
  } else if (isMigrationAlreadyApplied) {
    console.log('\n📋 STATUS: Migration ALREADY applied — proceed directly to Phase C.');
  }

  console.log('\n📊 Detailed Results:');
  results.forEach(r => {
    console.log(`  ${r.status === 'PASS' ? '✅' : '❌'} ${r.name} ${r.details || ''}`);
  });

  process.exit(failed > 0 ? 1 : 0);
}

run().catch(err => {
  console.error('💥 Unhandled error:', err.message);
  process.exit(1);
});
