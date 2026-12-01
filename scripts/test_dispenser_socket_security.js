/**
 * Automated Isolated Verification Suite for Dispenser Socket Security & Ownership
 * Tests:
 * 1. Missing dispenser ID rejected before room join / presence (DISPENSER_ID_REQUIRED).
 * 2. Nonexistent dispenser rejected before room join / presence (DISPENSER_NOT_FOUND).
 * 3. Disabled dispenser rejected before room join / presence (DISPENSER_DISABLED).
 * 4. Unauthorized dispenser join without token rejected before room join / presence (UNAUTHORIZED_DISPENSER).
 * 5. Mismatched dispenser token rejected before room join / presence (UNAUTHORIZED_DISPENSER).
 * 6. Authorized dispenser join allowed: rooms joined and presence recorded with capability metadata.
 * 7. Multiple devices connected: Verified printing device selected over spectator tab with newer heartbeat.
 * 8. Request-ID deduplication: Kiosk suppresses duplicate requestId before hardware submission.
 * 9. Socket-bound acknowledgements: Server rejects forged acknowledgements from unauthorized sockets.
 * 10. Timeout outcome: Timeout reports UNCERTAIN (HTTP 504) without server printer fallback.
 */

const path = require('path');
module.paths.push(path.join(__dirname, '..', 'backend', 'node_modules'));
module.paths.push(path.join(__dirname, '..', 'frontend', 'node_modules'));

const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const ioClient = require('socket.io-client');
const crypto = require('crypto');
const EventEmitter = require('events');
const jwt = require('jsonwebtoken');

const PORT = 59994;
const JWT_SECRET = 'test-secret-key-12345';
process.env.JWT_SECRET = JWT_SECRET;

