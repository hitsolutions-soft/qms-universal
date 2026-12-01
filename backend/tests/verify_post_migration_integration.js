/**
 * verify_post_migration_integration.js
 * 
 * Phase C: Post-Migration Full Integration Test Suite
 * 
 * Tests the running backend server against Supabase AFTER the
 * 20260914000001_ticket_issuance_idempotency.sql migration is applied.
 * 
 * Verifies:
 * 1. Issuance with p_request_id through real HTTP /api/tickets/generate route
 * 2. Idempotent replay (same requestId) returns identical ticket without advancing sequence
 * 3. Concurrent deduplication (10 simultaneous HTTP requests with identical requestId and payload):
 *    - All 10 callers receive HTTP 200
 *    - All 10 ticket IDs and ticket numbers match
 *    - Exactly 1 ticket stored in qms_test for the requestId
 *    - Department current_sequence advances by exactly 1 (delta = 1)
 * 4. Conflicting parameter rejection:
 *    - Strictly requires HTTP 409 and IDEMPOTENCY_CONFLICT code (rejects HTTP 500)
 * 5. Ticket recovery via GET /api/tickets/recovery/:requestId
 * 6. Print authorization with printToken from issuance and recovery
 * 7. Legacy ticket generation (no requestId) continues to work seamlessly
 * 
 * Usage:
 *   $env:TEST_SERVER_URL="http://127.0.0.1:5005"
 *   node backend/tests/verify_post_migration_integration.js
 */

const http = require('http');
const crypto = require('crypto');
const { Client } = require('pg');

const BASE_URL = process.env.TEST_SERVER_URL || 'http://127.0.0.1:5005';
const TIMEOUT_MS = 20000;

const PG_PASSWORD = process.env.PG_TEST_PASSWORD;
const PG_PORT = parseInt(process.env.PG_TEST_PORT || '5432', 10);
const PG_USER = process.env.PG_TEST_USER || 'postgres';
const PG_DB = process.env.PG_TEST_DB || 'qms_test';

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
  return new Promise((resolve) => {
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
        let parsed = null;
        try {
          parsed = JSON.parse(data);
        } catch (e) {
          parsed = data;
        }
        resolve({
          status: res.statusCode,
          headers: res.headers,
          data: parsed
        });
      });
    });

    req.on('error', (err) => {
      resolve({
        status: 0,
        headers: {},
        data: { error: err.message }
      });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({
        status: 408,
        headers: {},
        data: { error: 'Request timed out' }
      });
    });

    if (body) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

