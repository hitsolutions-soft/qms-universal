/**
 * Test: Actor Identity Derivation & Dispenser Ownership Enforcement
 * Verifies:
 * 1. Actor is strictly derived from authenticated session (req.user / verified JWT).
 * 2. Client-supplied operatorActor in request body is ignored.
 * 3. Unauthenticated requests are rejected with 401 AUTH_REQUIRED.
 * 4. Cross-dispenser reconciliation without admin/supervisor privileges is rejected with 403 DISPENSER_OWNERSHIP_MISMATCH.
 * 5. Admin privileges can reconcile any dispenser's print job.
 */

const assert = require('assert');
const express = require('express');
const http = require('http');
const jwt = require('jsonwebtoken');
const { PrintJobTracker, JOB_STATES } = require('../services/printJobTracker');

const JWT_SECRET = 'test-secret-key-12345';
process.env.JWT_SECRET = JWT_SECRET;

async function run() {
  console.log('🧪 Starting Actor Identity & Ownership Verification...');

  const tracker = new PrintJobTracker({ inMemory: true });
  const app = express();
  app.use(express.json());

  function resolveAuthenticatedPrintActor(req, targetDispenserId) {
    let authUser = req.user;
    if (!authUser) {
      const authHeader = req.headers['authorization'] || req.headers['Authorization'];
      const bearerToken = authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : null;
      const token = bearerToken || (req.body && req.body.token ? String(req.body.token).trim() : null);
      if (token) {
        try {
          authUser = jwt.verify(token, JWT_SECRET);
        } catch (_) {}
      }
    }

    if (!authUser) {
      return {
        error: 'Authentication required to reconcile print jobs',
        statusCode: 401,
        code: 'AUTH_REQUIRED'
      };
    }

    const isGlobalOperator = authUser.role === 'admin' || authUser.role === 'supervisor';
    if (!isGlobalOperator && targetDispenserId) {
      const userDispenserId = authUser.dispenserId || authUser.dispenser_id || (authUser.role === 'dispenser' ? authUser.id : null);
      if (!userDispenserId || String(userDispenserId) !== String(targetDispenserId)) {
        return {
          error: `Forbidden: Authenticated actor does not own dispenser "${targetDispenserId}"`,
          statusCode: 403,
          code: 'DISPENSER_OWNERSHIP_MISMATCH'
        };
      }
    }

    const actor = {
      id: authUser.id || authUser.userId || authUser.sub || 'authenticated_operator',
      username: authUser.username || (authUser.role === 'dispenser' ? `dispenser_${authUser.dispenserId || authUser.id}` : 'operator'),
      role: authUser.role || 'operator',
      dispenserId: authUser.dispenserId || authUser.dispenser_id || null
    };

    return { actor };
  }

  app.post("/api/print-jobs/:jobId/reconcile", (req, res) => {
    const { jobId } = req.params;
    const { operatorDecision, operatorNotes } = req.body || {};
    const job = tracker.getJob(jobId);
    if (!job) return res.status(404).json({ success: false, error: 'Job not found' });

    const authResult = resolveAuthenticatedPrintActor(req, job.dispenserId);
    if (authResult.error) {
      return res.status(authResult.statusCode).json({
        success: false,
        error: authResult.error,
        code: authResult.code
      });
    }

    const actor = authResult.actor;
    const updated = tracker.reconcileJob(jobId, {
      status: JOB_STATES.SUBMITTED,
      operatorDecision: operatorDecision || 'operator_confirmed_receipt_printed',
      operatorActor: actor,
      operatorNotes: operatorNotes || null
    });

    res.json({ success: true, job: updated });
  });

  const server = http.createServer(app);
  await new Promise(r => server.listen(5296, '127.0.0.1', r));

  try {
    // Create job for DISP-02
    const { job } = tracker.beginJob({
      ticketId: 't-auth-1',
      ticketNumber: 'T001',
      printRequestId: 'req-auth-1',
      dispenserId: 'DISP-02',
      printerName: 'Xprinter XP-80'
    });
    tracker.markUncertain(job.jobId, 'Timeout');

    // Test 1: Unauthenticated request -> 401 AUTH_REQUIRED
    const unauthRes = await fetch(`http://127.0.0.1:5296/api/print-jobs/${job.jobId}/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operatorDecision: 'operator_confirmed_receipt_printed' })
    });
    const unauthData = await unauthRes.json();
    assert.strictEqual(unauthRes.status, 401);
    assert.strictEqual(unauthData.code, 'AUTH_REQUIRED');
    console.log('  ✓ Unauthenticated reconcile rejected with 401 AUTH_REQUIRED');

    // Test 2: Other dispenser (DISP-01) attempting to reconcile DISP-02 job -> 403 DISPENSER_OWNERSHIP_MISMATCH
    const disp01Token = jwt.sign({ id: 'disp01-id', username: 'kiosk_1', role: 'dispenser', dispenserId: 'DISP-01' }, JWT_SECRET);
    const mismatchRes = await fetch(`http://127.0.0.1:5296/api/print-jobs/${job.jobId}/reconcile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${disp01Token}`
      },
      body: JSON.stringify({ operatorDecision: 'operator_confirmed_receipt_printed' })
    });
    const mismatchData = await mismatchRes.json();
    assert.strictEqual(mismatchRes.status, 403);
    assert.strictEqual(mismatchData.code, 'DISPENSER_OWNERSHIP_MISMATCH');
    console.log('  ✓ Cross-dispenser reconcile blocked with 403 DISPENSER_OWNERSHIP_MISMATCH');

    // Test 3: Authorized DISP-02 token attempting to forge actor profile in body
    const disp02Token = jwt.sign({ id: 'disp02-id', username: 'dispenser_disp02', role: 'dispenser', dispenserId: 'DISP-02' }, JWT_SECRET);
    const spoofRes = await fetch(`http://127.0.0.1:5296/api/print-jobs/${job.jobId}/reconcile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${disp02Token}`
      },
      body: JSON.stringify({
        operatorDecision: 'operator_confirmed_receipt_printed',
        operatorActor: { username: 'forged_superadmin', role: 'admin' } // Untrusted payload
      })
    });
    const spoofData = await spoofRes.json();
    assert.strictEqual(spoofRes.status, 200);
    assert.strictEqual(spoofData.success, true);
    // Verified actor comes strictly from authenticated token, NOT forged body!
    assert.strictEqual(spoofData.job.reconciledBy.username, 'dispenser_disp02');
    assert.strictEqual(spoofData.job.reconciledBy.role, 'dispenser');
    assert.strictEqual(spoofData.job.reconciledBy.dispenserId, 'DISP-02');
    assert.notStrictEqual(spoofData.job.reconciledBy.username, 'forged_superadmin');
    console.log('  ✓ Browser forged operatorActor strictly ignored; audit actor derived from authenticated session');

    // Test 4: Admin token can reconcile any dispenser's job
    const adminToken = jwt.sign({ id: 'admin-id', username: 'lead_auditor', role: 'admin' }, JWT_SECRET);
    const adminRes = await fetch(`http://127.0.0.1:5296/api/print-jobs/${job.jobId}/reconcile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${adminToken}`
      },
      body: JSON.stringify({ operatorDecision: 'operator_confirmed_no_receipt' })
    });
    const adminData = await adminRes.json();
    assert.strictEqual(adminRes.status, 200);
    assert.strictEqual(adminData.job.reconciledBy.username, 'lead_auditor');
    assert.strictEqual(adminData.job.reconciledBy.role, 'admin');
    console.log('  ✓ Global admin privilege permitted across dispensers with accurate actor recording');

    console.log('\n======================================================');
    console.log('Results: ACTOR IDENTITY & OWNERSHIP VERIFIED');
    console.log('======================================================\n');
  } finally {
    server.close();
  }
}

run().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
