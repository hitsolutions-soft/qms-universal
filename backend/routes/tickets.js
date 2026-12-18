const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const jwtSecretService = require('../services/jwtSecretService');
const getJwtSecret = () => jwtSecretService.getJwtSecret();
const dal = require('../config/dal');
const { authenticateToken, requireRole, requireCounterAccess, requireTicketCounterAccess } = require('../middleware/auth');
const { ticketGenerateLock, ticketActionLock, counterActionLock } = require('../middleware/actionLock');
const {
  checkCounterCooldownMiddleware,
  setCounterCooldown,
  getCounterCooldownRemaining,
  releaseCounterCallReservation
} = require('../utils/counterCooldown');
const { cancelDeferredAutoCall } = require('../utils/deferredAutoCall');
const { emitPublicCounterUpdated } = require('../utils/counterDisplayPayload');
const displaysRouter = require('./displays');

// Short-lived in-memory cache for queue-stats (2 seconds TTL)
let queueStatsCache = null;
let queueStatsCacheTime = 0;
const QUEUE_STATS_CACHE_TTL = 2000;

function invalidateQueueStatsCache() {
  queueStatsCache = null;
  queueStatsCacheTime = 0;
  if (displaysRouter && typeof displaysRouter.clearDisplayDataCache === 'function') {
    displaysRouter.clearDisplayDataCache();
  }
}