async function run() {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(' Phase C: Post-Migration Full Integration Test Suite');
  console.log(` Target Server: ${BASE_URL}`);
  console.log(' Scope: Full idempotency, concurrency, recovery & print auth');
  console.log('═══════════════════════════════════════════════════════════════\n');

  // Optional direct database client for sequence and storage verification in qms_test
  let dbClient = null;
  if (PG_PASSWORD) {
    dbClient = new Client({
      host: '127.0.0.1',
      port: PG_PORT,
      user: PG_USER,
      password: PG_PASSWORD,
      database: PG_DB
    });
    try {
      await dbClient.connect();
      console.log(`  🔌 Direct verification connection to ${PG_DB} established.`);
    } catch (err) {
      console.warn(`  ⚠️ Could not establish direct PG client: ${err.message}. Relying on HTTP assertions.`);
      dbClient = null;
    }
  }

  try {
    // ──────────────────────────────────────────────────────────────────────────
    // Step 0: Server Health Check
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 0: Server Health Check ──');
    const health = await makeRequest('GET', '/api/health');
    assert('Server is reachable', health.status === 200, `(HTTP ${health.status})`);
    assert('Database is connected', health.data?.databaseStatus === 'CONNECTED' || health.data?.database === 'Connected' || Boolean(health.data?.db?.connected),
      `(DB status: ${health.data?.databaseStatus || health.data?.database || 'unknown'})`);

    if (health.status !== 200) {
      console.error('🛑 Server not running. Aborting.');
      process.exit(1);
    }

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
      console.error('   Run these tests ONLY against a local PostgreSQL + PostgREST instance');
      console.error('   or an isolated staging project.');
      console.error('═══════════════════════════════════════════════════════════════\n');
      process.exit(1);
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Step 1: Fetch Real Departments
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 1: Department Resolution ──');
    const deptRes = await makeRequest('GET', '/api/departments');
    assert('GET /api/departments returns 200', deptRes.status === 200, `(HTTP ${deptRes.status})`);
    
    const departments = Array.isArray(deptRes.data) ? deptRes.data : deptRes.data?.departments || [];
    assert('At least one department exists', departments.length >= 1, `(${departments.length} found)`);

    if (departments.length === 0) {
      console.error('🛑 No departments available. Aborting.');
      process.exit(1);
    }

    const primaryDept = departments[0];
    const secondaryDept = departments.length > 1 ? departments[1] : null;
    console.log(`  Primary Department: "${primaryDept.name}" (ID: ${primaryDept.id})`);
    if (secondaryDept) {
      console.log(`  Secondary Department: "${secondaryDept.name}" (ID: ${secondaryDept.id})`);
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Step 1b: Dispenser Resolution
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 1b: Dispenser Resolution ──');
    const dispRes = await makeRequest('GET', '/api/dispensers');
    let testDispensers = Array.isArray(dispRes.data) ? dispRes.data : dispRes.data?.dispensers || [];
    if (testDispensers.length < 2) {
      testDispensers = [
        { id: '1bd633a6-3605-4edb-941a-cf26a3c8004c', dispenserId: 'TEST-DISP-01', name: 'Main Kiosk' },
        { id: '2cd633a6-3605-4edb-941a-cf26a3c8004d', dispenserId: 'TEST-DISP-02', name: 'Secondary Kiosk' }
      ];
    }
    const primaryDispenser = testDispensers[0];
    const secondaryDispenser = testDispensers[1];
    const primaryDispenserId = primaryDispenser.id;
    const secondaryDispenserId = secondaryDispenser.id;
    console.log(`  Primary Dispenser: "${primaryDispenser.dispenserId || primaryDispenser.name}" (ID: ${primaryDispenserId})`);
    console.log(`  Secondary Dispenser: "${secondaryDispenser.dispenserId || secondaryDispenser.name}" (ID: ${secondaryDispenserId})`);

    // ──────────────────────────────────────────────────────────────────────────
    // Step 1c: Patient Fixture Resolution & Pre-Flight Verification
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 1c: Patient Fixture Resolution & Pre-Flight Verification ──');
    let testPatients = [];

    if (dbClient) {
      // Ensure default hospital exists
      await dbClient.query(`
        INSERT INTO hospitals (id, name, code, is_active)
        VALUES ('00000000-0000-0000-0000-000000000001'::uuid, 'Hospital Name', 'HOSP-MAIN', TRUE)
        ON CONFLICT (id) DO NOTHING;
      `);

      // Query or ensure two synthetic patient fixtures exist
      const pRes = await dbClient.query(`
        SELECT id, name, patient_id, hospital_id
        FROM patients
        WHERE id IN ('3fa85f64-5717-4562-b3fc-2c963f66afa6'::uuid, '4fa85f64-5717-4562-b3fc-2c963f66afa7'::uuid)
        ORDER BY patient_id;
      `);

      if (pRes.rows.length < 2) {
        console.log('  🌱 Seeding synthetic patient records in qms_test...');
        await dbClient.query(`
          INSERT INTO patients (id, hospital_id, patient_id, name, phone, gender)
          VALUES 
            ('3fa85f64-5717-4562-b3fc-2c963f66afa6'::uuid, '00000000-0000-0000-0000-000000000001'::uuid, 'PAT-TEST-001', 'Test Patient Alpha', '03001234567', 'male'),
            ('4fa85f64-5717-4562-b3fc-2c963f66afa7'::uuid, '00000000-0000-0000-0000-000000000001'::uuid, 'PAT-TEST-002', 'Test Patient Beta', '03007654321', 'female')
          ON CONFLICT (id) DO UPDATE SET 
            name = EXCLUDED.name,
            phone = EXCLUDED.phone,
            patient_id = EXCLUDED.patient_id;
        `);
        const recheck = await dbClient.query(`
          SELECT id, name, patient_id, hospital_id
          FROM patients
          WHERE id IN ('3fa85f64-5717-4562-b3fc-2c963f66afa6'::uuid, '4fa85f64-5717-4562-b3fc-2c963f66afa7'::uuid)
          ORDER BY patient_id;
        `);
        testPatients = recheck.rows;
      } else {
        testPatients = pRes.rows;
      }

      // Verify tickets_patient_id_fkey exists and is validated
      const pFkCheck = await dbClient.query(`
        SELECT c.conname, c.confdeltype, c.convalidated
        FROM pg_constraint c
        WHERE c.conrelid = 'public.tickets'::regclass
          AND c.confrelid = 'public.patients'::regclass
          AND c.contype = 'f'
          AND c.convalidated = TRUE;
      `);
      assert('Foreign key tickets_patient_id_fkey verified and validated in database',
        pFkCheck.rows.length > 0,
        `(${pFkCheck.rows[0]?.conname || 'not found'})`);

      // Verify tickets_priority_check constraint exists
      const pCheck = await dbClient.query(`
        SELECT conname, pg_get_constraintdef(oid) as def
        FROM pg_constraint
        WHERE conrelid = 'public.tickets'::regclass
          AND contype = 'c'
          AND conname = 'tickets_priority_check';
      `);
      assert('Check constraint tickets_priority_check verified in database',
        pCheck.rows.length > 0,
        `(${pCheck.rows[0]?.def || 'not found'})`);

      // Verify dispenser-to-department links
      const ddCheck = await dbClient.query(`
        SELECT count(*) as count
        FROM dispenser_departments
        WHERE dispenser_id IN ($1, $2);
      `, [primaryDispenserId, secondaryDispenserId]);
      assert('Dispenser-to-department relationships verified in database',
        parseInt(ddCheck.rows[0].count, 10) >= 2,
        `(${ddCheck.rows[0].count} links found)`);
    } else {
      // Standalone mode: fallback to known synthetic IDs
      testPatients = [
        { id: '3fa85f64-5717-4562-b3fc-2c963f66afa6', name: 'Test Patient Alpha', patient_id: 'PAT-TEST-001' },
        { id: '4fa85f64-5717-4562-b3fc-2c963f66afa7', name: 'Test Patient Beta', patient_id: 'PAT-TEST-002' }
      ];
    }

    const primaryPatient = testPatients[0];
    const secondaryPatient = testPatients[1];
    const primaryPatientId = primaryPatient?.id;
    const secondaryPatientId = secondaryPatient?.id;

    assert('Two valid synthetic patient fixtures resolved',
      Boolean(primaryPatientId && secondaryPatientId && primaryPatientId !== secondaryPatientId),
      `(Primary: ${primaryPatientId}, Secondary: ${secondaryPatientId})`);
    assert('Two valid dispenser fixtures resolved',
      Boolean(primaryDispenserId && secondaryDispenserId && primaryDispenserId !== secondaryDispenserId),
      `(Primary: ${primaryDispenserId}, Secondary: ${secondaryDispenserId})`);

    console.log(`  Primary Patient: "${primaryPatient?.name}" (ID: ${primaryPatientId}, Code: ${primaryPatient?.patient_id})`);
    console.log(`  Secondary Patient: "${secondaryPatient?.name}" (ID: ${secondaryPatientId}, Code: ${secondaryPatient?.patient_id})`);

    if (!primaryPatientId || !secondaryPatientId || !primaryDispenserId || !secondaryDispenserId) {
      console.error('🛑 Required patient or dispenser fixtures are invalid or missing. Aborting.');
      process.exit(1);
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Step 2: First Issuance with valid non-NULL patientId & dispenserId
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 2: First Issuance with valid non-NULL patientId & dispenserId ──');
    const primaryRequestId = crypto.randomUUID();
    console.log(`  Generated requestId: ${primaryRequestId}`);
    console.log(`  Target patientId: ${primaryPatientId} (${primaryPatient.name})`);
    console.log(`  Target dispenserId: ${primaryDispenserId}`);

    const issueRes = await makeRequest('POST', '/api/tickets/generate', {
      departmentId: primaryDept.id,
      patientName: 'Idempotency_Verify_Patient',
      patientPhone: '03001234567',
      priority: 'normal',
      patientId: primaryPatientId,
      dispenserId: primaryDispenserId,
      requestId: primaryRequestId
    });

    const issuedTicket = issueRes.data?.ticket;
    const initialPrintToken = issueRes.data?.printToken;
    const initialIssuanceSucceeded = (
      issueRes.status === 200 &&
      issueRes.data?.success === true &&
      Boolean(issuedTicket?.id) &&
      Boolean(issuedTicket?.ticketNumber)
    );

    assert('Initial issuance returns HTTP 200', issueRes.status === 200, `(HTTP ${issueRes.status})`);
    assert('Initial issuance returns success=true', issueRes.data?.success === true);
    assert('Ticket contains valid ticketNumber', Boolean(issuedTicket?.ticketNumber), `(ticket: ${issuedTicket?.ticketNumber})`);
    assert('Ticket contains valid ID', Boolean(issuedTicket?.id), `(ID: ${issuedTicket?.id})`);
    assert('Ticket stores matching non-NULL patient_id',
      Boolean(issuedTicket?.id) && (issuedTicket?.patient_id === primaryPatientId || issuedTicket?.patientId === primaryPatientId),
      `(Expected: ${primaryPatientId}, Got: ${issuedTicket?.patient_id || issuedTicket?.patientId})`);
    assert('Ticket stores matching non-NULL dispenser_id',
      Boolean(issuedTicket?.id) && (issuedTicket?.dispenser_id === primaryDispenserId || issuedTicket?.dispenserId === primaryDispenserId),
      `(Expected: ${primaryDispenserId}, Got: ${issuedTicket?.dispenser_id || issuedTicket?.dispenserId})`);
    assert('Response contains valid scoped printToken',
      Boolean(initialPrintToken && initialPrintToken.length > 50),
      `(length: ${initialPrintToken?.length})`);

    if (!initialIssuanceSucceeded) {
      console.error('🛑 CRITICAL: Initial issuance failed to create a valid ticket.');
      console.error(`   Status: HTTP ${issueRes.status}, Error: ${JSON.stringify(issueRes.data)}`);
      console.error('   Dependent replay, conflict, recovery, and print checks are BLOCKED.');
    } else {
      console.log(`  🎫 Ticket Number: ${issuedTicket?.ticketNumber}`);
      console.log(`  🔑 Scoped Print Token: ${initialPrintToken ? initialPrintToken.substring(0, 25) + '...' : 'none'}`);
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Step 3: Idempotent Replay (Same requestId, matching patientId & dispenserId)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 3: Idempotent Replay (Same requestId, matching patientId & dispenserId) ──');
    let replayRes = null;
    if (initialIssuanceSucceeded) {
      replayRes = await makeRequest('POST', '/api/tickets/generate', {
        departmentId: primaryDept.id,
        patientName: 'Idempotency_Verify_Patient',
        patientPhone: '03001234567',
        priority: 'normal',
        patientId: primaryPatientId,
        dispenserId: primaryDispenserId,
        requestId: primaryRequestId
      });
    }

    assert('Replay request returns HTTP 200',
      initialIssuanceSucceeded && replayRes?.status === 200,
      initialIssuanceSucceeded ? `(HTTP ${replayRes?.status})` : '(BLOCKED: initial issuance failed)');
    assert('Replay returns exact same ticket ID',
      initialIssuanceSucceeded && Boolean(issuedTicket?.id) && Boolean(replayRes?.data?.ticket?.id) && replayRes?.data?.ticket?.id === issuedTicket?.id,
      initialIssuanceSucceeded ? `(Original: ${issuedTicket?.id}, Replay: ${replayRes?.data?.ticket?.id})` : '(BLOCKED: initial issuance failed)');
    assert('Replay returns exact same ticketNumber',
      initialIssuanceSucceeded && Boolean(issuedTicket?.ticketNumber) && Boolean(replayRes?.data?.ticket?.ticketNumber) && replayRes?.data?.ticket?.ticketNumber === issuedTicket?.ticketNumber,
      initialIssuanceSucceeded ? `(Original: ${issuedTicket?.ticketNumber}, Replay: ${replayRes?.data?.ticket?.ticketNumber})` : '(BLOCKED: initial issuance failed)');
    assert('Replay preserves matching patient_id',
      initialIssuanceSucceeded && Boolean(replayRes?.data?.ticket?.id) && (replayRes?.data?.ticket?.patient_id || replayRes?.data?.ticket?.patientId) === primaryPatientId,
      initialIssuanceSucceeded ? `(patientId: ${primaryPatientId})` : '(BLOCKED: initial issuance failed)');
    assert('Replay preserves matching dispenser_id',
      initialIssuanceSucceeded && Boolean(replayRes?.data?.ticket?.id) && (replayRes?.data?.ticket?.dispenser_id || replayRes?.data?.ticket?.dispenserId) === primaryDispenserId,
      initialIssuanceSucceeded ? `(dispenserId: ${primaryDispenserId})` : '(BLOCKED: initial issuance failed)');
    assert('Replay returns fresh or valid scoped printToken',
      initialIssuanceSucceeded && Boolean(replayRes?.data?.printToken && replayRes?.data?.printToken.length > 50),
      initialIssuanceSucceeded ? `(length: ${replayRes?.data?.printToken?.length})` : '(BLOCKED: initial issuance failed)');

    // ──────────────────────────────────────────────────────────────────────────
    // Step 4: Concurrent Deduplication (10 Simultaneous HTTP Requests)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 4: Concurrent Deduplication (10 Parallel Requests) ──');
    const concurrentRequestId = crypto.randomUUID();
    console.log(`  Concurrent test requestId: ${concurrentRequestId}`);

    // Measure department current_sequence immediately before batch
    let seqBefore = null;
    if (dbClient) {
      const sRes = await dbClient.query('SELECT current_sequence FROM departments WHERE id = $1', [primaryDept.id]);
      seqBefore = parseInt(sRes.rows[0].current_sequence, 10);
      console.log(`  📊 Department current_sequence before batch: ${seqBefore}`);
    }

    const CONCURRENCY = 10;
    // All 10 concurrent callers send the identical payload for the same requestId using valid non-NULL fixtures
    const concurrentPatientId = primaryPatientId;
    const concurrentDispenserId = primaryDispenserId;
    const concurrentPayload = {
      departmentId: primaryDept.id,
      patientName: 'Concurrent_Deduplication_Patient',
      patientPhone: '03009998877',
      priority: 'normal',
      patientId: concurrentPatientId,
      dispenserId: concurrentDispenserId,
      requestId: concurrentRequestId
    };

    const concurrentPromises = Array.from({ length: CONCURRENCY }, () =>
      makeRequest('POST', '/api/tickets/generate', concurrentPayload)
    );

    const concurrentResults = await Promise.all(concurrentPromises);

    // Measure department current_sequence immediately after batch
    let seqAfter = null;
    if (dbClient) {
      const sRes = await dbClient.query('SELECT current_sequence FROM departments WHERE id = $1', [primaryDept.id]);
      seqAfter = parseInt(sRes.rows[0].current_sequence, 10);
      console.log(`  📊 Department current_sequence after batch: ${seqAfter}`);
    }

    const statusCodes = concurrentResults.map(r => r.status);
    const ticketsReceived = concurrentResults
      .filter(r => r.status === 200 && r.data?.ticket)
      .map(r => r.data.ticket);

    const uniqueTicketIds = new Set(ticketsReceived.map(t => t.id).filter(Boolean));
    const uniqueTicketNumbers = new Set(ticketsReceived.map(t => t.ticketNumber).filter(Boolean));

    console.log(`  HTTP status codes: [${statusCodes.join(', ')}]`);
    console.log(`  Tickets received count: ${ticketsReceived.length}/${CONCURRENCY}`);
    console.log(`  Unique ticket IDs: ${uniqueTicketIds.size}`);
    console.log(`  Unique ticket numbers: ${uniqueTicketNumbers.size}`);

    // Assertion 1: Require ten HTTP 200 responses containing ten valid ticket results
    assert('All 10 concurrent requests returned HTTP 200',
      statusCodes.length === CONCURRENCY && statusCodes.every(s => s === 200),
      `(StatusCodes: [${statusCodes.join(', ')}])`);
    assert('All 10 concurrent callers received valid ticket objects',
      ticketsReceived.length === CONCURRENCY,
      `(${ticketsReceived.length}/${CONCURRENCY} tickets)`);

    // Assertion 2: Require all ten ticket IDs and numbers to match
    assert('All ten ticket IDs match exactly (unique ticket IDs = 1)',
      uniqueTicketIds.size === 1,
      `(Unique IDs: ${uniqueTicketIds.size}, ID: ${Array.from(uniqueTicketIds)[0]})`);
    assert('All ten ticket numbers match exactly (unique ticket numbers = 1)',
      uniqueTicketNumbers.size === 1,
      `(Ticket Number: ${Array.from(uniqueTicketNumbers)[0]})`);

    // Assertion 3: Query qms_test to verify exactly one stored ticket for the requestId
    if (dbClient) {
      const ticketDbCheck = await dbClient.query(
        'SELECT count(*) FROM tickets WHERE request_id = $1',
        [concurrentRequestId]
      );
      const storedCount = parseInt(ticketDbCheck.rows[0].count, 10);
      assert('qms_test contains exactly one stored ticket for requestId',
        storedCount === 1,
        `(Stored tickets in DB: ${storedCount})`);
    }

    // Assertion 4: Measure department current_sequence immediately before and after the isolated batch; require delta = 1
    if (seqBefore !== null && seqAfter !== null) {
      const seqDelta = seqAfter - seqBefore;
      assert('Department current_sequence advanced by exactly 1 (delta = 1)',
        seqDelta === 1,
        `(Before: ${seqBefore}, After: ${seqAfter}, Delta: ${seqDelta})`);
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Step 5: Conflicting-Parameter Rejection (Prerequisite: Initial Issuance Succeeded)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 5: Conflicting-Parameter Rejection ──');

    // Strict prerequisite check: verify original ticket exists before sending conflicting requests
    let originalTicketExistsInDb = false;
    if (dbClient && initialIssuanceSucceeded) {
      const origCheck = await dbClient.query(
        'SELECT id, patient_id, dispenser_id FROM tickets WHERE request_id = $1',
        [primaryRequestId]
      );
      originalTicketExistsInDb = origCheck.rows.length === 1;
    } else {
      originalTicketExistsInDb = initialIssuanceSucceeded;
    }

    assert('Prerequisite: Original ticket exists in DB before conflict testing',
      originalTicketExistsInDb,
      originalTicketExistsInDb ? `(Ticket ID: ${issuedTicket?.id})` : '(BLOCKED: No original ticket exists)');

    if (!originalTicketExistsInDb) {
      console.error('🛑 ABORTING Step 5 conflict requests: No original ticket was committed for primaryRequestId.');
      console.error('   Sending conflicting requests without an existing ticket would improperly create a new ticket.');
    }

    // Case 5a: Conflicting departmentId (changing ONLY departmentId to secondaryDept)
    let conflictDeptRes = null;
    if (originalTicketExistsInDb) {
      conflictDeptRes = await makeRequest('POST', '/api/tickets/generate', {
        departmentId: secondaryDept ? secondaryDept.id : primaryDept.id,
        patientName: 'Idempotency_Verify_Patient',
        patientPhone: '03001234567',
        priority: 'normal',
        patientId: primaryPatientId,
        dispenserId: primaryDispenserId,
        requestId: primaryRequestId
      });
    }
    assert('Conflicting departmentId rejected with HTTP 409 (HTTP 200/500 rejected)',
      originalTicketExistsInDb && conflictDeptRes?.status === 409 && conflictDeptRes?.data?.code === 'IDEMPOTENCY_CONFLICT',
      originalTicketExistsInDb ? `(HTTP ${conflictDeptRes?.status}, code: ${conflictDeptRes?.data?.code || 'none'})` : '(BLOCKED)');

    // Case 5b: Conflicting patientName (changing ONLY patientName)
    let conflictNameRes = null;
    if (originalTicketExistsInDb) {
      conflictNameRes = await makeRequest('POST', '/api/tickets/generate', {
        departmentId: primaryDept.id,
        patientName: 'DIFFERENT_CONFLICTING_PATIENT_NAME',
        patientPhone: '03001234567',
        priority: 'normal',
        patientId: primaryPatientId,
        dispenserId: primaryDispenserId,
        requestId: primaryRequestId
      });
    }
    assert('Conflicting patientName rejected with HTTP 409 (HTTP 200/500 rejected)',
      originalTicketExistsInDb && conflictNameRes?.status === 409 && conflictNameRes?.data?.code === 'IDEMPOTENCY_CONFLICT',
      originalTicketExistsInDb ? `(HTTP ${conflictNameRes?.status}, code: ${conflictNameRes?.data?.code || 'none'})` : '(BLOCKED)');

    // Case 5c: Conflicting priority (using VALID priority value under tickets_priority_check: 'emergency')
    let conflictPriorityRes = null;
    if (originalTicketExistsInDb) {
      conflictPriorityRes = await makeRequest('POST', '/api/tickets/generate', {
        departmentId: primaryDept.id,
        patientName: 'Idempotency_Verify_Patient',
        patientPhone: '03001234567',
        priority: 'emergency', // Valid priority value per CHECK (priority IN ('normal', 'emergency', 'priority', 'senior', 'child'))
        patientId: primaryPatientId,
        dispenserId: primaryDispenserId,
        requestId: primaryRequestId
      });
    }
    assert('Conflicting priority (valid value "emergency") rejected with HTTP 409',
      originalTicketExistsInDb && conflictPriorityRes?.status === 409 && conflictPriorityRes?.data?.code === 'IDEMPOTENCY_CONFLICT',
      originalTicketExistsInDb ? `(HTTP ${conflictPriorityRes?.status}, code: ${conflictPriorityRes?.data?.code || 'none'})` : '(BLOCKED)');

    // Case 5d: Conflicting patientId (changing ONLY patientId to valid secondary synthetic patient fixture)
    let conflictPatientRes = null;
    if (originalTicketExistsInDb) {
      conflictPatientRes = await makeRequest('POST', '/api/tickets/generate', {
        departmentId: primaryDept.id,
        patientName: 'Idempotency_Verify_Patient',
        patientPhone: '03001234567',
        priority: 'normal',
        patientId: secondaryPatientId, // Valid seeded synthetic patient fixture
        dispenserId: primaryDispenserId, // Preserved dispenserId
        requestId: primaryRequestId
      });
    }
    assert('Conflicting patientId under same requestId rejected with HTTP 409',
      originalTicketExistsInDb && conflictPatientRes?.status === 409 && conflictPatientRes?.data?.code === 'IDEMPOTENCY_CONFLICT',
      originalTicketExistsInDb ? `(HTTP ${conflictPatientRes?.status}, code: ${conflictPatientRes?.data?.code || 'none'})` : '(BLOCKED)');

    // Case 5e: Conflicting dispenserId (changing ONLY dispenserId to valid secondary dispenser fixture)
    let conflictDispenserRes = null;
    if (originalTicketExistsInDb) {
      conflictDispenserRes = await makeRequest('POST', '/api/tickets/generate', {
        departmentId: primaryDept.id,
        patientName: 'Idempotency_Verify_Patient',
        patientPhone: '03001234567',
        priority: 'normal',
        patientId: primaryPatientId, // Preserved patientId
        dispenserId: secondaryDispenserId, // Valid seeded dispenser fixture
        requestId: primaryRequestId
      });
    }
    assert('Conflicting dispenserId under same requestId rejected with HTTP 409',
      originalTicketExistsInDb && conflictDispenserRes?.status === 409 && conflictDispenserRes?.data?.code === 'IDEMPOTENCY_CONFLICT',
      originalTicketExistsInDb ? `(HTTP ${conflictDispenserRes?.status}, code: ${conflictDispenserRes?.data?.code || 'none'})` : '(BLOCKED)');

    // Case 5f: Omitted patientId (nullification conflict: sending without patientId)
    let conflictNullPatientRes = null;
    if (originalTicketExistsInDb) {
      conflictNullPatientRes = await makeRequest('POST', '/api/tickets/generate', {
        departmentId: primaryDept.id,
        patientName: 'Idempotency_Verify_Patient',
        patientPhone: '03001234567',
        priority: 'normal',
        dispenserId: primaryDispenserId,
        requestId: primaryRequestId
      });
    }
    assert('Omitted patientId (nullification) under same requestId rejected with HTTP 409 (HTTP 200 rejected)',
      originalTicketExistsInDb && conflictNullPatientRes?.status === 409 && conflictNullPatientRes?.data?.code === 'IDEMPOTENCY_CONFLICT',
      originalTicketExistsInDb ? `(HTTP ${conflictNullPatientRes?.status}, code: ${conflictNullPatientRes?.data?.code || 'none'})` : '(BLOCKED)');

    // Case 5g: Omitted dispenserId (nullification conflict: sending without dispenserId)
    let conflictNullDispenserRes = null;
    if (originalTicketExistsInDb) {
      conflictNullDispenserRes = await makeRequest('POST', '/api/tickets/generate', {
        departmentId: primaryDept.id,
        patientName: 'Idempotency_Verify_Patient',
        patientPhone: '03001234567',
        priority: 'normal',
        patientId: primaryPatientId,
        requestId: primaryRequestId
      });
    }
    assert('Omitted dispenserId (nullification) under same requestId rejected with HTTP 409 (HTTP 200 rejected)',
      originalTicketExistsInDb && conflictNullDispenserRes?.status === 409 && conflictNullDispenserRes?.data?.code === 'IDEMPOTENCY_CONFLICT',
      originalTicketExistsInDb ? `(HTTP ${conflictNullDispenserRes?.status}, code: ${conflictNullDispenserRes?.data?.code || 'none'})` : '(BLOCKED)');

    // ──────────────────────────────────────────────────────────────────────────
    // Step 5h: Separate Invalid-Input Testing (Independent Request ID)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 5h: Separate Invalid-Input Testing ──');
    const invalidInputRequestId = crypto.randomUUID();
    const invalidPriorityRes = await makeRequest('POST', '/api/tickets/generate', {
      departmentId: primaryDept.id,
      patientName: 'Invalid_Input_Test_Patient',
      patientPhone: '03001234567',
      priority: 'invalid_priority_tier', // Violates tickets_priority_check constraint
      patientId: primaryPatientId,
      dispenserId: primaryDispenserId,
      requestId: invalidInputRequestId
    });

    assert('Invalid priority value rejected (not HTTP 200 and not IDEMPOTENCY_CONFLICT)',
      invalidPriorityRes.status !== 200 && invalidPriorityRes.data?.code !== 'IDEMPOTENCY_CONFLICT',
      `(HTTP ${invalidPriorityRes.status}, code: ${invalidPriorityRes.data?.code || 'rejected_input'})`);

    // ──────────────────────────────────────────────────────────────────────────
    // Step 6: Ticket Recovery Endpoint (GET /api/tickets/recovery/:requestId)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 6: Ticket Recovery Endpoint ──');
    let recoveryRes = null;
    if (initialIssuanceSucceeded) {
      recoveryRes = await makeRequest('GET', `/api/tickets/recovery/${primaryRequestId}`);
    }

    assert('Recovery endpoint returns HTTP 200',
      initialIssuanceSucceeded && recoveryRes?.status === 200,
      initialIssuanceSucceeded ? `(HTTP ${recoveryRes?.status})` : '(BLOCKED: initial issuance failed)');
    assert('Recovery returns original ticket ID',
      initialIssuanceSucceeded && Boolean(issuedTicket?.id) && Boolean(recoveryRes?.data?.ticket?.id) && recoveryRes?.data?.ticket?.id === issuedTicket?.id,
      initialIssuanceSucceeded ? `(Expected: ${issuedTicket?.id}, Got: ${recoveryRes?.data?.ticket?.id})` : '(BLOCKED: initial issuance failed)');
    assert('Recovery returns original ticketNumber',
      initialIssuanceSucceeded && Boolean(issuedTicket?.ticketNumber) && Boolean(recoveryRes?.data?.ticket?.ticketNumber) && recoveryRes?.data?.ticket?.ticketNumber === issuedTicket?.ticketNumber,
      initialIssuanceSucceeded ? `(Ticket: ${recoveryRes?.data?.ticket?.ticketNumber})` : '(BLOCKED: initial issuance failed)');
    assert('Recovery returns authorized printToken',
      initialIssuanceSucceeded && Boolean(recoveryRes?.data?.printToken && recoveryRes.data.printToken.length > 50),
      initialIssuanceSucceeded ? `(Token length: ${recoveryRes?.data?.printToken?.length})` : '(BLOCKED: initial issuance failed)');

    const recoveredPrintToken = recoveryRes?.data?.printToken;
    const recoveredTicketId = recoveryRes?.data?.ticket?.id || issuedTicket?.id;

    // Unknown requestId should return 404
    const unknownRequestId = crypto.randomUUID();
    const notFoundRes = await makeRequest('GET', `/api/tickets/recovery/${unknownRequestId}`);
    assert('Non-existent requestId returns HTTP 404', notFoundRes.status === 404, `(HTTP ${notFoundRes.status})`);

    // ──────────────────────────────────────────────────────────────────────────
    // Step 7: Print Authorization Chain with Recovered Token
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 7: Print Authorization with Recovered Token ──');
    const printCanProceed = Boolean(
      initialIssuanceSucceeded &&
      recoveredTicketId &&
      typeof recoveredTicketId === 'string' &&
      recoveredTicketId.length > 0 &&
      recoveredPrintToken &&
      typeof recoveredPrintToken === 'string'
    );

    assert('Valid recovered ticket ID and token available for print dispatch',
      printCanProceed,
      printCanProceed ? `(Ticket ID: ${recoveredTicketId})` : '(BLOCKED: missing ticket ID or token)');

    let printRes = null;
    if (printCanProceed) {
      printRes = await makeRequest('POST', '/api/print-ticket', {
        ticketId: recoveredTicketId,
        printToken: recoveredPrintToken,
        paperWidth: '80mm'
      });
    }

    assert('Recovered printToken passes authorization (not 401/403)',
      printCanProceed && printRes?.status !== 401 && printRes?.status !== 403,
      printCanProceed ? `(HTTP ${printRes?.status}, code: ${printRes?.data?.code || 'none'})` : '(BLOCKED)');

    assert('Print request does NOT fail with INVALID_TICKET_ID (valid ID was sent)',
      printCanProceed && printRes?.data?.code !== 'INVALID_TICKET_ID' && printRes?.status !== 400,
      printCanProceed ? `(code: ${printRes?.data?.code || 'none'})` : '(BLOCKED)');

    assert('Print dispatch returns specific expected outcome HTTP 422 in printer-free environment',
      printCanProceed && printRes?.status === 422,
      printCanProceed ? `(HTTP ${printRes?.status})` : '(BLOCKED)');

    assert('Print dispatch returns specific expected NO_ELIGIBLE_PRINTER code',
      printCanProceed && printRes?.data?.code === 'NO_ELIGIBLE_PRINTER',
      printCanProceed ? `(code: ${printRes?.data?.code || 'none'})` : '(BLOCKED)');

    console.log(`  Print dispatch outcome: HTTP ${printRes?.status || 'N/A'} (code: ${printRes?.data?.code || 'none'})`);

    // ──────────────────────────────────────────────────────────────────────────
    // Step 8: Legacy Ticket Generation (Backward Compatibility)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n── Step 8: Legacy Generation (No requestId) ──');
    const legacyRes = await makeRequest('POST', '/api/tickets/generate', {
      departmentId: primaryDept.id,
      patientName: 'Legacy_Caller_After_Migration',
      priority: 'normal'
    });

    assert('Legacy generation continues to return HTTP 200', legacyRes.status === 200, `(HTTP ${legacyRes.status})`);
    assert('Legacy caller receives new ticket', Boolean(legacyRes.data?.ticket?.ticketNumber),
      `(Ticket: ${legacyRes.data?.ticket?.ticketNumber})`);
    assert('Legacy caller receives printToken', Boolean(legacyRes.data?.printToken),
      `(Token length: ${legacyRes.data?.printToken?.length})`);

    // ──────────────────────────────────────────────────────────────────────────
    // Summary
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n═══════════════════════════════════════════════════════════════');
    console.log(` Phase C Results: ${passed} PASSED, ${failed} FAILED`);
    console.log('═══════════════════════════════════════════════════════════════');

    if (failed === 0) {
      console.log('🎉 ALL IDEMPOTENCY & RELEASE VERIFICATION CHECKS PASSED!');
    } else {
      console.error(`⚠️ ${failed} check(s) failed.`);
    }

    process.exit(failed > 0 ? 1 : 0);
  } finally {
    if (dbClient) {
      await dbClient.end();
      console.log('  🔌 Direct verification connection closed.');
    }
  }
}

run().catch(err => {
  console.error('💥 Unhandled error:', err);
  process.exit(1);
});