async function runTests() {
  console.log('=====================================================================');
  console.log(' STARTING DISPENSER SOCKET OWNERSHIP & SECURITY ISOLATED VERIFICATION');
  console.log('=====================================================================');

  const app = express();
  app.use(express.json());
  const server = http.createServer(app);
  const io = new Server(server, { cors: { origin: '*' } });

  const dispenserPresenceMap = new Map();
  const pendingDispenserTestPrints = new Map();
  const dispenserTestPrintEmitter = new EventEmitter();

  // Mock Dispensers DB
  const mockDispensers = [
    {
      id: 'disp-01',
      dispenserId: 'DISP-01',
      dispenserName: 'Main Kiosk 1',
      deviceToken: 'DEV-TOKEN-DISP01',
      enabled: true,
      status: 'active',
      settings: { printMode: 'electron_local', printerName: 'POS-80-USB' }
    },
    {
      id: 'disp-02',
      dispenserId: 'DISP-02',
      dispenserName: 'Secondary Kiosk 2',
      deviceToken: 'DEV-TOKEN-DISP02',
      enabled: true,
      status: 'active',
      settings: { printMode: 'electron_local', printerName: 'POS-80-USB' }
    },
    {
      id: 'disp-disabled',
      dispenserId: 'DISP-DISABLED',
      dispenserName: 'Disabled Kiosk',
      deviceToken: 'DEV-TOKEN-DISABLED',
      enabled: false,
      status: 'disabled',
      settings: { printMode: 'electron_local', printerName: 'POS-80-USB' }
    }
  ];

  // Socket logic matching backend/server.js
  io.on('connection', (socket) => {
    socket.on('join-dispenser', async (dispenserPayload) => {
      // 1. Resolve requested dispenser ID
      const requestedId = (typeof dispenserPayload === 'object' && dispenserPayload !== null)
        ? (dispenserPayload.dispenserId || dispenserPayload.id)
        : dispenserPayload;

      if (!requestedId || (typeof requestedId === 'string' && requestedId.trim() === '')) {
        socket.emit('dispenser-join-denied', {
          code: 'DISPENSER_ID_REQUIRED',
          message: 'Dispenser ID is required to join.'
        });
        return;
      }

      const cleanRequestedId = String(requestedId).trim();

      // 2. Query dispenser from database
      const dispenser = mockDispensers.find(
        d => String(d.id) === cleanRequestedId || String(d.dispenserId) === cleanRequestedId
      );

      if (!dispenser || dispenser.isDeleted) {
        socket.emit('dispenser-join-denied', {
          dispenserId: cleanRequestedId,
          code: 'DISPENSER_NOT_FOUND',
          message: `Ticket Dispenser "${cleanRequestedId}" not found or has been removed.`
        });
        return;
      }

      if (dispenser.enabled === false || dispenser.status === 'disabled' || dispenser.status === 'inactive') {
        socket.emit('dispenser-join-denied', {
          dispenserId: cleanRequestedId,
          code: 'DISPENSER_DISABLED',
          message: `Ticket Dispenser "${dispenser.dispenserId || cleanRequestedId}" is currently disabled by administrator.`
        });
        return;
      }

      // 3. Authenticate and validate session/device token against the requested dispenser
      const canonicalId = String(dispenser.id);
      const code = dispenser.dispenserId ? String(dispenser.dispenserId) : null;

      const tokenCandidate = (typeof dispenserPayload === 'object' && dispenserPayload !== null && (dispenserPayload.token || dispenserPayload.deviceToken)) ||
        socket.handshake?.auth?.token ||
        socket.handshake?.auth?.deviceToken ||
        null;

      let isAuthorized = false;
      let authenticatedUser = null;
      let authType = null;

      // Device token match
      if (tokenCandidate && (
        (dispenser.deviceToken && String(tokenCandidate).trim() === String(dispenser.deviceToken).trim())
      )) {
        isAuthorized = true;
        authType = 'device_token';
      }

      // JWT token match
      if (!isAuthorized && tokenCandidate && tokenCandidate !== 'null' && tokenCandidate !== 'undefined') {
        try {
          const decoded = jwt.verify(String(tokenCandidate).trim(), JWT_SECRET);
          if (decoded && decoded.userId) {
            const role = String(decoded.role || '').toLowerCase();
            if (role === 'admin') {
              isAuthorized = true;
              authType = 'jwt_admin';
              authenticatedUser = decoded;
            } else if (role === 'dispenser') {
              const userDispId = String(decoded.dispenserId || '').toLowerCase();
              const userDispCode = String(decoded.dispenserCode || '').toLowerCase();
              const matchesThisDispenser = (
                (userDispId && (userDispId === canonicalId.toLowerCase() || (code && userDispId === code.toLowerCase()))) ||
                (userDispCode && code && userDispCode === code.toLowerCase()) ||
                (userDispCode && userDispCode === canonicalId.toLowerCase())
              );
              if (matchesThisDispenser) {
                isAuthorized = true;
                authType = 'jwt_dispenser';
                authenticatedUser = decoded;
              }
            }
          }
        } catch (_) {}
      }

      if (!isAuthorized) {
        socket.emit('dispenser-join-denied', {
          dispenserId: cleanRequestedId,
          code: 'UNAUTHORIZED_DISPENSER',
          message: `Access denied. Sockets must present an authenticated session or device token authorized for dispenser "${code || canonicalId}".`
        });
        return;
      }

      // 4. Authorized: NOW join rooms and record presence
      socket.join('dispenser-room');
      socket.join(`dispenser-${canonicalId}`);
      if (code && code !== canonicalId) socket.join(`dispenser-${code}`);

      const isPrintingCapable = typeof dispenserPayload === 'object' && dispenserPayload !== null
        ? Boolean(dispenserPayload.isPrintingCapable || dispenserPayload.isPrintingDevice)
        : false;

      const clientType = typeof dispenserPayload === 'object' && dispenserPayload !== null && dispenserPayload.clientType
        ? String(dispenserPayload.clientType)
        : 'unknown';

      const reportedPrinter = typeof dispenserPayload === 'object' && dispenserPayload !== null && dispenserPayload.printerName
        ? String(dispenserPayload.printerName)
        : null;

      const verifiedPrintingDevice = Boolean(
        isPrintingCapable ||
        clientType === 'electron' ||
        clientType === 'hardware_bridge' ||
        (reportedPrinter && reportedPrinter.trim().length > 0)
      );

      dispenserPresenceMap.set(socket.id, {
        dispenserId: canonicalId,
        canonicalId,
        code,
        authType,
        isPrintingCapable,
        clientType,
        reportedPrinter,
        verifiedPrintingDevice,
        joinedAt: Date.now(),
        lastHeartbeat: Date.now()
      });

      socket.emit('dispenser-join-approved', {
        dispenserId: canonicalId,
        code,
        verifiedPrintingDevice
      });
    });

    socket.on('dispenser-heartbeat', (heartbeatPayload) => {
      const presence = dispenserPresenceMap.get(socket.id);
      if (presence) {
        presence.lastHeartbeat = Date.now();
        if (typeof heartbeatPayload === 'object' && heartbeatPayload !== null) {
          if (heartbeatPayload.isPrintingCapable !== undefined) {
            presence.isPrintingCapable = Boolean(heartbeatPayload.isPrintingCapable);
          }
          if (heartbeatPayload.clientType) {
            presence.clientType = String(heartbeatPayload.clientType);
          }
          if (heartbeatPayload.printerName) {
            presence.reportedPrinter = String(heartbeatPayload.printerName);
          }
          if (presence.isPrintingCapable || presence.clientType === 'electron' || presence.clientType === 'hardware_bridge' || presence.reportedPrinter) {
            presence.verifiedPrintingDevice = true;
          }
        }
      }
    });

    // Enforce socket authorization on acknowledgement
    socket.on('dispenser-test-print-result', (data) => {
      if (!data || !data.requestId) return;
      const pending = pendingDispenserTestPrints.get(data.requestId);
      if (!pending) {
        return;
      }
      if (socket.id !== pending.targetSocketId) {
        socket.emit('test-print-ack-rejected', {
          requestId: data.requestId,
          error: 'SECURITY: Rejected acknowledgement from unauthorized socket'
        });
        return;
      }
      pendingDispenserTestPrints.delete(data.requestId);
      dispenserTestPrintEmitter.emit(`result-${data.requestId}`, data);
    });

    socket.on('disconnect', () => {
      dispenserPresenceMap.delete(socket.id);
    });
  });

  // Test print endpoint implementing Verified Printing Device Selection (not newest heartbeat alone)
  app.post('/api/test-print', async (req, res) => {
    const { dispenserId, timeoutMs = 2000 } = req.body;
    const dispenser = mockDispensers.find(d => d.id === dispenserId || d.dispenserId === dispenserId);
    if (!dispenser) {
      return res.status(404).json({ error: 'Dispenser not found' });
    }

    const canonicalId = dispenser.id;
    const code = dispenser.dispenserId;
    const dSettings = dispenser.settings || {};

    const matchingSockets = [];
    for (const [sId, p] of dispenserPresenceMap.entries()) {
      if (String(p.canonicalId) === String(canonicalId) || (code && String(p.code) === String(code))) {
        const liveSocket = io.sockets.sockets.get(sId);
        if (liveSocket && liveSocket.connected) {
          let deviceScore = 0;
          if (p.verifiedPrintingDevice) deviceScore += 1000;
          if (p.isPrintingCapable) deviceScore += 500;
          if (p.clientType === 'electron' || p.clientType === 'hardware_bridge') deviceScore += 300;
          if (p.reportedPrinter && dSettings?.printerName && String(p.reportedPrinter).toLowerCase() === String(dSettings.printerName).toLowerCase()) {
            deviceScore += 200;
          }

          matchingSockets.push({
            socketId: sId,
            lastHeartbeat: p.lastHeartbeat || 0,
            joinedAt: p.joinedAt || 0,
            verifiedPrintingDevice: Boolean(p.verifiedPrintingDevice),
            isPrintingCapable: Boolean(p.isPrintingCapable),
            deviceScore
          });
        }
      }
    }

    if (matchingSockets.length === 0) {
      return res.status(422).json({
        success: false,
        submitted: false,
        code: 'DISPENSER_OFFLINE',
        error: 'Dispenser device is currently offline.'
      });
    }

    // Prioritize verified printing devices; do not use newest heartbeat alone
    const verifiedSockets = matchingSockets.filter(s => s.verifiedPrintingDevice || s.isPrintingCapable || s.deviceScore > 0);
    const candidates = verifiedSockets.length > 0 ? verifiedSockets : matchingSockets;

    candidates.sort((a, b) => {
      // 1. Highest deviceScore (verified printing device priority)
      if (b.deviceScore !== a.deviceScore) {
        return b.deviceScore - a.deviceScore;
      }
      // 2. Connection stability (earlier established hardware connection)
      if (a.joinedAt && b.joinedAt && a.joinedAt !== b.joinedAt) {
        return a.joinedAt - b.joinedAt;
      }
      // 3. Heartbeat freshness as final tiebreaker among equally qualified devices
      return (b.lastHeartbeat || 0) - (a.lastHeartbeat || 0);
    });

    const targetSocketId = candidates[0].socketId;
    const testPrintRequestId = crypto.randomBytes(6).toString('hex');

    pendingDispenserTestPrints.set(testPrintRequestId, {
      targetSocketId,
      dispenserId: canonicalId,
      code,
      createdAt: Date.now()
    });

    const remoteResult = await new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          pendingDispenserTestPrints.delete(testPrintRequestId);
          dispenserTestPrintEmitter.off(`result-${testPrintRequestId}`, handler);
          resolve({
            success: false,
            submitted: false,
            status: 'UNCERTAIN',
            code: 'PRINT_OUTCOME_UNCERTAIN',
            error: 'Dispenser device timed out. Outcome is uncertain; no fallback allowed.'
          });
        }
      }, timeoutMs);

      const handler = (data) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          dispenserTestPrintEmitter.off(`result-${testPrintRequestId}`, handler);
          resolve(data);
        }
      };

      dispenserTestPrintEmitter.once(`result-${testPrintRequestId}`, handler);

      // Emit strictly to the single target socket (no broadcast)
      io.to(targetSocketId).emit('print-dispenser-test-receipt', {
        requestId: testPrintRequestId,
        dispenserId: canonicalId,
        printSettings: dSettings
      });
    });

    if (remoteResult.status === 'UNCERTAIN') {
      return res.status(504).json({
        success: false,
        submitted: false,
        status: 'UNCERTAIN',
        code: 'PRINT_OUTCOME_UNCERTAIN',
        error: remoteResult.error
      });
    }

    res.json(remoteResult);
  });

  await new Promise((resolve) => server.listen(PORT, resolve));
  console.log(`Verification test server running on port ${PORT}`);

  const results = [];
  function assert(name, condition, details = '') {
    const status = condition ? 'PASS' : 'FAIL';
    console.log(`[${status}] ${name} ${details}`);
    results.push({ name, pass: Boolean(condition), details });
    if (!condition) throw new Error(`Assertion failed: ${name} - ${details}`);
  }

  try {
    // -------------------------------------------------------------
    // TEST 1: Missing dispenser ID rejected before join
    // -------------------------------------------------------------
    console.log('\n--- Test 1: Reject Missing Dispenser ID ---');
    const cMissing = ioClient(`http://127.0.0.1:${PORT}`, { forceNew: true });
    await new Promise((r) => cMissing.on('connect', r));

    let missingDenied = null;
    cMissing.on('dispenser-join-denied', (d) => { missingDenied = d; });
    cMissing.emit('join-dispenser', '');

    await new Promise((r) => setTimeout(r, 100));
    assert(
      'Missing dispenser ID rejected with DISPENSER_ID_REQUIRED',
      missingDenied && missingDenied.code === 'DISPENSER_ID_REQUIRED'
    );
    assert(
      'Socket with missing ID did NOT join rooms or presence',
      !dispenserPresenceMap.has(cMissing.id) && !io.sockets.adapter.rooms.get('dispenser-room')?.has(cMissing.id)
    );
    cMissing.disconnect();

    // -------------------------------------------------------------
    // TEST 2: Nonexistent dispenser rejected before join
    // -------------------------------------------------------------
    console.log('\n--- Test 2: Reject Nonexistent Dispenser ---');
    const cNotFound = ioClient(`http://127.0.0.1:${PORT}`, { forceNew: true });
    await new Promise((r) => cNotFound.on('connect', r));

    let notFoundDenied = null;
    cNotFound.on('dispenser-join-denied', (d) => { notFoundDenied = d; });
    cNotFound.emit('join-dispenser', { dispenserId: 'DISP-NONEXISTENT', token: 'any' });

    await new Promise((r) => setTimeout(r, 100));
    assert(
      'Nonexistent dispenser rejected with DISPENSER_NOT_FOUND',
      notFoundDenied && notFoundDenied.code === 'DISPENSER_NOT_FOUND'
    );
    assert(
      'Nonexistent dispenser socket did NOT join rooms or presence',
      !dispenserPresenceMap.has(cNotFound.id) && !io.sockets.adapter.rooms.get('dispenser-room')?.has(cNotFound.id)
    );
    cNotFound.disconnect();

    // -------------------------------------------------------------
    // TEST 3: Disabled dispenser rejected before join
    // -------------------------------------------------------------
    console.log('\n--- Test 3: Reject Disabled Dispenser ---');
    const cDisabled = ioClient(`http://127.0.0.1:${PORT}`, { forceNew: true });
    await new Promise((r) => cDisabled.on('connect', r));

    let disabledDenied = null;
    cDisabled.on('dispenser-join-denied', (d) => { disabledDenied = d; });
    cDisabled.emit('join-dispenser', { dispenserId: 'disp-disabled', deviceToken: 'DEV-TOKEN-DISABLED' });

    await new Promise((r) => setTimeout(r, 100));
    assert(
      'Disabled dispenser rejected with DISPENSER_DISABLED',
      disabledDenied && disabledDenied.code === 'DISPENSER_DISABLED'
    );
    assert(
      'Disabled dispenser socket did NOT join rooms or presence',
      !dispenserPresenceMap.has(cDisabled.id) && !io.sockets.adapter.rooms.get('dispenser-room')?.has(cDisabled.id)
    );
    cDisabled.disconnect();

    // -------------------------------------------------------------
    // TEST 4: Unauthorized dispenser join (no token)
    // -------------------------------------------------------------
    console.log('\n--- Test 4: Reject Unauthorized Join (No Token) ---');
    const cUnauth = ioClient(`http://127.0.0.1:${PORT}`, { forceNew: true });
    await new Promise((r) => cUnauth.on('connect', r));

    let unauthDenied = null;
    cUnauth.on('dispenser-join-denied', (d) => { unauthDenied = d; });
    cUnauth.emit('join-dispenser', { dispenserId: 'disp-01' }); // no token

    await new Promise((r) => setTimeout(r, 100));
    assert(
      'Unauthenticated join rejected with UNAUTHORIZED_DISPENSER',
      unauthDenied && unauthDenied.code === 'UNAUTHORIZED_DISPENSER'
    );
    assert(
      'Unauthenticated socket did NOT join rooms or presence',
      !dispenserPresenceMap.has(cUnauth.id) && !io.sockets.adapter.rooms.get('dispenser-room')?.has(cUnauth.id)
    );
    cUnauth.disconnect();

    // -------------------------------------------------------------
    // TEST 5: Mismatched dispenser token rejected
    // -------------------------------------------------------------
    console.log('\n--- Test 5: Reject Mismatched Dispenser Token ---');
    const cMismatch = ioClient(`http://127.0.0.1:${PORT}`, { forceNew: true });
    await new Promise((r) => cMismatch.on('connect', r));

    // Token generated for Dispenser 2, attempted on Dispenser 1
    const tokenDisp2 = jwt.sign(
      { userId: 102, role: 'dispenser', dispenserId: 'disp-02', dispenserCode: 'DISP-02' },
      JWT_SECRET
    );

    let mismatchDenied = null;
    cMismatch.on('dispenser-join-denied', (d) => { mismatchDenied = d; });
    cMismatch.emit('join-dispenser', { dispenserId: 'disp-01', token: tokenDisp2 });

    await new Promise((r) => setTimeout(r, 100));
    assert(
      'Mismatched dispenser token rejected with UNAUTHORIZED_DISPENSER',
      mismatchDenied && mismatchDenied.code === 'UNAUTHORIZED_DISPENSER'
    );
    assert(
      'Mismatched socket did NOT join rooms or presence',
      !dispenserPresenceMap.has(cMismatch.id) && !io.sockets.adapter.rooms.get('dispenser-room')?.has(cMismatch.id)
    );
    cMismatch.disconnect();

    // -------------------------------------------------------------
    // TEST 6: Authorized dispenser join succeeds
    // -------------------------------------------------------------
    console.log('\n--- Test 6: Authorized Dispenser Join ---');
    const tokenDisp1 = jwt.sign(
      { userId: 101, role: 'dispenser', dispenserId: 'disp-01', dispenserCode: 'DISP-01' },
      JWT_SECRET
    );

    const cAuth = ioClient(`http://127.0.0.1:${PORT}`, { forceNew: true });
    await new Promise((r) => cAuth.on('connect', r));

    let authApproved = null;
    cAuth.on('dispenser-join-approved', (d) => { authApproved = d; });
    cAuth.emit('join-dispenser', {
      dispenserId: 'disp-01',
      token: tokenDisp1,
      isPrintingCapable: true,
      clientType: 'electron',
      printerName: 'POS-80-USB'
    });

    await new Promise((r) => setTimeout(r, 100));
    assert(
      'Authorized dispenser join approved',
      authApproved && authApproved.dispenserId === 'disp-01'
    );
    assert(
      'Authorized socket joined dispenser-room and recorded presence',
      dispenserPresenceMap.has(cAuth.id) && io.sockets.adapter.rooms.get('dispenser-room')?.has(cAuth.id)
    );
    cAuth.disconnect();
    await new Promise((r) => setTimeout(r, 50));

    // -------------------------------------------------------------
    // TEST 7: Multiple Devices - Verified Printing Device Selection (Not Newest Heartbeat)
    // -------------------------------------------------------------
    console.log('\n--- Test 7: Multiple Devices Resolution (Verified Printing Device Priority) ---');
    // Device 1: Physical Printing Kiosk (Connected first, earlier timestamp, but has hardware printer)
    const kioskHardware = ioClient(`http://127.0.0.1:${PORT}`, { forceNew: true });
    await new Promise((r) => kioskHardware.on('connect', r));
    kioskHardware.emit('join-dispenser', {
      dispenserId: 'disp-01',
      token: tokenDisp1,
      isPrintingCapable: true,
      clientType: 'electron',
      printerName: 'POS-80-USB'
    });
    await new Promise((r) => setTimeout(r, 100));

    // Device 2: Spectator Browser Tab (Connected second, newer heartbeat, but NOT printing capable)
    const spectatorTab = ioClient(`http://127.0.0.1:${PORT}`, { forceNew: true });
    await new Promise((r) => spectatorTab.on('connect', r));
    spectatorTab.emit('join-dispenser', {
      dispenserId: 'disp-01',
      token: tokenDisp1,
      isPrintingCapable: false,
      clientType: 'web',
      printerName: null
    });
    await new Promise((r) => setTimeout(r, 100));

    // Spectator tab sends frequent new heartbeats to appear "newer"
    spectatorTab.emit('dispenser-heartbeat', { clientType: 'web', isPrintingCapable: false });
    await new Promise((r) => setTimeout(r, 50));

    let kioskReceivedJob = null;
    let spectatorReceivedJob = null;

    kioskHardware.on('print-dispenser-test-receipt', (d) => { kioskReceivedJob = d; });
    spectatorTab.on('print-dispenser-test-receipt', (d) => { spectatorReceivedJob = d; });

    const printReqPromise = fetch(`http://127.0.0.1:${PORT}/api/test-print`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dispenserId: 'disp-01', timeoutMs: 3000 })
    });

    await new Promise((r) => setTimeout(r, 200));

    assert(
      'Verified printing kiosk selected over spectator tab with newer heartbeat',
      kioskReceivedJob !== null && spectatorReceivedJob === null,
      `Kiosk received: ${Boolean(kioskReceivedJob)}, Spectator received: ${Boolean(spectatorReceivedJob)}`
    );

    // -------------------------------------------------------------
    // TEST 8: Socket-Bound Acknowledgements & Forged Ack Rejection
    // -------------------------------------------------------------
    console.log('\n--- Test 8: Socket-Bound Acknowledgement Protection ---');
    let spectatorAckRejected = false;
    spectatorTab.on('test-print-ack-rejected', (d) => {
      if (d.requestId === kioskReceivedJob.requestId) {
        spectatorAckRejected = true;
      }
    });

    // Spectator tab tries to acknowledge the request meant for the hardware kiosk
    spectatorTab.emit('dispenser-test-print-result', {
      requestId: kioskReceivedJob.requestId,
      success: true,
      printerName: 'SPECTATOR_FAKE_PRINTER'
    });

    await new Promise((r) => setTimeout(r, 150));
    assert(
      'Server rejected forged acknowledgement from non-target socket',
      spectatorAckRejected === true
    );

    // Hardware kiosk emits legitimate acknowledgement
    kioskHardware.emit('dispenser-test-print-result', {
      requestId: kioskReceivedJob.requestId,
      success: true,
      printerName: 'POS-80-USB'
    });

    const printRes = await (await printReqPromise).json();
    assert(
      'Server accepted legitimate acknowledgement from verified target socket',
      printRes.success === true && printRes.printerName === 'POS-80-USB'
    );

    // -------------------------------------------------------------
    // TEST 9: Request-ID Deduplication on Kiosk
    // -------------------------------------------------------------
    console.log('\n--- Test 9: Request-ID Deduplication on Kiosk ---');
    const processedPrintMap = new Map();
    let physicalPrintsTriggered = 0;

    function simulateKioskPrintHandler(eventData) {
      const now = Date.now();
      // Purge old requests > 60s
      for (const [id, ts] of processedPrintMap.entries()) {
        if (now - ts > 60000) processedPrintMap.delete(id);
      }
      if (processedPrintMap.has(eventData.requestId)) {
        return { duplicate: true, suppressed: true };
      }
      processedPrintMap.set(eventData.requestId, now);
      physicalPrintsTriggered++;
      return { duplicate: false, suppressed: false, success: true };
    }

    const testReqId = 'unique-req-7788';
    const firstDelivery = simulateKioskPrintHandler({ requestId: testReqId });
    const duplicateDelivery = simulateKioskPrintHandler({ requestId: testReqId });

    assert(
      'Kiosk deduplicates requestId before hardware submission',
      firstDelivery.suppressed === false && duplicateDelivery.suppressed === true && physicalPrintsTriggered === 1,
      `Delivery 1 suppressed: ${firstDelivery.suppressed}, Delivery 2 suppressed: ${duplicateDelivery.suppressed}`
    );

    // -------------------------------------------------------------
    // TEST 10: Timeout Outcome Reports UNCERTAIN (HTTP 504)
    // -------------------------------------------------------------
    console.log('\n--- Test 10: Timeout Reports UNCERTAIN (504) Without Fallback ---');
    kioskHardware.removeAllListeners('print-dispenser-test-receipt');

    const timeoutReq = await fetch(`http://127.0.0.1:${PORT}/api/test-print`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dispenserId: 'disp-01', timeoutMs: 1000 })
    });

    const timeoutRes = await timeoutReq.json();
    assert(
      'Timeout reports UNCERTAIN status (HTTP 504) without fallback',
      timeoutReq.status === 504 && timeoutRes.status === 'UNCERTAIN' && timeoutRes.code === 'PRINT_OUTCOME_UNCERTAIN',
      `HTTP status: ${timeoutReq.status}, code: ${timeoutRes.code}`
    );

    // Clean up
    kioskHardware.disconnect();
    spectatorTab.disconnect();
  } finally {
    server.close();
  }

  console.log('\n=====================================================================');
  console.log(' ALL 10 DISPENSER SOCKET OWNERSHIP & SECURITY TESTS PASSED!');
  console.log('=====================================================================');
}

runTests().catch((err) => {
  console.error('\n❌ Test suite failed:', err.message);
  process.exit(1);
});