function handleRouteError(res, error, defaultMessage = 'Internal server error') {
  if (error && (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE')) {
    return res.status(503).json({
      success: false,
      error: error.message || 'Database unavailable: local database is not connected',
      code: 'SERVICE_UNAVAILABLE'
    });
  }
  return res.status(error && error.status ? error.status : 500).json({
    error: (error && error.message) || defaultMessage,
    details: error && error.details ? error.details : (error && error.message)
  });
}

// POST /api/tickets/generate - Generate new ticket via atomic sequence and queue status guard
router.post('/generate', ticketGenerateLock(), async (req, res) => {
  try {
    const { departmentId, patientName, patientPhone, priority = 'normal', dispenserId, patientId, requestId } = req.body;

    console.log('🎫 Generating ticket with data:', { departmentId, dispenserId, patientId, patientName, patientPhone, priority, requestId });

    // Validate requestId if provided
    if (requestId !== undefined && requestId !== null) {
      if (typeof requestId !== 'string' || requestId.trim().length === 0 || requestId.length > 64) {
        return res.status(400).json({
          success: false,
          error: 'Invalid requestId format (must be a string up to 64 chars)'
        });
      }
    }

    // 1. Caller Authentication & Kiosk Identity Scope Enforcement
    let callerUser = null;
    const authHeader = req.headers['authorization'] || req.headers['Authorization'];
    if (authHeader) {
      try {
        const token = authHeader.replace(/^Bearer\s+/i, '').trim();
        callerUser = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
      } catch (err) {
        console.warn('⚠️ Token verification failed in tickets.js:', err.message);
      }
    }

    const isStaffOrAdmin = callerUser && ['admin', 'operator', 'reception', 'counter', 'doctor', 'nurse', 'staff'].includes(callerUser.role);

    // Kiosk scope enforcement:
    // If caller is NOT authenticated organization staff or admin, dispenserId is mandatory.
    // Callers cannot bypass department/kiosk scope checks simply by omitting dispenserId.
    if (!isStaffOrAdmin && (!dispenserId || (typeof dispenserId === 'string' && dispenserId.trim() === ''))) {
      return res.status(400).json({
        success: false,
        error: 'dispenserId is required for kiosk ticket generation',
        code: 'DISPENSER_ID_REQUIRED'
      });
    }

    let verifiedDispenserId = null;
    if (dispenserId) {
      const dispenser = await dal.getDispenserById(dispenserId);
      if (!dispenser || dispenser.isDeleted) {
        console.warn(`🛑 Blocked ticket generation: Dispenser "${dispenserId}" not found or deleted`);
        return res.status(404).json({
          success: false,
          error: `Ticket Dispenser "${dispenserId}" not found or has been removed.`,
          dispenserNotFound: true
        });
      }
      if (dispenser.enabled === false) {
        console.warn(`🛑 Blocked ticket generation: Dispenser "${dispenser.dispenserId}" is disabled`);
        return res.status(403).json({
          success: false,
          error: 'Ticket Dispenser is currently disabled by administrator.',
          dispenserDisabled: true
        });
      }
      const dispenserMode = String(dispenser.deviceMode || dispenser.device_mode || 'ticket').toLowerCase();
      if (dispenserMode === 'feedback') {
        console.warn(`🛑 Blocked ticket generation: Dispenser "${dispenser.dispenserId}" is configured in feedback-only mode`);
        return res.status(403).json({
          success: false,
          code: 'FEEDBACK_MODE_NO_TICKETS',
          error: 'This device is configured as a Feedback Kiosk and cannot issue queue tickets.'
        });
      }

      // Device binding: dispenser sessions may only issue for their assigned kiosk
      if (callerUser && callerUser.role === 'dispenser') {
        const callerDispId = callerUser.dispenserId || callerUser.dispenserCode || null;
        if (!callerDispId) {
          return res.status(403).json({
            success: false,
            error: 'Dispenser session is not bound to a kiosk identity.',
            code: 'DISPENSER_IDENTITY_REQUIRED'
          });
        }
        const matchesId = (
          String(callerUser.dispenserId || '').toLowerCase() === String(dispenser.id).toLowerCase() ||
          String(callerUser.dispenserId || '').toLowerCase() === String(dispenser.dispenserId).toLowerCase() ||
          String(callerUser.dispenserCode || '').toLowerCase() === String(dispenser.dispenserId).toLowerCase() ||
          String(callerUser.dispenserCode || '').toLowerCase() === String(dispenser.id).toLowerCase()
        );
        if (!matchesId) {
          console.warn(`🛑 Blocked ticket generation: Dispenser identity mismatch. Authenticated as "${callerDispId}", requested "${dispenser.dispenserId}"`);
          return res.status(403).json({
            success: false,
            error: 'Dispenser identity mismatch: cannot issue tickets claiming another kiosk identity.',
            code: 'DISPENSER_IDENTITY_MISMATCH'
          });
        }
      }

      // Enforce dispenser-department scope: reject unassigned department requests (unless staff/admin override)
      const assignedDeptIds = (dispenser.departments || []).map(d =>
        typeof d === 'object' && d !== null ? String(d.id || d._id) : String(d)
      );
      if (!isStaffOrAdmin && assignedDeptIds.length > 0 && !assignedDeptIds.includes(String(departmentId))) {
        console.warn(`🛑 Blocked ticket generation: Department "${departmentId}" is not assigned to Dispenser "${dispenser.dispenserId}"`);
        return res.status(403).json({
          success: false,
          error: 'Department is not assigned to this ticket dispenser.',
          departmentNotAllowed: true
        });
      }

      verifiedDispenserId = dispenser.id;
    }

    // 1b. Validate department existence and operational active status
    const deptRecord = await dal.getDepartmentById(departmentId);
    if (!deptRecord || deptRecord.isDeleted) {
      return res.status(404).json({ success: false, error: 'Department not found' });
    }
    if (deptRecord.active === false) {
      return res.status(400).json({
        success: false,
        error: `Department "${deptRecord.name}" is currently inactive.`,
        departmentInactive: true
      });
    }
    if (deptRecord.queue_status === 'paused' || deptRecord.queueStatus === 'paused') {
      return res.status(400).json({
        success: false,
        error: `Queue for ${deptRecord.name} is currently paused.`,
        queuePaused: true
      });
    }
    if (deptRecord.queue_status === 'ended' || deptRecord.queueStatus === 'ended') {
      return res.status(400).json({
        success: false,
        error: `Queue for ${deptRecord.name} has ended for the day.`,
        queueEnded: true
      });
    }

    // Generate high-entropy opaque tracking/feedback token for QR code
    // SECURITY: External mobile QR codes MUST use a validated internet-accessible HTTPS URL,
    // never localhost or an assumed private LAN address.
    const crypto = require('crypto');
    const rawTrackingToken = crypto.randomBytes(18).toString('base64url');
    const qrTokenHash = crypto.createHash('sha256').update(rawTrackingToken).digest('hex');

    let trackingUrl = null;
    try {
      const { validateHeadOfficeUrl } = require('../utils/headOfficeUrlValidator');
      const branchVault = require('../services/branchVault');
      const sysSettings = await dal.getSystemSettings().catch(() => null);
      const fbCfg = sysSettings?.feedbackSettings || sysSettings?.feedback_settings || {};
      const dispCfg = sysSettings?.dispenser_settings || sysSettings?.dispenserSettings || {};
      // QR printing switched OFF on the Ticket Dispensers page: no QR link, so no QR on the receipt.
      const qrPrintingEnabled = dispCfg.qrPrintingEnabled !== false;
      let candidateBase = !qrPrintingEnabled ? '' : (
        (typeof fbCfg.publicBaseUrl === 'string' && fbCfg.publicBaseUrl.trim()) ||
        (typeof process.env.PUBLIC_FEEDBACK_URL === 'string' && process.env.PUBLIC_FEEDBACK_URL.trim()) ||
        (typeof process.env.PUBLIC_TRACKING_URL === 'string' && process.env.PUBLIC_TRACKING_URL.trim()) ||
        (typeof process.env.HEAD_OFFICE_PORTAL_URL === 'string' && process.env.HEAD_OFFICE_PORTAL_URL.trim()) ||
        ''
      );
      if (!candidateBase && qrPrintingEnabled) {
        // Non-blocking memory-only vault lookup first (never spawn PowerShell on ticket hot path).
        // Prefer the separate Public Services site advertised by the Head Office Portal;
        // fall back to the Portal URL, which redirects public QR routes to it.
        let hoPortalUrl = (typeof branchVault.getCachedPortalUrl === 'function' ? branchVault.getCachedPortalUrl() : '') || '';
        if (!hoPortalUrl) {
          try {
            const hoCfg = await dal.getHeadOfficeConfig();
            hoPortalUrl = hoCfg?.portalUrl || hoCfg?.serviceUrl || '';
          } catch (_) {}
        }
        // Current address from the Portal's discovery document (background-refreshed, in memory),
        // then the address stored at activation, then the Portal itself.
        let discoveredPublicBase = null;
        try {
          discoveredPublicBase = require('../services/publicTrackingBase').getDiscoveredPublicTrackingBase(hoPortalUrl);
        } catch (_) {}
        const hoPortalFallback =
          discoveredPublicBase ||
          (typeof branchVault.getCachedPublicTrackingBaseUrl === 'function' ? branchVault.getCachedPublicTrackingBaseUrl() : '') ||
          hoPortalUrl ||
          '';
        candidateBase = typeof hoPortalFallback === 'string' ? hoPortalFallback.trim() : '';
      }
      if (candidateBase) {
        const validated = validateHeadOfficeUrl(candidateBase, { forceProduction: true });
        const cleanBase = (validated.origin + validated.pathname).replace(/\/+$/, '');
        const qrPath = fbCfg.qrMode === 'dedicated_feedback' ? '/#/feedback' : '/#/track';
        trackingUrl = `${cleanBase}${qrPath}?t=${encodeURIComponent(rawTrackingToken)}`;
      }
    } catch (qrUrlErr) {
      console.warn('⚠️ Skipping ticket QR URL because configured public URL failed HTTPS/public validation:', qrUrlErr.message);
      trackingUrl = null;
    }

    // 2. Atomically generate ticket via PostgreSQL fn_generate_ticket (validates department & queueStatus & idempotency)
    const populatedTicket = await dal.generateTicket({
      departmentId,
      patientName,
      patientPhone,
      priority,
      dispenserId: verifiedDispenserId,
      patientId: patientId || req.body.patient_id || null,
      requestId: requestId ? requestId.trim() : null,
      qrTokenHash
    });

    if (!populatedTicket) {
      return res.status(500).json({ error: 'Failed to create ticket' });
    }

    populatedTicket.trackingToken = rawTrackingToken;
    populatedTicket.trackingUrl = trackingUrl;

    invalidateQueueStatsCache();
    const waitingCount = populatedTicket.__waitingCount ?? await dal.getWaitingCount(departmentId);
    const departmentName = populatedTicket.department?.name || 'Department';

    // 3. Real-time updates (canonical event: ticket-generated)
    const io = req.app.get('io');
    if (io) {
      io.emit('ticket-generated', populatedTicket);
      io.emit('queue-count-updated', {
        departmentId: departmentId.toString(),
        departmentName: departmentName,
        waitingCount: waitingCount,
        timestamp: new Date().toISOString()
      });
    }

    console.log(`✅ Ticket ${populatedTicket.ticketNumber} saved successfully (Queue: ${waitingCount})`);

    // 4. Generate scoped print authorization token tied strictly to this ticket
    const printToken = jwt.sign(
      {
        ticketId: populatedTicket.id,
        ticketNumber: populatedTicket.ticketNumber,
        dispenserId: verifiedDispenserId || dispenserId || null,
        purpose: 'ticket_print',
        trackingToken: rawTrackingToken,
        trackingUrl
      },
      getJwtSecret(),
      { algorithm: 'HS256', expiresIn: '15m' }
    );

    res.json({
      success: true,
      ticket: populatedTicket,
      printToken,
      trackingToken: rawTrackingToken,
      trackingUrl,
      message: `Ticket ${populatedTicket.ticketNumber} generated successfully`
    });

    // Local commit is authoritative; outbox row is in the same DB transaction via trigger.
    // Kick cloud upload asynchronously AFTER responding so Head Office checks/network never delay ticket printing.
    setImmediate(() => {
      try {
        require('../utils/requestCloudSync').requestCloudSync('ticket_issued');
      } catch (_) {}
    });

  } catch (error) {
    console.error('❌ Error generating ticket:', error.message || error);
    if (error.code === 'SCHEMA_MIGRATION_REQUIRED') {
      return res.status(503).json({
        success: false,
        error: error.message || 'Database schema migration required for ticket issuance.',
        code: 'SCHEMA_MIGRATION_REQUIRED'
      });
    }
    if (error.code === '23505' || (error.message && error.message.includes('conflicting parameters'))) {
      return res.status(409).json({
        success: false,
        error: error.message || 'Request ID reused with conflicting parameters',
        code: 'IDEMPOTENCY_CONFLICT'
      });
    }
    if (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE') {
      return res.status(503).json({
        success: false,
        error: error.message || 'Database unavailable',
        code: 'SERVICE_UNAVAILABLE'
      });
    }
    const msg = error.message || '';
    if (msg.includes('Department not found')) {
      return res.status(404).json({ error: 'Department not found' });
    }
    if (msg.includes('Dispenser not found')) {
      return res.status(404).json({
        success: false,
        error: 'Ticket Dispenser not found or has been removed.',
        dispenserNotFound: true
      });
    }
    if (msg.includes('paused')) {
      return res.status(400).json({
        success: false,
        error: msg,
        queuePaused: true
      });
    }
    if (msg.includes('ended')) {
      return res.status(400).json({
        success: false,
        error: msg,
        queueEnded: true
      });
    }
    if (msg.includes('Dispenser is currently disabled') || msg.includes('disabled')) {
      return res.status(403).json({
        success: false,
        error: 'Ticket Dispenser is currently disabled by administrator.',
        dispenserDisabled: true
      });
    }
    res.status(500).json({
      error: 'Failed to generate ticket',
      details: error.message
    });
  }
});

// GET /api/tickets/recovery/:requestId - Recover committed ticket issuance after client timeout
router.get('/recovery/:requestId', async (req, res) => {
  try {
    const { requestId } = req.params;
    if (!requestId || typeof requestId !== 'string' || requestId.trim().length === 0 || requestId.length > 64) {
      return res.status(400).json({ success: false, error: 'Invalid or missing requestId parameter' });
    }

    const ticket = await dal.getTicketByRequestId(requestId.trim());
    if (!ticket) {
      return res.status(404).json({
        success: false,
        recovered: false,
        message: 'No committed ticket found for this request ID'
      });
    }

    // Check dispenser authorization if requester presents dispenser credentials
    const authHeader = req.headers['authorization'] || req.headers['Authorization'];
    if (authHeader) {
      try {
        const token = authHeader.replace(/^Bearer\s+/i, '').trim();
        const decoded = require('jsonwebtoken').verify(token, getJwtSecret(), { algorithms: ['HS256'] });
        if (decoded?.role === 'dispenser' && ticket.dispenser_id && decoded.dispenserId) {
          if (String(ticket.dispenser_id) !== String(decoded.dispenserId)) {
            return res.status(403).json({
              success: false,
              error: 'Dispenser not authorized to recover tickets from another dispenser',
              code: 'DISPENSER_MISMATCH'
            });
          }
        }
      } catch (_) {}
    }

    // Check if the dispenser that issued this ticket is disabled
    if (ticket.dispenser_id) {
      const dispenser = await dal.getDispenserById(ticket.dispenser_id);
      if (dispenser && dispenser.enabled === false) {
        return res.status(403).json({
          success: false,
          error: 'Ticket Dispenser is currently disabled by administrator.',
          code: 'DISPENSER_DISABLED'
        });
      }
    }

    const printToken = jwt.sign(
      {
        ticketId: ticket.id,
        ticketNumber: ticket.ticketNumber,
        dispenserId: ticket.dispenser_id || ticket.dispenserId || null,
        purpose: 'ticket_print'
      },
      getJwtSecret(),
      { algorithm: 'HS256', expiresIn: '15m' }
    );

    return res.json({
      success: true,
      recovered: true,
      ticket,
      printToken,
      message: `Recovered ticket ${ticket.ticketNumber}`
    });
  } catch (err) {
    console.error('❌ Error recovering ticket by requestId:', err.message);
    if (err.code === 'SCHEMA_MIGRATION_REQUIRED') {
      return res.status(503).json({
        success: false,
        error: err.message,
        code: 'SCHEMA_MIGRATION_REQUIRED'
      });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/tickets/department/:departmentId - Get all tickets for a department
router.get('/department/:departmentId', async (req, res) => {
  try {
    const tickets = await dal.getTickets({ departmentId: req.params.departmentId });
    res.json(tickets);
  } catch (error) {
    console.error('Error fetching department tickets:', error);
    return handleRouteError(res, error, 'Error fetching department tickets');
  }
});

// GET /api/tickets/queue/:departmentId - Get waiting queue for a department
router.get('/queue/:departmentId', async (req, res) => {
  try {
    const tickets = await dal.getWaitingQueue(req.params.departmentId);
    console.log(`📋 Queue for department ${req.params.departmentId}: ${tickets.length} tickets`);
    res.json(tickets);
  } catch (error) {
    console.error('Error fetching queue:', error);
    return handleRouteError(res, error, 'Error fetching queue');
  }
});

// GET /api/tickets/queue-stats - Live waiting statistics across all active departments (Consolidated Batched Query)
router.get('/queue-stats', async (req, res) => {
  try {
    const now = Date.now();
    if (queueStatsCache && (now - queueStatsCacheTime < QUEUE_STATS_CACHE_TTL)) {
      return res.json(queueStatsCache);
    }

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayStartISO = todayStart.toISOString();

    // 2-3 batched queries for all departments instead of N*3 queries
    const [departments, waitingTicketsResult, completedTicketsResult] = await Promise.all([
      dal.getDepartments({ active: true }),
      dal.client
        .from('tickets')
        .select('*, department:departments(*)')
        .eq('status', 'waiting')
        .gte('generated_at', todayStartISO)
        .order('priority_score', { ascending: false })
        .order('generated_at', { ascending: true }),
      dal.client
        .from('tickets')
        .select('id, department_id')
        .eq('status', 'completed')
        .gte('served_at', todayStartISO)
    ]);

    if (waitingTicketsResult.error) throw waitingTicketsResult.error;
    if (completedTicketsResult.error) throw completedTicketsResult.error;

    // Group waiting tickets and completed count by department in memory
    const waitingByDept = new Map();
    const servedByDept = new Map();

    (waitingTicketsResult.data || []).forEach(row => {
      const deptId = row.department_id || row.department?.id || row.department?._id;
      if (deptId) {
        const key = String(deptId);
        if (!waitingByDept.has(key)) {
          waitingByDept.set(key, []);
        }
        waitingByDept.get(key).push(row);
      }
    });

    (completedTicketsResult.data || []).forEach(row => {
      const deptId = row.department_id;
      if (deptId) {
        const key = String(deptId);
        servedByDept.set(key, (servedByDept.get(key) || 0) + 1);
      }
    });

    const stats = (departments || []).map(dept => {
      const deptIdStr = String(dept.id);
      const waitingList = waitingByDept.get(deptIdStr) || [];
      const servedToday = servedByDept.get(deptIdStr) || 0;

      return {
        departmentId: dept.id,
        departmentName: dept.name,
        departmentCode: dept.code,
        prefix: dept.prefix,
        waitingCount: waitingList.length,
        servedToday: servedToday,
        estimatedWaitTime: dept.estimatedWaitTime || 15,
        waitingTickets: waitingList.map(t => ({
          ...t,
          _id: t.id,
          department: { id: dept.id, _id: dept.id, name: dept.name, code: dept.code }
        }))
      };
    });

    queueStatsCache = stats;
    queueStatsCacheTime = now;

    res.json(stats);
  } catch (error) {
    console.error('Error fetching queue stats:', error);
    return handleRouteError(res, error, 'Error fetching queue stats');
  }
});

// GET /api/tickets/department/:departmentId/queue-enhanced - Enhanced queue data for waiting area
router.get('/department/:departmentId/queue-enhanced', async (req, res) => {
  try {
    const { departmentId } = req.params;

    const tickets = await dal.getWaitingQueue(departmentId);
    const activeCounters = await dal.getCounters({
      departmentId,
      status: ['active', 'busy', 'serving']
    });
    const calledTickets = await dal.getTickets({
      departmentId,
      status: ['called', 'serving']
    });

    res.json({
      tickets,
      activeCounters: activeCounters.length,
      calledTickets,
      currentCalledTicket: calledTickets[0] || null,
      waitingCount: tickets.length,
      estimatedWaitTime: tickets.length * 5
    });
  } catch (error) {
    console.error('Error fetching enhanced queue:', error);
    return handleRouteError(res, error, 'Error fetching enhanced queue');
  }
});

// GET /api/tickets/department/:departmentId/last - Get last ticket for a department
router.get('/department/:departmentId/last', async (req, res) => {
  try {
    const tickets = await dal.getTickets({ departmentId: req.params.departmentId }, { limit: 1 });
    res.json(tickets[0] || null);
  } catch (error) {
    console.error('Error fetching last ticket:', error);
    return handleRouteError(res, error, 'Error fetching last ticket');
  }
});

// POST /api/tickets/call & /api/tickets/call-next - Proxies to canonical counter call-next
router.post(['/call', '/call-next'], authenticateToken, requireCounterAccess, checkCounterCooldownMiddleware, counterActionLock('call-next'), async (req, res) => {
  const counterId = req.body?.counterId;
  try {
    const { departmentId, requestId: bodyRequestId } = req.body;
    cancelDeferredAutoCall(counterId, 'manual_ticket_call_next');
    const requestId = bodyRequestId || req.headers['x-request-id'] || req.headers['idempotency-key'];
    if (!counterId) {
      return res.status(400).json({ error: 'counterId is required. Use POST /counters/:id/call-next instead.' });
    }

    const counter = await dal.getCounterById(counterId);
    if (!counter) {
      return res.status(404).json({ error: 'Counter not found' });
    }

    // Idempotent retry guard: if client retransmits with the same requestId and counter already has active ticket from it
    if (requestId && counter.settings?.lastCallRequestId === requestId && (counter.current_ticket_id || counter.currentTicketId)) {
      const currentTicket = await dal.getTicketById(counter.current_ticket_id || counter.currentTicketId);
      if (currentTicket && (currentTicket.status === 'called' || currentTicket.status === 'serving')) {
        const resolvedDeptId = currentTicket.department_id || currentTicket.departmentId || departmentId;
        const waitingCount = await dal.getWaitingCount(resolvedDeptId);
        return res.json({
          success: true,
          ticket: currentTicket,
          counter: counter,
          queueCount: waitingCount,
          idempotent: true,
          message: `Ticket ${currentTicket.ticketNumber} called successfully`
        });
      }
    }

    if (counter.enabled === false || counter.status === 'disabled') {
      return res.status(400).json({ error: 'Counter is currently disabled' });
    }

    if (counter.status === 'offline') {
      return res.status(400).json({ error: 'Counter is currently offline' });
    }

    if (counter.status === 'break') {
      return res.status(400).json({ error: 'Counter is currently on break' });
    }

    // Strict Department/Counter isolation check (Prompt 9 Requirement 8)
    const counterAssignedDeptId = counter.departmentId || counter.department_id || counter.department?.id || counter.department?._id;
    const isUniversalScope = counter.type === 'all' || counter.type === 'general' || counter.type === 'multi_department';
    if (!isUniversalScope && counterAssignedDeptId && departmentId && String(departmentId) !== String(counterAssignedDeptId)) {
      return res.status(403).json({
        error: `Counter ${counter.counterNumber} is restricted to its assigned department and cannot call tickets for department ${departmentId}`
      });
    }
    const targetDeptId = (!isUniversalScope && counterAssignedDeptId) ? counterAssignedDeptId : (departmentId || counterAssignedDeptId);
    const actorName = req.user?.username || 'system';

    const result = await dal.callNextTicket(counterId, targetDeptId, actorName, requestId, 8000, { req });
    if (!result || !result.ticket) {
      const updatedCounter = result?.counter || counter;
      const io = req.app.get('io');
      if (io && (counter.current_ticket_id || counter.currentTicketId)) {
        const completedTicketId = counter.current_ticket_id || counter.currentTicketId;
        io.emit('token-completed', { ticket: { id: completedTicketId, department_id: targetDeptId }, counter: updatedCounter });
        emitPublicCounterUpdated(io, updatedCounter);
        io.to(`counter-${counterId}`).emit('counter-ticket-called', {
          ticket: null,
          counter: updatedCounter,
          queueCount: 0
        });
      }
      return res.status(200).json({
        success: true,
        code: 'QUEUE_EMPTY',
        message: 'No applicants are waiting in this department.',
        ticket: null,
        counter: updatedCounter,
        waitingCount: 0
      });
    }

    invalidateQueueStatsCache();
    const { ticket, counter: updatedCounter } = result;
    const cooldown = await setCounterCooldown(counterId, 8000, dal, req.app.get('io'), result?.callCooldownUntil);
    const waitingCount = await dal.getWaitingCount(targetDeptId);

    if (requestId && updatedCounter && !result?.callCooldownUntil) {
      const mergedSettings = { ...(updatedCounter.settings || counter.settings || {}), lastCallRequestId: requestId };
      await dal.updateCounter(counterId, { settings: mergedSettings }).catch(err => {
        console.warn('⚠️ Failed to persist lastCallRequestId to counter settings:', err.message);
      });
      updatedCounter.settings = mergedSettings;
    }

    const callCount = ticket.call_count || ticket.callCount || 1;
    const attentionEventId = `${ticket.id || ticket._id || ticket.ticketNumber}-call-${callCount}-${Date.now()}`;
    const io = req.app.get('io');
    if (io) {
      const publicCallPayload = {
        ticket: {
          ...ticket,
          isRecall: false,
          call_count: callCount,
          callCount,
        },
        counter: updatedCounter,
        isRecall: false,
        attentionEventId,
        announcementId: attentionEventId,
        eventId: attentionEventId,
        contract: 'announcement',
      };
      io.emit('token-called', publicCallPayload);
      io.emit('ticket-called', publicCallPayload);
      io.emit('queue-count-updated', {
        departmentId: targetDeptId.toString(),
        departmentName: updatedCounter.department?.name,
        waitingCount: waitingCount,
        timestamp: new Date().toISOString()
      });
      emitPublicCounterUpdated(io, updatedCounter);
      io.to(`counter-${counterId}`).emit('counter-ticket-called', {
        ticket,
        counter: updatedCounter,
        isRecall: false,
        attentionEventId,
        announcementId: attentionEventId,
        queueCount: waitingCount
      });
    }

    let voiceDelivery = {
      callValid: true,
      announcementDelivered: false,
      announcementAccepted: false,
      queued: false,
      reason: 'voice_system_unavailable',
      retryable: false
    };
    const centralizedVoiceSystem = req.app.get('centralizedVoiceSystem');
    if (centralizedVoiceSystem && typeof centralizedVoiceSystem.playUrduAnnouncement === 'function') {
      try {
        const voiceResult = await centralizedVoiceSystem.playUrduAnnouncement(
          ticket.ticketNumber,
          updatedCounter?.counterNumber || counter.counterNumber,
          false,
          {
            announcementId: attentionEventId,
            departmentId: ticket.department_id || ticket.departmentId || targetDeptId,
            departmentName: updatedCounter?.department?.name || ticket.department?.name,
            counterId: counterId,
            language: req.body?.language || null
          }
        );
        voiceDelivery = {
          callValid: true,
          announcementDelivered: false,
          announcementAccepted: Boolean(voiceResult && (voiceResult.queued || voiceResult.announcementAccepted || voiceResult.success)),
          queued: Boolean(voiceResult && voiceResult.queued),
          reason: (voiceResult && voiceResult.reason) || null,
          retryable: Boolean(voiceResult && voiceResult.retryable),
          failureId: voiceResult && voiceResult.failureId ? voiceResult.failureId : null,
          announcementIds: voiceResult && voiceResult.announcementIds ? voiceResult.announcementIds : null,
        };
        if (voiceResult && voiceResult.success === false && voiceResult.retryable) {
          voiceDelivery.announcementAccepted = false;
          voiceDelivery.reason = voiceResult.reason || 'voice_delivery_failed';
        }
      } catch (err) {
        console.error('Error playing voice:', err);
        voiceDelivery = {
          callValid: true,
          announcementDelivered: false,
          announcementAccepted: false,
          queued: false,
          reason: 'voice_error',
          retryable: true,
          error: err.message
        };
      }
    }

    res.json({
      success: true,
      ticket,
      counter: updatedCounter,
      voiceDelivery,
      callCooldownUntil: cooldown.cooldownUntil,
      cooldownRemainingMs: cooldown.remainingMs
    });
  } catch (error) {
    console.error('Error calling next ticket:', error.message);
    return handleRouteError(res, error, 'Failed to call next ticket');
  } finally {
    if (counterId) {
      releaseCounterCallReservation(counterId);
    }
  }
});

// POST /api/tickets/serve/:ticketId - Serve ticket by ID
router.post('/serve/:ticketId', authenticateToken, requireRole('admin', 'operator', 'counter', 'reception'), requireTicketCounterAccess, ticketActionLock('serve'), async (req, res) => {
  try {
    const result = await dal.serveTicketById(req.params.ticketId);
    if (!result || !result.ticket) {
      return res.status(400).json({ error: 'Ticket is not in a serviceable state' });
    }

    invalidateQueueStatsCache();
    const { ticket, counter } = result;
    const io = req.app.get('io');
    if (io) {
      io.emit('token-serving', { ticket, counter });
      if (counter) emitPublicCounterUpdated(io, counter);
    }

    res.json({
      success: true,
      ticket,
      counter,
      message: 'Ticket is now being served'
    });
  } catch (error) {
    console.error('Error serving ticket:', error.message);
    return handleRouteError(res, error, 'Failed to serve ticket');
  }
});

// POST /api/tickets/:id/serve - Serve ticket by ID
router.post('/:id/serve', authenticateToken, requireRole('admin', 'operator', 'counter', 'reception'), requireTicketCounterAccess, ticketActionLock('serve'), async (req, res) => {
  try {
    const result = await dal.serveTicketById(req.params.id);
    if (!result || !result.ticket) {
      return res.status(400).json({ error: 'Ticket is not in a serviceable state' });
    }

    invalidateQueueStatsCache();
    const { ticket, counter } = result;
    const io = req.app.get('io');
    if (io) {
      io.emit('token-serving', { ticket, counter });
      if (counter) emitPublicCounterUpdated(io, counter);
    }

    res.json({
      success: true,
      ticket,
      counter,
      message: 'Ticket is now being served'
    });
  } catch (error) {
    console.error('Error serving ticket:', error.message);
    return handleRouteError(res, error, 'Failed to serve ticket');
  }
});

// POST /api/tickets/complete/:ticketId - Complete ticket by ID
router.post('/complete/:ticketId', authenticateToken, requireRole('admin', 'operator', 'counter', 'reception'), requireTicketCounterAccess, ticketActionLock('complete'), async (req, res) => {
  try {
    const result = await dal.completeTicketById(req.params.ticketId);
    if (!result || !result.ticket) {
      return res.status(400).json({ error: 'Ticket not found or not in a completable state' });
    }

    invalidateQueueStatsCache();
    const { ticket, counter } = result;
    const waitingCount = await dal.getWaitingCount(ticket.departmentId || ticket.department?.id);

    await dal.createActivity({
      action: 'TICKET_COMPLETED',
      ticketId: ticket.id,
      counterId: counter?.id,
      departmentId: ticket.departmentId || ticket.department?.id,
      details: `Ticket ${ticket.ticketNumber} completed`,
      user: req.user
    });

    const io = req.app.get('io');
    if (io) {
      io.emit('token-completed', { ticket, counter });
      io.emit('queue-count-updated', {
        departmentId: (ticket.departmentId || ticket.department?.id).toString(),
        waitingCount,
        timestamp: new Date().toISOString()
      });
      if (counter) {
        emitPublicCounterUpdated(io, counter);
        io.to(`counter-${counter.id || counter._id}`).emit('counter-ticket-completed', {
          ticket,
          counter,
          queueCount: waitingCount
        });
      }
    }

    res.json({
      success: true,
      ticket
    });
  } catch (error) {
    return handleRouteError(res, error, 'Failed to complete ticket');
  }
});

// POST /api/tickets/call-specific - Call specific ticket to counter
router.post('/call-specific', authenticateToken, requireCounterAccess, checkCounterCooldownMiddleware, ticketActionLock('call-specific'), async (req, res) => {
  const counterId = req.body?.counterId;
  try {
    const { ticketId } = req.body;
    cancelDeferredAutoCall(counterId, 'manual_call_specific');

    const counter = await dal.getCounterById(counterId);
    if (!counter) {
      return res.status(404).json({ error: 'Counter not found' });
    }

    if (counter.enabled === false || counter.status === 'disabled') {
      return res.status(400).json({ error: 'Counter is currently disabled' });
    }

    const result = await dal.callSpecificTicket(ticketId, counterId);
    if (!result || !result.ticket) {
      return res.status(400).json({ error: 'Ticket is no longer available for calling' });
    }

    invalidateQueueStatsCache();
    const { ticket, counter: updatedCounter } = result;
    const cooldown = await setCounterCooldown(counterId, 8000, dal, req.app.get('io'));
    const targetDeptId = ticket.departmentId || ticket.department?.id;
    const waitingCount = await dal.getWaitingCount(targetDeptId);

    await dal.createActivity({
      action: 'TICKET_CALLED_SPECIFIC',
      ticketId: ticket.id,
      counterId: counter.id,
      departmentId: targetDeptId,
      details: `Ticket ${ticket.ticketNumber} specifically called to Counter ${counter.counterNumber}`,
      user: req.user
    });

    const callCount = ticket.call_count || ticket.callCount || 1;
    const attentionEventId = `${ticket.id || ticket._id || ticket.ticketNumber}-call-${callCount}-${Date.now()}`;
    const io = req.app.get('io');
    if (io) {
      const publicCallPayload = {
        ticket: { ...ticket, isRecall: false, call_count: callCount, callCount },
        counter: updatedCounter,
        isRecall: false,
        attentionEventId,
        announcementId: attentionEventId,
        eventId: attentionEventId,
        contract: 'announcement',
      };
      io.emit('token-called', publicCallPayload);
      io.emit('ticket-called', publicCallPayload);
      io.emit('queue-count-updated', {
        departmentId: targetDeptId.toString(),
        waitingCount,
        timestamp: new Date().toISOString()
      });
      emitPublicCounterUpdated(io, updatedCounter);
      io.to(`counter-${counterId}`).emit('counter-ticket-called', {
        ticket,
        counter: updatedCounter,
        isRecall: false,
        attentionEventId,
        announcementId: attentionEventId,
        queueCount: waitingCount
      });
    }

    let voiceDelivery = {
      callValid: true,
      announcementDelivered: false,
      announcementAccepted: false,
      queued: false,
      reason: 'voice_system_unavailable',
      retryable: false
    };
    const centralizedVoiceSystem = req.app.get('centralizedVoiceSystem');
    if (centralizedVoiceSystem && typeof centralizedVoiceSystem.playUrduAnnouncement === 'function') {
      try {
        // First-time specific call is NOT a recall — only re-announce paths should pass isRecall:true
        const voiceResult = await centralizedVoiceSystem.playUrduAnnouncement(
          ticket.ticketNumber,
          updatedCounter?.counterNumber || counter.counterNumber,
          false,
          {
            announcementId: attentionEventId,
            departmentId: targetDeptId,
            departmentName: updatedCounter?.department?.name || ticket.department?.name,
            counterId: counterId,
            language: req.body?.language || null
          }
        );
        voiceDelivery = {
          callValid: true,
          announcementDelivered: false,
          announcementAccepted: Boolean(voiceResult && (voiceResult.queued || voiceResult.announcementAccepted || voiceResult.success)),
          queued: Boolean(voiceResult && voiceResult.queued),
          reason: (voiceResult && voiceResult.reason) || null,
          retryable: Boolean(voiceResult && voiceResult.retryable),
          failureId: voiceResult && voiceResult.failureId ? voiceResult.failureId : null,
          announcementIds: voiceResult && voiceResult.announcementIds ? voiceResult.announcementIds : null,
        };
        if (voiceResult && voiceResult.success === false && voiceResult.retryable) {
          voiceDelivery.announcementAccepted = false;
          voiceDelivery.reason = voiceResult.reason || 'voice_delivery_failed';
        }
      } catch (err) {
        console.error('Error playing voice:', err);
        voiceDelivery = {
          callValid: true,
          announcementDelivered: false,
          announcementAccepted: false,
          queued: false,
          reason: 'voice_error',
          retryable: true,
          error: err.message
        };
      }
    }

    res.json({
      success: true,
      ticket,
      counter: updatedCounter,
      voiceDelivery,
      callCooldownUntil: cooldown.cooldownUntil,
      cooldownRemainingMs: cooldown.remainingMs
    });
  } catch (error) {
    return handleRouteError(res, error, 'Failed to call specific ticket');
  } finally {
    if (counterId) {
      releaseCounterCallReservation(counterId);
    }
  }
});

// POST /api/tickets/:id/skip - Skip ticket
router.post('/:id/skip', authenticateToken, requireRole('admin', 'operator', 'counter', 'reception'), requireTicketCounterAccess, ticketActionLock('skip'), async (req, res) => {
  try {
    const result = await dal.skipTicketById(req.params.id);
    if (!result || !result.ticket) {
      return res.status(400).json({ error: 'Ticket not found or not in a skippable state' });
    }

    invalidateQueueStatsCache();
    const { ticket, counter } = result;
    const targetDeptId = ticket.departmentId || ticket.department?.id;
    const waitingCount = await dal.getWaitingCount(targetDeptId);

    await dal.createActivity({
      action: 'TICKET_SKIPPED',
      ticketId: ticket.id,
      counterId: counter?.id,
      departmentId: targetDeptId,
      details: `Ticket ${ticket.ticketNumber} was skipped`,
      user: req.user
    });

    const io = req.app.get('io');
    if (io) {
      io.emit('token-skipped', { ticket, counter });
      io.emit('queue-count-updated', {
        departmentId: targetDeptId.toString(),
        waitingCount,
        timestamp: new Date().toISOString()
      });
      if (counter) {
        emitPublicCounterUpdated(io, counter);
        io.to(`counter-${counter.id || counter._id}`).emit('counter-ticket-completed', {
          ticket,
          counter,
          queueCount: waitingCount
        });
      }
    }

    res.json({
      success: true,
      ticket,
      message: `Ticket ${ticket.ticketNumber} has been skipped`
    });
  } catch (error) {
    return handleRouteError(res, error, 'Failed to skip ticket');
  }
});

// POST /api/tickets/:id/cancel - Cancel ticket
router.post('/:id/cancel', authenticateToken, requireRole('admin', 'operator', 'counter', 'reception'), requireTicketCounterAccess, ticketActionLock('cancel'), async (req, res) => {
  try {
    const result = await dal.cancelTicketById(req.params.id);
    if (!result || !result.ticket) {
      return res.status(400).json({ error: 'Ticket not found or not in a cancellable state' });
    }

    invalidateQueueStatsCache();
    const { ticket, counter } = result;
    const targetDeptId = ticket.departmentId || ticket.department?.id;
    const waitingCount = await dal.getWaitingCount(targetDeptId);

    await dal.createActivity({
      action: 'TICKET_CANCELLED',
      ticketId: ticket.id,
      counterId: counter?.id,
      departmentId: targetDeptId,
      details: `Ticket ${ticket.ticketNumber} was cancelled`,
      user: req.user
    });

    const io = req.app.get('io');
    if (io) {
      io.emit('token-cancelled', { ticket, counter });
      io.emit('queue-count-updated', {
        departmentId: targetDeptId.toString(),
        waitingCount,
        timestamp: new Date().toISOString()
      });
      if (counter) {
        emitPublicCounterUpdated(io, counter);
        io.to(`counter-${counter.id || counter._id}`).emit('counter-ticket-completed', {
          ticket,
          counter,
          queueCount: waitingCount
        });
      }
    }

    res.json({
      success: true,
      ticket,
      message: `Ticket ${ticket.ticketNumber} has been cancelled`
    });
  } catch (error) {
    return handleRouteError(res, error, 'Failed to cancel ticket');
  }
});

// POST /api/tickets/:id/resume - Resume a held ticket back to waiting
router.post('/:id/resume', authenticateToken, ticketActionLock('resume'), async (req, res) => {
  try {
    const actorName = req.user?.username || 'system';
    const ticketId = req.params.id;

    // 1. Fetch ticket to verify existence, hold status, and department scope
    const ticket = await dal.getTicketById(ticketId);
    if (!ticket) {
      return res.status(404).json({ error: 'Ticket not found' });
    }

    if (ticket.status !== 'hold') {
      return res.status(400).json({
        error: `Ticket is not in hold status (current status: ${ticket.status})`,
        currentStatus: ticket.status,
        ticket
      });
    }

    // 2. Department authorization check
    const ticketDeptId = ticket.department_id || ticket.departmentId || ticket.department?.id || ticket.department?._id;
    if (req.user && req.user.role !== 'admin') {
      let authorized = false;

      const userDeptId = req.user.department_id || req.user.departmentId || req.user.department?.id || req.user.department?._id;
      if (userDeptId && ticketDeptId && String(userDeptId) === String(ticketDeptId)) {
        authorized = true;
      }

      const userCounterId = req.user.counter_id || 
                            req.user.counterId || 
                            req.user.counter?.id || 
                            req.user.counter?._id || 
                            (typeof req.user.counter === 'string' ? req.user.counter : null);

      if (!authorized && userCounterId) {
        const counter = await dal.getCounterById(userCounterId);
        if (counter) {
          const counterDeptId = counter.departmentId || counter.department_id || counter.department?.id || counter.department?._id;
          const isUniversalScope = counter.type === 'all' || counter.type === 'general' || counter.type === 'multi_department';
          if (isUniversalScope || (counterDeptId && ticketDeptId && String(counterDeptId) === String(ticketDeptId))) {
            authorized = true;
          }
        }
      }

      if (!authorized) {
        return res.status(403).json({
          error: 'Access denied: You are not authorized to resume tickets for this department'
        });
      }
    }

    // 3. Atomically resume ticket in database
    const result = await dal.resumeTicket(ticketId, actorName);
    const resumedTicket = (result && result.ticket) ? result.ticket : result;
    if (!resumedTicket) {
      return res.status(400).json({ error: 'Ticket not found or not in hold status' });
    }

    invalidateQueueStatsCache();
    const targetDeptId = resumedTicket.departmentId || resumedTicket.department_id || resumedTicket.department?.id || ticketDeptId;
    const waitingCount = await dal.getWaitingCount(targetDeptId);

    const io = req.app.get('io');
    if (io) {
      io.emit('ticket-resumed', { ticket: resumedTicket });
      io.emit('ticket-generated', resumedTicket);
      io.emit('queue-count-updated', {
        departmentId: targetDeptId.toString(),
        waitingCount,
        timestamp: new Date().toISOString()
      });
      io.emit('queue-updated', { departmentId: targetDeptId.toString(), queueStatus: 'active' });
    }

    console.log(`▶️ Ticket ${resumedTicket.ticketNumber} resumed back to waiting queue (Queue: ${waitingCount})`);

    res.json({
      success: true,
      ticket: resumedTicket,
      waitingCount,
      message: `Ticket ${resumedTicket.ticketNumber} resumed back to waiting queue`
    });
  } catch (error) {
    console.error('❌ Error resuming ticket:', error);
    if (error.message && (error.message.includes('not in hold state') || error.message.includes('not found or not in hold'))) {
      return res.status(400).json({ error: 'Ticket not found or not in hold status' });
    }
    return handleRouteError(res, error, 'Failed to resume ticket');
  }
});

// GET /api/tickets - Get all tickets with filter
router.get('/', async (req, res) => {
  try {
    const { status, department, limit = 50 } = req.query;
    const filter = {};
    if (status) filter.status = status;
    if (department) filter.departmentId = department;

    const tickets = await dal.getTickets(filter, { limit });
    res.json(tickets);
  } catch (error) {
    console.error('Error fetching tickets:', error);
    return handleRouteError(res, error, 'Error fetching tickets');
  }
});

module.exports = router;