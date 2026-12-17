const express = require('express');
const router = express.Router();
const os = require('os');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const dal = require('../config/dal');
const credentialVault = require('../utils/credentialVault');
const { authenticateToken, optionalAuth, requireAdmin, requireRole, requireCounterAccess, getUserAssignedCounterId, userCanAccessCounter } = require('../middleware/auth');
const { counterActionLock, releaseCounterActionLock } = require('../middleware/actionLock');
const {
  checkCounterCooldownMiddleware,
  setCounterCooldown,
  attachCounterCooldown,
  getCounterCooldownRemaining,
  tryReserveCounterCall,
  releaseCounterCallReservation,
  RECALL_COOLDOWN_DURATION_MS,
} = require('../utils/counterCooldown');
const {
  scheduleDeferredAutoCall,
  cancelDeferredAutoCall
} = require('../utils/deferredAutoCall');
const { emitPublicCounterUpdated, formatPublicDisplayCounter } = require('../utils/counterDisplayPayload');
const { canonicalDisplayTheme } = require('../utils/displayThemes');
const { getPrimaryServerIp } = require('../utils/networkInfo');
const { requestCloudSync } = require('../utils/requestCloudSync');

function kickTicketStatusSync(reason) {
  try {
    requestCloudSync(reason || 'ticket_status_change');
  } catch (_) {}
}

/** In-memory recall diagnostics (no PII) — capped */
const recallDiagnostics = [];
const MAX_RECALL_DIAGNOSTICS = 200;

function recordRecallDiagnostic(entry) {
  try {
    recallDiagnostics.push({
      ...entry,
      recordedAt: new Date().toISOString(),
    });
    if (recallDiagnostics.length > MAX_RECALL_DIAGNOSTICS) {
      recallDiagnostics.splice(0, recallDiagnostics.length - MAX_RECALL_DIAGNOSTICS);
    }
  } catch (_) {}
}

router.get('/diagnostics/recall', authenticateToken, requireAdmin, (req, res) => {
  const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
  res.json({
    success: true,
    count: recallDiagnostics.length,
    diagnostics: recallDiagnostics.slice(-limit),
  });
});

function buildDirectLink(req, counter) {
  const ip = getPrimaryServerIp(req);
  const port = process.env.PORT || 5000;
  return `http://${ip}:${port}/#/counter/${counter.id || counter._id}`;
}

function buildDeviceLink(req, counter) {
  const ip = getPrimaryServerIp(req);
  const port = process.env.PORT || 5000;
  return `http://${ip}:${port}/#/counter/select?counter=${counter.id || counter._id}`;
}

function getOperatorLoginToken(counter) {
  if (!counter) return null;
  return counter.operatorLoginToken || counter.operator_login_token || null;
}

/**
 * Dedicated operator login URL uses an opaque link id (not the counter UUID).
 * Origin is derived from the configured/detected server address — IP changes
 * may require redistributing the address portion; the opaque id itself persists.
 * The link identifies the counter only; credentials are still required to authenticate.
 */
function buildLoginUrl(req, counter) {
  const ip = getPrimaryServerIp(req);
  const port = process.env.PORT || 5000;
  const token = getOperatorLoginToken(counter);
  if (token) {
    return `http://${ip}:${port}/#/login/counter?t=${encodeURIComponent(token)}`;
  }
  // Never fall back to embedding the counter UUID (that would bypass link reset).
  return `http://${ip}:${port}/#/login/counter`;
}

/** Lazily ensure a counter has an opaque operator-login token (additive safety net). */
async function ensureOperatorLoginToken(counter) {
  if (!counter) return counter;
  if (getOperatorLoginToken(counter)) return counter;
  const id = counter.id || counter._id;
  if (!id || typeof dal.resetOperatorLoginToken !== 'function') return counter;
  try {
    return await dal.resetOperatorLoginToken(id);
  } catch (err) {
    console.warn(`⚠️ Could not ensure operator login token for counter ${id}:`, err.message);
    return counter;
  }
}

/** Patient-facing counter monitor (no credentials, no audio, UUID-keyed). */
function buildPatientScreenLink(req, counter) {
  const ip = getPrimaryServerIp(req);
  const port = process.env.PORT || 5000;
  const id = counter.id || counter._id;
  return `http://${ip}:${port}/#/waiting/counter/${id}`;
}

function formatCounterResponse(counter, req) {
  if (!counter) return null;
  const c = { ...counter };
  c._id = c.id;
  c.counterCode = c.counterCode || `C-${(c.counterNumber || 1).toString().padStart(2, '0')}`;
  c.directLink = buildDirectLink(req, c);
  c.deviceLink = buildDeviceLink(req, c);
  c.operatorUrl = c.directLink;
  c.loginUrl = buildLoginUrl(req, c);
  c.operatorLoginLink = c.loginUrl;
  c.operatorLoginToken = getOperatorLoginToken(c);
  c.patientScreenLink = buildPatientScreenLink(req, c);
  c.counterScreenLink = c.patientScreenLink;
  c.colorTheme = canonicalDisplayTheme(
    c.colorTheme || c.waitingScreenSettings?.colorTheme || c.waiting_screen_settings?.colorTheme
  );
  // Never expose password hash or encrypted envelopes in API responses
  delete c.password;
  delete c.encrypted_password;
  delete c.encryptedPassword;
  if (c.user && typeof c.user === 'object') {
    const u = { ...c.user };
    delete u.password;
    delete u.encrypted_password;
    delete u.encryptedPassword;
    c.user = u;
  }
  c.hasOperatorAccount = Boolean(
    c.hasOperatorAccount !== undefined
      ? c.hasOperatorAccount
      : (c.user && (c.user.id || c.user._id))
  );
  c.operatorMissing = !c.hasOperatorAccount;
  attachCounterCooldown(c);
  return c;
}

const STAFF_ROLES = new Set(['admin', 'operator', 'counter', 'reception']);

/**
 * Public display payload for unauthenticated counter-screen clients.
 * Exposes only what an applicant monitor needs — no credentials, users, or admin fields.
 */
function formatPublicDisplayCounterResponse(counter, req) {
  const id = counter && (counter.id || counter._id);
  return formatPublicDisplayCounter(counter, {
    patientScreenLink: id ? buildPatientScreenLink(req, { id }) : null
  });
}

function broadcastCounterUpdated(io, counter, req) {
  if (!io || !counter) return;
  emitPublicCounterUpdated(io, counter, {
    patientScreenLink: buildPatientScreenLink(req, { id: counter.id || counter._id })
  });
}

function isStaffRequest(req) {
  return Boolean(req.user && STAFF_ROLES.has(String(req.user.role || '').toLowerCase()));
}

/**
 * Generate a cryptographically secure password.
 * Format: 16 chars from base64url (letters, digits, -, _)
 */
function generateSecurePassword() {
  return crypto.randomBytes(12).toString('base64url');
}

function isDatabaseUnavailableError(error) {
  if (!error) return false;
  if (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE') return true;
  const msg = (error.message || '').toLowerCase();
  const code = error.code;
  return (
    code === '57P01' ||
    code === '57P02' ||
    code === '57P03' ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    msg.includes('database unavailable') ||
    msg.includes('connection terminated') ||
    msg.includes('terminating connection') ||
    msg.includes('client was closed') ||
    msg.includes('unexpected postmaster exit') ||
    msg.includes('not connected') ||
    msg.includes('cannot connect')
  );
}

function handleRouteError(res, error, defaultMessage = 'Internal server error') {
  if (isDatabaseUnavailableError(error)) {
    return res.status(503).json({
      success: false,
      error: 'Database temporarily unavailable',
      message: 'Temporarily unavailable',
      code: 'SERVICE_UNAVAILABLE'
    });
  }
  return res.status(error && error.status ? error.status : 500).json({
    success: false,
    error: (error && error.message) || defaultMessage,
    message: (error && error.message) || defaultMessage,
    details: error && error.details ? error.details : (error && error.message)
  });
}

// ============================================
// READ ROUTES (no admin auth required — counters
// are read by counter clients too)
// ============================================

function scopeCountersForRequester(req, counters) {
  const list = Array.isArray(counters) ? counters : [];
  // Unauthenticated: display-safe public payloads only (no usernames / operator links)
  if (!req.user) {
    return list.map(c => formatPublicDisplayCounterResponse(c, req));
  }
  if (String(req.user.role || '').toLowerCase() === 'admin') {
    return list.map(c => formatCounterResponse(c, req));
  }
  const assigned = getUserAssignedCounterId(req.user);
  // Assigned counter/operator/reception: only their own counter with staff payload
  if (assigned) {
    return list
      .filter(c => String(c.id || c._id) === String(assigned))
      .map(c => formatCounterResponse(c, req));
  }
  // Other authenticated staff without a counter assignment: public-safe list only
  return list.map(c => formatPublicDisplayCounterResponse(c, req));
}

/**
 * Public resolve of an opaque operator-login link.
 * Returns counter identity only — never issues a session and never exposes credentials.
 */
router.get('/operator-login/:token', async (req, res) => {
  try {
    const token = String(req.params.token || '').trim();
    if (!token || token.length < 16) {
      return res.status(404).json({
        success: false,
        code: 'COUNTER_LOGIN_UNAVAILABLE',
        message: 'This counter login link is unavailable.'
      });
    }

    const counter = await dal.getCounterByOperatorLoginToken(token);
    if (!counter || counter.isDeleted) {
      return res.status(404).json({
        success: false,
        code: 'COUNTER_LOGIN_UNAVAILABLE',
        message: 'This counter login link is unavailable or has been reset.'
      });
    }

    if (counter.enabled === false || counter.status === 'disabled') {
      return res.status(403).json({
        success: false,
        code: 'COUNTER_LOGIN_UNAVAILABLE',
        message: 'This counter is currently disabled. Login is unavailable.'
      });
    }

    const id = counter.id || counter._id;
    return res.json({
      success: true,
      counter: {
        id,
        _id: id,
        name: counter.name || `Counter ${counter.counterNumber}`,
        counterNumber: counter.counterNumber,
        counterCode: `C-${String(counter.counterNumber || 1).padStart(2, '0')}`,
        departmentName: counter.department?.name || null,
        enabled: true
      },
      loginPath: `/login/counter?t=${encodeURIComponent(token)}`
    });
  } catch (error) {
    console.error('❌ Error resolving operator login link:', error);
    return res.status(500).json({
      success: false,
      code: 'COUNTER_LOGIN_UNAVAILABLE',
      message: 'This counter login link is unavailable.'
    });
  }
});

// GET /api/counters - Get all non-deleted counters
router.get('/', optionalAuth, async (req, res) => {
  try {
    const { department, status, enabled } = req.query;
    const filter = {};
    if (department) filter.departmentId = department;
    if (status) filter.status = status;
    if (enabled !== undefined) filter.enabled = enabled === 'true';

    const counters = await dal.getCounters(filter);
    res.json(scopeCountersForRequester(req, counters));
  } catch (error) {
    console.error('❌ Error fetching counters:', error);
    return handleRouteError(res, error, 'Failed to fetch counters');
  }
});

// GET /api/counters/active - Get all active counters
router.get('/active', optionalAuth, async (req, res) => {
  try {
    const counters = await dal.getCounters({
      status: ['active', 'busy', 'serving'],
      enabled: true
    });
    res.json(scopeCountersForRequester(req, counters));
  } catch (error) {
    console.error('❌ Error fetching active counters:', error);
    return handleRouteError(res, error, 'Failed to fetch active counters');
  }
});

// GET /api/counters/department/:departmentId - Get counters by department
router.get('/department/:departmentId', optionalAuth, async (req, res) => {
  try {
    const counters = await dal.getCounters({ departmentId: req.params.departmentId });
    res.json(scopeCountersForRequester(req, counters));
  } catch (error) {
    console.error('❌ Error fetching department counters:', error);
    return handleRouteError(res, error, 'Failed to fetch department counters');
  }
});

// GET /api/counters/user/:userId - Get counter by associated user (self or admin only)
router.get('/user/:userId', authenticateToken, async (req, res) => {
  try {
    const requesterRole = String(req.user?.role || '').toLowerCase();
    const isSelf = String(req.user?.id || req.user?._id) === String(req.params.userId);
    if (requesterRole !== 'admin' && !isSelf) {
      return res.status(403).json({
        success: false,
        code: 'INSUFFICIENT_PERMISSIONS',
        error: 'Access denied. You are not authorized to look up another user\'s counter.'
      });
    }

    const user = await dal.getUserById(req.params.userId);
    if (!user || !user.counter_id) {
      return res.status(404).json({ error: 'Counter not found for user' });
    }

    const counter = await dal.getCounterById(user.counter_id);
    if (!counter) {
      return res.status(404).json({ error: 'Counter not found' });
    }

    if (!userCanAccessCounter(req.user, counter.id || counter._id)) {
      return res.status(403).json({
        success: false,
        code: 'INSUFFICIENT_PERMISSIONS',
        error: 'Access denied. You are not authorized to access this counter.'
      });
    }

    res.json(formatCounterResponse(counter, req));
  } catch (error) {
    console.error('❌ Error fetching user counter:', error);
    res.status(500).json({ error: 'Failed to fetch counter for user', details: error.message });
  }
});

// GET /api/counters/:id - Public display-safe by default; full payload only for authorized staff
router.get('/:id', optionalAuth, async (req, res) => {
  try {
    let counter = await dal.getCounterById(req.params.id);
    if (!counter || counter.isDeleted) {
      return res.status(404).json({ error: 'Counter not found' });
    }

    // Admin / own-counter staff get operational payload; everyone else gets display-safe public data
    if (req.user && userCanAccessCounter(req.user, counter.id || counter._id)) {
      counter = await ensureOperatorLoginToken(counter);
      return res.json(formatCounterResponse(counter, req));
    }

    // Authenticated staff requesting another counter: deny operational read (do not leak staff fields)
    if (isStaffRequest(req) && !userCanAccessCounter(req.user, counter.id || counter._id)) {
      return res.status(403).json({
        success: false,
        code: 'INSUFFICIENT_PERMISSIONS',
        error: 'Access denied. You are not authorized to access this counter.'
      });
    }

    return res.json(formatPublicDisplayCounterResponse(counter, req));
  } catch (error) {
    console.error('❌ Error fetching counter:', error);
    res.status(500).json({ error: 'Failed to fetch counter', details: error.message });
  }
});

// GET /api/counters/:id/stats - Operational stats for authorized staff; display-safe summary for public
router.get('/:id/stats', optionalAuth, async (req, res) => {
  try {
    const counter = await dal.getCounterById(req.params.id);
    if (!counter || counter.isDeleted) {
      return res.status(404).json({ error: 'Counter not found' });
    }

    // Authenticated staff without assignment to this counter cannot read operational stats
    if (isStaffRequest(req) && !userCanAccessCounter(req.user, counter.id || counter._id)) {
      return res.status(403).json({
        success: false,
        code: 'INSUFFICIENT_PERMISSIONS',
        error: 'Access denied. You are not authorized to access this counter.'
      });
    }

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const todayTicketsCount = await dal.countTickets({
      assigned_counter_id: counter.id,
      status: 'completed',
      served_at_gte: todayStart.toISOString()
    });

    const canSeeOperational = Boolean(req.user && userCanAccessCounter(req.user, counter.id || counter._id));
    const publicSafe = {
      counterId: counter.id,
      counterNumber: counter.counterNumber,
      ticketsServedToday: todayTicketsCount,
      currentStatus: counter.status,
      enabled: counter.enabled !== false
    };

    if (!canSeeOperational) {
      // Unauthenticated displays: summary only (no avg service / lastActivity detail)
      if (!req.user) {
        return res.json(publicSafe);
      }
      return res.status(403).json({
        success: false,
        code: 'INSUFFICIENT_PERMISSIONS',
        error: 'Access denied. You are not authorized to access this counter.'
      });
    }

    const completedTickets = await dal.getTickets({
      assignedCounterId: counter.id,
      status: 'completed'
    }, { limit: 100 });

    let totalServiceTime = 0;
    let validCount = 0;

    for (const t of completedTickets) {
      const endServ = t.completedAt || t.servedAt;
      let startServ = t.servedAt || t.calledAt;
      if (t.servedAt && endServ && new Date(t.servedAt).getTime() >= new Date(endServ).getTime() && t.calledAt) {
        startServ = t.calledAt;
      }
      if (startServ && endServ) {
        const diffMs = new Date(endServ).getTime() - new Date(startServ).getTime();
        if (Number.isFinite(diffMs) && diffMs >= 0) {
          totalServiceTime += diffMs / (1000 * 60);
          validCount++;
        }
      }
    }

    const avgServiceTime = validCount > 0 ? totalServiceTime / validCount : 0;

    res.json({
      ...publicSafe,
      avgServiceTime: avgServiceTime,
      lastActivity: counter.lastActivity
    });

  } catch (error) {
    console.error('❌ Error fetching counter stats:', error);
    res.status(500).json({ error: 'Failed to fetch counter statistics', details: error.message });
  }
});

// ============================================
// COUNTER OPERATION ROUTES (auth + counter access)
// ============================================

// POST /api/counters/:id/call-next - Concurrency-safe atomic ticket claim
router.post('/:id/call-next', authenticateToken, requireCounterAccess, checkCounterCooldownMiddleware, counterActionLock('call-next'), async (req, res) => {
  const counterId = req.params.id;
  try {
    cancelDeferredAutoCall(counterId, 'manual_call_next');
    const { departmentId, requestId: bodyRequestId } = req.body;
    const requestId = bodyRequestId || req.headers['x-request-id'] || req.headers['idempotency-key'];
    const actorName = req.user?.username || 'system';

    const counter = await dal.getCounterById(counterId);
    if (!counter) {
      return res.status(404).json({ error: 'Counter not found' });
    }

    // Idempotent retry guard: if client retransmits with the same requestId and counter already has active ticket from it
    if (requestId && counter.settings?.lastCallRequestId === requestId && (counter.current_ticket_id || counter.currentTicketId)) {
      const currentTicket = await dal.getTicketById(counter.current_ticket_id || counter.currentTicketId);
      if (currentTicket && (currentTicket.status === 'called' || currentTicket.status === 'serving')) {
        const formattedCounter = formatCounterResponse(counter, req);
        const resolvedDeptId = currentTicket.department_id || currentTicket.departmentId || departmentId;
        const waitingCount = await dal.getWaitingCount(resolvedDeptId);
        return res.json({
          success: true,
          ticket: currentTicket,
          counter: formattedCounter,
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

    // Concurrency-safe atomic claim using PostgreSQL fn_call_next_ticket (SELECT ... FOR UPDATE SKIP LOCKED)
    const result = await dal.callNextTicket(counterId, targetDeptId, actorName, requestId, 8000, { req });

    if (result && result.idempotent) {
      kickTicketStatusSync('ticket_called_idempotent');
      const formattedCounter = formatCounterResponse(result.counter, req);
      return res.json({
        success: true,
        ticket: result.ticket,
        counter: formattedCounter,
        queueCount: result.waitingCount,
        idempotent: true,
        message: `Ticket ${result.ticket?.ticketNumber || result.ticket?.ticket_number} called successfully`
      });
    }

    if (!result || !result.ticket) {
      const updatedCounter = result?.counter || counter;
      const formattedCounter = formatCounterResponse(updatedCounter, req);
      const io = req.app.get('io');
      if (io && (counter.current_ticket_id || counter.currentTicketId)) {
        const completedTicketId = counter.current_ticket_id || counter.currentTicketId;
        io.emit('token-completed', { ticket: { id: completedTicketId, department_id: targetDeptId }, counter: formattedCounter });
        broadcastCounterUpdated(io, formattedCounter, req);
        io.to(`counter-${counterId}`).emit('counter-ticket-called', {
          ticket: null,
          counter: formattedCounter,
          queueCount: 0
        });
        kickTicketStatusSync('ticket_completed_on_empty_queue');
      }
      return res.status(200).json({
        success: true,
        code: 'QUEUE_EMPTY',
        message: 'No applicants are waiting in this department.',
        ticket: null,
        counter: formattedCounter,
        waitingCount: 0
      });
    }

    kickTicketStatusSync('ticket_called');

    const { ticket, counter: updatedCounter, waitingCount } = result;
    const cooldown = await setCounterCooldown(counterId, 8000, dal, req.app.get('io'), result?.callCooldownUntil);
    const formattedCounter = formatCounterResponse(updatedCounter, req);
    const resolvedDeptId = ticket.department_id || ticket.departmentId || ticket.department?.id || targetDeptId;
    const departmentName = updatedCounter?.department?.name || ticket.department?.name;

    if (requestId && updatedCounter && !result?.callCooldownUntil) {
      const mergedSettings = { ...(updatedCounter.settings || counter.settings || {}), lastCallRequestId: requestId };
      await dal.updateCounter(counterId, { settings: mergedSettings }).catch(err => {
        console.warn('⚠️ Failed to persist lastCallRequestId to counter settings:', err.message);
      });
      if (formattedCounter) formattedCounter.settings = mergedSettings;
    }

    // Declared outside the socket block so voice playback uses the same id.
    // A block-scoped const here previously threw ReferenceError and dropped the call announcement.
    const callCount = ticket.call_count || ticket.callCount || 1;
    const attentionEventId = `${ticket.id || ticket._id || ticket.ticketNumber}-call-${callCount}-${Date.now()}`;

    // Real-time Socket.IO broadcasts
    const io = req.app.get('io');
    if (io) {
      const publicCounter = formatPublicDisplayCounterResponse(updatedCounter || formattedCounter, req);
      const publicTicket = {
        id: ticket.id || ticket._id,
        _id: ticket.id || ticket._id,
        ticketNumber: ticket.ticketNumber || ticket.ticket_number,
        status: ticket.status,
        calledAt: ticket.calledAt || ticket.called_at,
        isRecall: false,
        call_count: callCount,
        callCount
      };
      const publicCallPayload = {
        ticket: publicTicket,
        counter: publicCounter,
        isRecall: false,
        attentionEventId,
        announcementId: attentionEventId,
        eventId: attentionEventId,
        contract: 'announcement',
      };
      io.emit('token-called', publicCallPayload);
      io.emit('ticket-called', publicCallPayload);

      if (targetDeptId) {
        io.emit('queue-count-updated', {
          departmentId: targetDeptId.toString(),
          departmentName: departmentName,
          waitingCount: waitingCount,
          timestamp: new Date().toISOString()
        });
      }

      broadcastCounterUpdated(io, updatedCounter || formattedCounter, req);

      io.to(`counter-${counterId}`).emit('counter-ticket-called', {
        ticket,
        counter: formattedCounter,
        isRecall: false,
        attentionEventId,
        announcementId: attentionEventId,
        queueCount: waitingCount
      });
    }

    // Trigger voice announcement immediately after commit (call remains valid if emit/play fails)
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
          updatedCounter?.counterNumber || formattedCounter.counterNumber,
          false,
          {
            announcementId: attentionEventId,
            departmentId: resolvedDeptId,
            departmentName: departmentName,
            counterId: counterId,
            language: req.body?.language || null
          }
        );
        voiceDelivery = {
          callValid: true,
          // "Delivered" here means accepted into the emit pipeline — not confirmed hall playback.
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
        console.error('❌ Error triggering voice announcement:', err);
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

    console.log(`📢 Ticket ${ticket.ticketNumber} called at Counter ${formattedCounter.counterNumber} (Queue: ${waitingCount})`);

    const voiceOk = Boolean(voiceDelivery.queued || voiceDelivery.announcementAccepted);
    res.json({
      success: true,
      ticket,
      counter: formattedCounter,
      queueCount: waitingCount,
      voiceDelivery,
      callCooldownUntil: cooldown.cooldownUntil,
      cooldownRemainingMs: cooldown.remainingMs,
      message: voiceOk
        ? `Ticket ${ticket.ticketNumber} called successfully`
        : `Ticket ${ticket.ticketNumber} called successfully (voice announcement not delivered: ${voiceDelivery.reason || 'unknown'})`
    });

  } catch (error) {
    console.error('❌ Error calling next ticket:', error.message);
    if (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE') {
      return res.status(503).json({
        success: false,
        error: error.message || 'Database unavailable: local database is not connected',
        code: 'SERVICE_UNAVAILABLE'
      });
    }
    const msg = error.message || '';
    if (msg.includes('Counter not found')) {
      return res.status(404).json({ error: 'Counter not found' });
    }
    if (msg.includes('disabled')) {
      return res.status(400).json({ error: 'Counter is currently disabled' });
    }
    if (msg.includes('not active')) {
      return res.status(400).json({ error: 'Counter is not active' });
    }
    res.status(500).json({
      error: error.message || 'Failed to call next ticket'
    });
  } finally {
    releaseCounterCallReservation(counterId);
  }
});

// POST /api/counters/:id/serve - Start serving current active called ticket
router.post('/:id/serve', authenticateToken, requireCounterAccess, counterActionLock('serve'), async (req, res) => {
  try {
    const counterId = req.params.id;
    const actorName = req.user?.username || 'system';

    const result = await dal.serveTicket(counterId, actorName);
    if (!result || !result.ticket) {
      return res.status(400).json({ error: 'Ticket is not in a serviceable state' });
    }

    const { ticket, counter: updatedCounter, waitingCount } = result;
    const formattedCounter = formatCounterResponse(updatedCounter, req);

    const io = req.app.get('io');
    if (io) {
      io.emit('token-serving', {
        ticket,
        counter: formattedCounter
      });

      broadcastCounterUpdated(io, formattedCounter, req);

      io.to(`counter-${counterId}`).emit('counter-ticket-serving', {
        ticket,
        counter: formattedCounter,
        queueCount: waitingCount
      });
    }

    console.log(`🩺 Ticket ${ticket.ticketNumber} is now SERVING at Counter ${formattedCounter.counterNumber}`);

    res.json({
      success: true,
      ticket,
      counter: formattedCounter,
      queueCount: waitingCount,
      message: `Ticket ${ticket.ticketNumber} is now being served`
    });

  } catch (error) {
    console.error('❌ Error serving ticket:', error.message);
    if (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE') {
      return res.status(503).json({
        success: false,
        error: error.message || 'Database unavailable: local database is not connected',
        code: 'SERVICE_UNAVAILABLE'
      });
    }
    const msg = error.message || '';
    if (msg.includes('Counter not found')) {
      return res.status(404).json({ error: 'Counter not found' });
    }
    if (msg.includes('No active ticket')) {
      return res.status(400).json({ error: 'No active ticket to serve' });
    }
    if (msg.includes('serviceable state')) {
      return res.status(400).json({ error: 'Ticket is not in a serviceable state' });
    }
    res.status(500).json({
      error: error.message || 'Failed to serve ticket'
    });
  }
});

// POST /api/counters/:id/complete - Complete current active ticket
router.post('/:id/complete', authenticateToken, requireCounterAccess, counterActionLock('complete'), async (req, res) => {
  try {
    const counterId = req.params.id;
    const actorName = req.user?.username || 'system';

    const result = await dal.completeTicket(counterId, actorName);
    if (!result || !result.ticket) {
      return res.status(400).json({ error: 'Ticket is not in a completable state' });
    }
    kickTicketStatusSync('ticket_completed');

    const { ticket, counter: updatedCounter, waitingCount } = result;
    let formattedCounter = formatCounterResponse(updatedCounter, req);
    const targetDeptId = ticket.department_id || ticket.departmentId || ticket.department?.id;
    const departmentName = updatedCounter?.department?.name || ticket.department?.name;
    let finalWaitingCount = waitingCount;

    const io = req.app.get('io');
    if (io) {
      if (targetDeptId) {
        io.emit('queue-count-updated', {
          departmentId: targetDeptId.toString(),
          departmentName: departmentName,
          waitingCount: waitingCount,
          timestamp: new Date().toISOString()
        });
      }

      io.emit('token-completed', {
        ticket,
        counter: formattedCounter
      });

      broadcastCounterUpdated(io, formattedCounter, req);

      io.to(`counter-${counterId}`).emit('counter-ticket-completed', {
        ticket,
        counter: formattedCounter,
        queueCount: waitingCount
      });
    }

    console.log(`✅ Ticket ${ticket.ticketNumber} completed at Counter ${formattedCounter.counterNumber} (Queue: ${waitingCount})`);

    // Completion is manual-only for every department and counter.
    cancelDeferredAutoCall(counterId, 'manual_only_completion');
    const autoCalled = false, autoCallDeferred = false;
    const autoCallDeferredRemainingMs = 0, nextTicket = null, autoCallCooldown = null;

    releaseCounterActionLock(counterId, 'call-next');

    res.json({
      success: true,
      ticket,
      counter: formattedCounter,
      queueCount: finalWaitingCount,
      autoCalled,
      autoCallDeferred: Boolean(autoCallDeferred),
      autoCallDeferredRemainingMs: autoCallDeferredRemainingMs || 0,
      nextTicket,
      ...(autoCallCooldown ? {
        callCooldownUntil: autoCallCooldown.cooldownUntil,
        cooldownRemainingMs: autoCallCooldown.remainingMs
      } : (autoCallDeferred ? {
        callCooldownUntil: Date.now() + autoCallDeferredRemainingMs,
        cooldownRemainingMs: autoCallDeferredRemainingMs
      } : {})),
      message: autoCalled && nextTicket
        ? `Ticket ${ticket.ticketNumber} completed; auto-called ${nextTicket.ticketNumber || nextTicket.ticket_number}`
        : (autoCallDeferred
          ? `Ticket ${ticket.ticketNumber} completed; next ticket will be auto-called once cooldown ends in ${Math.ceil(autoCallDeferredRemainingMs / 1000)}s`
          : `Ticket ${ticket.ticketNumber} completed successfully`)
    });

  } catch (error) {
    console.error('❌ Error completing ticket:', error.message);
    if (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE') {
      return res.status(503).json({
        success: false,
        error: error.message || 'Database unavailable: local database is not connected',
        code: 'SERVICE_UNAVAILABLE'
      });
    }
    const msg = error.message || '';
    if (msg.includes('Counter not found')) {
      return res.status(404).json({ error: 'Counter not found' });
    }
    if (msg.includes('No active ticket')) {
      return res.status(400).json({ error: 'No active ticket to complete' });
    }
    if (msg.includes('completable state')) {
      return res.status(400).json({ error: 'Ticket is not in a completable state' });
    }
    res.status(500).json({
      error: error.message || 'Failed to complete ticket'
    });
  }
});

// POST /api/counters/:id/recall - Recall THIS counter's current eligible ticket only
router.post('/:id/recall', authenticateToken, requireCounterAccess, checkCounterCooldownMiddleware, counterActionLock('recall'), async (req, res) => {
  const counterId = req.params.id;
  const requestStartedAt = Date.now();
  const actorName = req.user?.username || 'system';
  const requestId = req.body?.requestId || req.headers['x-request-id'] || req.headers['idempotency-key'] || null;
  let dbCompletedAt = null;
  let socketEmittedAt = null;
  let voiceQueuedAt = null;

  try {
    cancelDeferredAutoCall(counterId, 'manual_recall');

    // Authoritative ticket comes from counters.current_ticket_id inside fn_recall_ticket —
    // never from client body / React state.
    const result = await dal.recallTicket(
      counterId,
      actorName,
      requestId,
      RECALL_COOLDOWN_DURATION_MS
    );
    dbCompletedAt = Date.now();

    if (!result || !result.ticket) {
      recordRecallDiagnostic({
        requestId,
        counterId,
        success: false,
        reason: 'no_active_ticket',
        requestStartedAt,
        dbCompletedAt,
        apiMs: Date.now() - requestStartedAt,
      });
      return res.status(404).json({
        success: false,
        error: 'No active ticket to recall on this counter',
        code: 'NO_ACTIVE_TICKET',
      });
    }
    kickTicketStatusSync('ticket_recalled');

    const { ticket, counter: updatedCounter, idempotentReplay } = result;
    const cooldown = await setCounterCooldown(
      counterId,
      RECALL_COOLDOWN_DURATION_MS,
      dal,
      req.app.get('io'),
      result?.callCooldownUntil
    );
    const formattedCounter = formatCounterResponse(updatedCounter, req);

    const ticketId = ticket.id || ticket._id;
    const ticketNumber = String(ticket.ticketNumber || ticket.ticket_number || '').trim().toUpperCase();
    const prefixMatch = ticketNumber.match(/^([A-Z]+)/);
    const ticketPrefix = prefixMatch ? prefixMatch[1] : null;
    const callCount = ticket.call_count || ticket.callCount || 1;
    const resolvedDeptId =
      ticket.department_id ||
      ticket.departmentId ||
      ticket.department?.id ||
      updatedCounter?.department_id ||
      formattedCounter?.department_id ||
      null;
    const departmentName =
      updatedCounter?.department?.name ||
      ticket.department?.name ||
      formattedCounter?.department?.name ||
      null;
    const counterNumber = updatedCounter?.counterNumber || formattedCounter.counterNumber;

    // Unique event per successful NEW recall; stable id for idempotent network retries
    const attentionEventId = idempotentReplay
      ? `${ticketId}-recall-${callCount}-idempotent-${String(requestId || 'none')}`
      : `${ticketId}-recall-${callCount}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const eventTimestamp = new Date().toISOString();

    const immutableSnapshot = {
      eventId: attentionEventId,
      announcementId: attentionEventId,
      attentionEventId,
      eventType: 'RECALL',
      isRecall: true,
      ticketId,
      ticketNumber,
      ticketPrefix,
      departmentId: resolvedDeptId,
      departmentName,
      counterId,
      counterNumber,
      callCount,
      timestamp: eventTimestamp,
      requestId: requestId || null,
      idempotentReplay: Boolean(idempotentReplay),
    };

    const io = req.app.get('io');
    if (io) {
      const publicCounter = formatPublicDisplayCounterResponse(updatedCounter || formattedCounter, req);
      const publicTicket = {
        id: ticketId,
        _id: ticketId,
        ticketNumber,
        ticketPrefix,
        status: ticket.status,
        calledAt: ticket.calledAt || ticket.called_at,
        isRecall: true,
        call_count: callCount,
        callCount,
        departmentId: resolvedDeptId,
        department_id: resolvedDeptId,
      };
      const publicRecallPayload = {
        ...immutableSnapshot,
        ticket: publicTicket,
        counter: publicCounter,
        contract: 'announcement',
      };
      io.emit('token-recalled', publicRecallPayload);
      io.emit('ticket-recalled', publicRecallPayload);
      io.to(`counter-${counterId}`).emit('counter-ticket-recalled', {
        ...immutableSnapshot,
        ticket: { ...ticket, ticketNumber, ticketPrefix, isRecall: true },
        counter: formattedCounter,
      });
      // Keep waiting displays / other counters in sync (parity with call-next)
      broadcastCounterUpdated(io, updatedCounter || formattedCounter, req);
      socketEmittedAt = Date.now();
    }

    let voiceDelivery = {
      callValid: true,
      announcementDelivered: false,
      queued: false,
      reason: 'voice_system_unavailable',
      retryable: false,
    };

    // Idempotent network retries must not enqueue a second hall announcement.
    // Deliberate new Recall (new requestId) always announces again.
    if (idempotentReplay) {
      voiceDelivery = {
        callValid: true,
        announcementDelivered: true,
        queued: false,
        reason: 'idempotent_replay',
        retryable: false,
        skippedDuplicateAnnounce: true,
      };
    } else {
      const centralizedVoiceSystem = req.app.get('centralizedVoiceSystem');
      if (centralizedVoiceSystem && typeof centralizedVoiceSystem.playUrduAnnouncement === 'function') {
        try {
          const voiceResult = await centralizedVoiceSystem.playUrduAnnouncement(
            ticketNumber,
            counterNumber,
            true, // isRecall — exact ticket from DB recall result
            {
              announcementId: attentionEventId,
              departmentId: resolvedDeptId,
              departmentName,
              counterId,
              language: req.body?.language || null,
              ticketId,
              ticketPrefix,
              eventType: 'recall',
            }
          );
          voiceQueuedAt = Date.now();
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
          console.error('❌ Error triggering voice announcement:', err);
          voiceDelivery = {
            callValid: true,
            announcementDelivered: false,
            announcementAccepted: false,
            queued: false,
            reason: 'voice_error',
            retryable: true,
            error: err.message,
          };
        }
      }
    }

    const apiMs = Date.now() - requestStartedAt;
    recordRecallDiagnostic({
      requestId,
      eventId: attentionEventId,
      ticketId,
      ticketNumber,
      ticketPrefix,
      counterId,
      counterNumber,
      departmentId: resolvedDeptId,
      success: true,
      idempotentReplay: Boolean(idempotentReplay),
      requestStartedAt,
      dbCompletedAt,
      recallDbMs: result.recallDbMs != null ? result.recallDbMs : (dbCompletedAt - requestStartedAt),
      socketEmittedAt,
      voiceQueuedAt,
      apiMs,
      voiceDeliveryReason: voiceDelivery.reason || null,
      announcementAccepted: Boolean(voiceDelivery.announcementAccepted || voiceDelivery.queued),
      announcementDelivered: false,
    });

    console.log(
      `🔁 Ticket ${ticketNumber} recalled at Counter ${counterNumber}` +
        (idempotentReplay ? ' (idempotent replay)' : '') +
        ` api=${apiMs}ms`
    );

    const voiceOk = Boolean(voiceDelivery.queued || voiceDelivery.announcementAccepted || voiceDelivery.skippedDuplicateAnnounce);
    res.json({
      success: true,
      voiceDelivery,
      ticket: { ...ticket, ticketNumber, ticketPrefix, isRecall: true },
      counter: formattedCounter,
      event: immutableSnapshot,
      idempotentReplay: Boolean(idempotentReplay),
      callCooldownUntil: cooldown.cooldownUntil,
      cooldownRemainingMs: cooldown.remainingMs,
      timing: {
        apiMs,
        recallDbMs: result.recallDbMs != null ? result.recallDbMs : null,
        socketEmitLagMs: socketEmittedAt && dbCompletedAt ? socketEmittedAt - dbCompletedAt : null,
      },
      message: voiceOk
        ? `Ticket ${ticketNumber} recalled successfully`
        : `Ticket ${ticketNumber} recalled successfully (voice announcement not delivered: ${voiceDelivery.reason || 'unknown'})`,
    });
  } catch (error) {
    console.error('❌ Error recalling ticket:', error.message);
    recordRecallDiagnostic({
      requestId,
      counterId,
      success: false,
      reason: error.message || 'recall_failed',
      requestStartedAt,
      dbCompletedAt,
      apiMs: Date.now() - requestStartedAt,
    });
    if (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE') {
      return res.status(503).json({
        success: false,
        error: error.message || 'Database unavailable',
        code: 'SERVICE_UNAVAILABLE',
      });
    }
    const msg = error.message || '';
    if (msg.includes('No active ticket') || msg.includes('Counter not found') || msg.includes('recallable state')) {
      return res.status(404).json({
        success: false,
        error: 'No active ticket to recall on this counter',
        code: 'NO_ACTIVE_TICKET',
      });
    }
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to recall ticket',
    });
  } finally {
    releaseCounterCallReservation(counterId);
  }
});

// POST /api/counters/:id/skip - Skip current active ticket
router.post('/:id/skip', authenticateToken, requireCounterAccess, counterActionLock('skip'), async (req, res) => {
  try {
    const counterId = req.params.id;
    cancelDeferredAutoCall(counterId, 'manual_skip');
    const actorName = req.user?.username || 'system';

    const result = await dal.skipTicket(counterId, actorName);
    if (!result || !result.ticket) {
      return res.status(400).json({ error: 'Ticket is not in a skippable state' });
    }
    kickTicketStatusSync('ticket_skipped');

    const { ticket, counter: updatedCounter, waitingCount } = result;
    const formattedCounter = formatCounterResponse(updatedCounter, req);
    const targetDeptId = ticket.department_id || ticket.departmentId || ticket.department?.id;
    const departmentName = updatedCounter?.department?.name || ticket.department?.name;

    const io = req.app.get('io');
    if (io) {
      io.emit('token-skipped', { ticket, counter: formattedCounter });
      if (targetDeptId) {
        io.emit('queue-count-updated', {
          departmentId: targetDeptId.toString(),
          departmentName: departmentName,
          waitingCount,
          timestamp: new Date().toISOString()
        });
      }
      broadcastCounterUpdated(io, formattedCounter, req);
      io.to(`counter-${counterId}`).emit('counter-ticket-completed', {
        ticket,
        counter: formattedCounter,
        queueCount: waitingCount
      });
    }

    console.log(`⏭️ Ticket ${ticket.ticketNumber} skipped at Counter ${formattedCounter.counterNumber} (Queue: ${waitingCount})`);

    releaseCounterActionLock(counterId, 'call-next');

    res.json({
      success: true,
      ticket,
      counter: formattedCounter,
      queueCount: waitingCount,
      message: `Ticket ${ticket.ticketNumber} skipped successfully`
    });

  } catch (error) {
    console.error('❌ Error skipping ticket:', error.message);
    if (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE') {
      return res.status(503).json({
        success: false,
        error: error.message || 'Database unavailable: local database is not connected',
        code: 'SERVICE_UNAVAILABLE'
      });
    }
    const msg = error.message || '';
    if (msg.includes('Counter not found')) {
      return res.status(404).json({ error: 'Counter not found' });
    }
    if (msg.includes('No active ticket')) {
      return res.status(400).json({ error: 'No active ticket to skip' });
    }
    if (msg.includes('skippable state')) {
      return res.status(400).json({ error: 'Ticket is not in a skippable state' });
    }
    res.status(500).json({
      error: error.message || 'Failed to skip ticket'
    });
  }
});

// POST /api/counters/:id/cancel - Cancel current active ticket
router.post('/:id/cancel', authenticateToken, requireCounterAccess, counterActionLock('cancel'), async (req, res) => {
  try {
    const counterId = req.params.id;
    cancelDeferredAutoCall(counterId, 'manual_cancel');
    const actorName = req.user?.username || 'system';

    const result = await dal.cancelTicket(counterId, actorName);
    if (!result || !result.ticket) {
      return res.status(400).json({ error: 'Ticket is not in a cancellable state' });
    }
    kickTicketStatusSync('ticket_cancelled');

    const { ticket, counter: updatedCounter, waitingCount } = result;
    const formattedCounter = formatCounterResponse(updatedCounter, req);
    const targetDeptId = ticket.department_id || ticket.departmentId || ticket.department?.id;
    const departmentName = updatedCounter?.department?.name || ticket.department?.name;

    const io = req.app.get('io');
    if (io) {
      io.emit('token-cancelled', { ticket, counter: formattedCounter });
      if (targetDeptId) {
        io.emit('queue-count-updated', {
          departmentId: targetDeptId.toString(),
          departmentName: departmentName,
          waitingCount,
          timestamp: new Date().toISOString()
        });
      }
      broadcastCounterUpdated(io, formattedCounter, req);
      io.to(`counter-${counterId}`).emit('counter-ticket-completed', {
        ticket,
        counter: formattedCounter,
        queueCount: waitingCount
      });
    }

    console.log(`❌ Ticket ${ticket.ticketNumber} cancelled at Counter ${formattedCounter.counterNumber} (Queue: ${waitingCount})`);

    res.json({
      success: true,
      ticket,
      counter: formattedCounter,
      queueCount: waitingCount,
      message: `Ticket ${ticket.ticketNumber} cancelled successfully`
    });

  } catch (error) {
    console.error('❌ Error cancelling ticket:', error.message);
    if (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE') {
      return res.status(503).json({
        success: false,
        error: error.message || 'Database unavailable: local database is not connected',
        code: 'SERVICE_UNAVAILABLE'
      });
    }
    const msg = error.message || '';
    if (msg.includes('Counter not found')) {
      return res.status(404).json({ error: 'Counter not found' });
    }
    if (msg.includes('No active ticket')) {
      return res.status(400).json({ error: 'No active ticket to cancel' });
    }
    if (msg.includes('cancellable state')) {
      return res.status(400).json({ error: 'Ticket is not in a cancellable state' });
    }
    res.status(500).json({
      error: error.message || 'Failed to cancel ticket'
    });
  }
});

// POST /api/counters/:id/hold - Hold current active ticket
router.post('/:id/hold', authenticateToken, requireCounterAccess, counterActionLock('hold'), async (req, res) => {
  try {
    const counterId = req.params.id;
    cancelDeferredAutoCall(counterId, 'manual_hold');
    const actorName = req.user?.username || 'system';

    const result = await dal.holdTicket(counterId, actorName);
    if (!result || !result.ticket) {
      return res.status(400).json({ error: 'Ticket is not in a holdable state' });
    }
    kickTicketStatusSync('ticket_held');

    const { ticket, counter: updatedCounter, waitingCount } = result;
    const formattedCounter = formatCounterResponse(updatedCounter, req);
    const targetDeptId = ticket.department_id || ticket.departmentId || ticket.department?.id;
    const departmentName = updatedCounter?.department?.name || ticket.department?.name;

    const io = req.app.get('io');
    if (io) {
      io.emit('token-held', { ticket, counter: formattedCounter });
      if (targetDeptId) {
        io.emit('queue-count-updated', {
          departmentId: targetDeptId.toString(),
          departmentName: departmentName,
          waitingCount,
          timestamp: new Date().toISOString()
        });
      }
      broadcastCounterUpdated(io, formattedCounter, req);
      io.to(`counter-${counterId}`).emit('counter-ticket-completed', {
        ticket,
        counter: formattedCounter,
        queueCount: waitingCount
      });
    }

    console.log(`⏸️ Ticket ${ticket.ticketNumber} placed on hold from Counter ${formattedCounter.counterNumber}`);

    res.json({
      success: true,
      ticket,
      counter: formattedCounter,
      queueCount: waitingCount,
      message: `Ticket ${ticket.ticketNumber} placed on hold`
    });

  } catch (error) {
    console.error('❌ Error holding ticket:', error.message);
    if (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE') {
      return res.status(503).json({
        success: false,
        error: error.message || 'Database unavailable: local database is not connected',
        code: 'SERVICE_UNAVAILABLE'
      });
    }
    const msg = error.message || '';
    if (msg.includes('Counter not found')) {
      return res.status(404).json({ error: 'Counter not found' });
    }
    if (msg.includes('No active ticket')) {
      return res.status(400).json({ error: 'No active ticket to hold' });
    }
    if (msg.includes('holdable state')) {
      return res.status(400).json({ error: 'Ticket is not in a holdable state' });
    }
    res.status(500).json({
      error: error.message || 'Failed to hold ticket'
    });
  }
});

// POST /api/counters/:id/transfer - Transfer active ticket to another department
router.post('/:id/transfer', authenticateToken, requireCounterAccess, counterActionLock('transfer'), async (req, res) => {
  try {
    const { newDepartmentId, requestId: bodyRequestId } = req.body;
    const requestId = bodyRequestId || req.headers['x-request-id'] || req.headers['idempotency-key'];
    const counterId = req.params.id;
    cancelDeferredAutoCall(counterId, 'manual_transfer');
    const actorName = req.user?.username || 'system';

    const counter = await dal.getCounterById(counterId);
    if (!counter || counter.isDeleted) {
      return res.status(404).json({ error: 'Counter not found' });
    }

    // Idempotent retry recovery: if this requestId already transferred a ticket on this counter
    if (requestId && counter.settings?.lastTransferResult?.requestId === requestId) {
      const lastResult = counter.settings.lastTransferResult;
      // Reject conflicting reuse of the ID (e.g. different destination department)
      if (newDepartmentId && String(lastResult.destinationDepartmentId) !== String(newDepartmentId)) {
        return res.status(409).json({
          error: 'Conflicting transfer parameters: operation ID was already executed with a different destination department',
          code: 'IDEMPOTENCY_CONFLICT'
        });
      }

      const originalTicket = await dal.getTicketById(lastResult.sourceTicketId);
      const newTicket = await dal.getTicketById(lastResult.destinationTicketId);
      const targetDept = await dal.getDepartmentById(lastResult.destinationDepartmentId);
      const formattedCounter = formatCounterResponse(counter, req);

      releaseCounterActionLock(counterId, 'call-next');
      return res.status(200).json({
        success: true,
        idempotent: true,
        recovered: true,
        originalTicket,
        newTicket,
        counter: formattedCounter,
        newDepartment: targetDept,
        lineage: {
          sourceTicketId: lastResult.sourceTicketId,
          destinationTicketId: lastResult.destinationTicketId,
          transferredAt: lastResult.timestamp
        },
        message: `Applicant transferred to ${targetDept?.name || 'department'}. Ticket: ${newTicket?.ticketNumber || newTicket?.ticket_number}`
      });
    }

    if (!counter.currentTicketId && !counter.current_ticket_id && !counter.currentTicket) {
      return res.status(400).json({ error: 'No active ticket to transfer' });
    }

    const newDepartment = await dal.getDepartmentById(newDepartmentId);
    if (!newDepartment) {
      return res.status(404).json({ error: 'Target department not found' });
    }

    const oldDeptId = counter.departmentId || counter.department?.id;
    if (oldDeptId === newDepartmentId) {
      return res.status(400).json({ error: 'Cannot transfer to the same department' });
    }

    const originalTicket = counter.currentTicket || (await dal.getTicketById(counter.currentTicketId || counter.current_ticket_id));

    const result = await dal.transferTicket(counterId, newDepartmentId, actorName, requestId);
    if (!result || !result.newTicket) {
      return res.status(400).json({ error: 'Failed to transfer ticket' });
    }
    kickTicketStatusSync('ticket_transferred');

    const { newTicket, counter: updatedCounter, department: targetDept, idempotent, recovered } = result;
    const formattedCounter = formatCounterResponse(updatedCounter, req);

    if (idempotent || recovered) {
      releaseCounterActionLock(counterId, 'call-next');
      return res.status(200).json({
        success: true,
        idempotent: true,
        recovered: true,
        originalTicket,
        newTicket,
        counter: formattedCounter,
        newDepartment: targetDept,
        lineage: {
          sourceTicketId: originalTicket?.id,
          destinationTicketId: newTicket?.id
        },
        message: `Applicant transferred to ${targetDept?.name || 'department'}. Ticket: ${newTicket?.ticketNumber || newTicket?.ticket_number}`
      });
    }

    const oldWaitingCount = await dal.getWaitingCount(oldDeptId);
    const newWaitingCount = await dal.getWaitingCount(newDepartmentId);

    const io = req.app.get('io');
    if (io) {
      io.emit('token-transferred', {
        originalTicket,
        newTicket,
        originalCounter: formattedCounter,
        newDepartment: targetDept
      });

      io.emit('ticket-generated', newTicket);

      io.to(`department-${oldDeptId}`).emit('ticket-transferred-out', {
        ticket: originalTicket,
        fromCounter: formattedCounter,
        toDepartment: targetDept
      });

      io.to(`department-${newDepartmentId}`).emit('ticket-transferred-in', {
        ticket: newTicket,
        fromDepartment: counter.department,
        toDepartment: targetDept
      });

      io.emit('queue-count-updated', {
        departmentId: oldDeptId.toString(),
        departmentName: counter.department?.name,
        waitingCount: oldWaitingCount,
        timestamp: new Date().toISOString()
      });

      io.emit('queue-count-updated', {
        departmentId: newDepartmentId.toString(),
        departmentName: targetDept.name,
        waitingCount: newWaitingCount,
        timestamp: new Date().toISOString()
      });

      broadcastCounterUpdated(io, formattedCounter, req);
    }

    console.log(`🔄 Ticket transferred → Same ticket ${newTicket.ticketNumber} in ${targetDept.name}`);

    // Counter is free after transfer; allow immediate Call Next without waiting for
    // the prior call-next action-lock debounce (otherwise clients get 409 for ~600ms).
    releaseCounterActionLock(counterId, 'call-next');

    res.json({
      success: true,
      originalTicket,
      newTicket,
      counter: formattedCounter,
      newDepartment: targetDept,
      message: `Applicant transferred to ${targetDept.name}. Ticket: ${newTicket.ticketNumber}`
    });

  } catch (error) {
    console.error('❌ Error transferring ticket:', error.message);
    return handleRouteError(res, error, 'Failed to transfer ticket');
  }
});

// ============================================
// ADMIN-ONLY MANAGEMENT ROUTES
// ============================================

// PUT & POST /api/counters/:id/status - Update counter status
const handleCounterStatusUpdate = async (req, res) => {
  try {
    const { status } = req.body;
    const validStatuses = ['active', 'busy', 'break', 'offline', 'disabled', 'available', 'serving'];

    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    if (status === 'disabled' && req.user.role !== 'admin') {
      return res.status(403).json({
        error: 'Administrative permissions required to disable a counter station'
      });
    }

    const counter = await dal.getCounterById(req.params.id);
    if (!counter || counter.isDeleted) {
      return res.status(404).json({ error: 'Counter not found' });
    }

    // Guard: Cannot set status to break, offline, or disabled if counter is currently serving
    if (['break', 'offline', 'disabled'].includes(status)) {
      if (counter.currentTicketId || counter.current_ticket_id || counter.currentTicket) {
        return res.status(400).json({
          error: `Cannot change counter status to ${status} while it is actively serving an applicant. Please complete, transfer, or release the active ticket first.`
        });
      }
    }

    const updated = await dal.updateCounter(req.params.id, {
      status,
      enabled: status !== 'disabled'
    });

    // Update associated user accounts status
    const users = await dal.getUsers({ counterId: req.params.id });
    for (const u of users) {
      await dal.updateUser(u.id, { isActive: status !== 'disabled' });
    }

    const formatted = formatCounterResponse(updated, req);

    await dal.createActivity({
      action: 'COUNTER_STATUS_CHANGED',
      counterId: counter.id,
      details: `Counter ${counter.counterNumber} status changed to ${status}`,
      user: req.user
    });

    const io = req.app.get('io');
    if (io) broadcastCounterUpdated(io, formatted, req);

    res.json(formatted);
  } catch (error) {
    console.error('❌ Error updating counter status:', error);
    res.status(400).json({ error: error.message || 'Failed to update counter status' });
  }
};

router.put('/:id/status', authenticateToken, requireCounterAccess, handleCounterStatusUpdate);
router.post('/:id/status', authenticateToken, requireCounterAccess, handleCounterStatusUpdate);

// PUT /api/counters/:id/enable - Enable counter
router.put('/:id/enable', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const counter = await dal.getCounterById(req.params.id);
    if (!counter || counter.isDeleted) {
      return res.status(404).json({ error: 'Counter not found' });
    }

    const updated = await dal.updateCounter(req.params.id, {
      enabled: true,
      status: 'active'
    });

    // Enable associated user accounts
    const users = await dal.getUsers({ counterId: req.params.id });
    for (const u of users) {
      await dal.updateUser(u.id, { isActive: true });
    }

    const formatted = formatCounterResponse(updated, req);

    await dal.createActivity({
      action: 'COUNTER_ENABLED',
      counterId: counter.id,
      details: `Counter ${counter.counterNumber} enabled`,
      user: req.user
    });

    const io = req.app.get('io');
    if (io) broadcastCounterUpdated(io, formatted, req);

    res.json({
      success: true,
      counter: formatted,
      message: `Counter ${counter.counterNumber} enabled successfully`
    });
  } catch (error) {
    console.error('❌ Error enabling counter:', error);
    res.status(400).json({ error: error.message || 'Failed to enable counter' });
  }
});

// PUT /api/counters/:id/disable - Disable counter
router.put('/:id/disable', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const counter = await dal.getCounterById(req.params.id);
    if (!counter || counter.isDeleted) {
      return res.status(404).json({ error: 'Counter not found' });
    }

    if (counter.currentTicketId || counter.current_ticket_id || counter.currentTicket) {
      return res.status(400).json({
        error: 'Cannot disable counter while it is currently serving an applicant. Please complete or transfer the active ticket first.'
      });
    }

    const updated = await dal.updateCounter(req.params.id, {
      enabled: false,
      status: 'disabled'
    });

    // Disable associated user accounts
    const users = await dal.getUsers({ counterId: req.params.id });
    for (const u of users) {
      await dal.updateUser(u.id, { isActive: false });
    }

    const formatted = formatCounterResponse(updated, req);

    await dal.createActivity({
      action: 'COUNTER_DISABLED',
      counterId: counter.id,
      details: `Counter ${counter.counterNumber} disabled`,
      user: req.user
    });

    const io = req.app.get('io');
    if (io) broadcastCounterUpdated(io, formatted, req);

    res.json({
      success: true,
      counter: formatted,
      message: `Counter ${counter.counterNumber} disabled successfully`
    });
  } catch (error) {
    console.error('❌ Error disabling counter:', error);
    res.status(400).json({ error: error.message || 'Failed to disable counter' });
  }
});

// POST /api/counters/:id/reset-operator-link - Admin-only opaque login-link rotation
// Invalidates the previous operator login URL immediately. Does NOT revoke sessions,
// change credentials, counter UUID, queue state, or patient-screen links.
router.post('/:id/reset-operator-link', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const counter = await dal.getCounterById(req.params.id);
    if (!counter || counter.isDeleted) {
      return res.status(404).json({ error: 'Counter not found' });
    }

    const previousToken = getOperatorLoginToken(counter);
    const updated = await dal.resetOperatorLoginToken(req.params.id);
    if (!updated) {
      return res.status(404).json({ error: 'Counter not found' });
    }

    const formatted = formatCounterResponse(updated, req);

    await dal.createActivity({
      action: 'COUNTER_OPERATOR_LINK_RESET',
      counterId: counter.id,
      details: `Operator login link reset for Counter ${counter.counterNumber} (previous link invalidated; sessions not revoked)`,
      user: req.user
    });

    const io = req.app.get('io');
    if (io) broadcastCounterUpdated(io, formatted, req);

    res.json({
      success: true,
      message: 'Operator login link reset. The previous link is invalid. Existing authenticated sessions were not revoked.',
      sessionsRevoked: false,
      previousLinkInvalidated: Boolean(previousToken),
      counter: formatted,
      loginUrl: formatted.loginUrl,
      operatorLoginLink: formatted.operatorLoginLink,
      operatorLoginToken: formatted.operatorLoginToken,
      patientScreenLink: formatted.patientScreenLink
    });
  } catch (error) {
    console.error('❌ Error resetting operator login link:', error);
    res.status(400).json({ error: error.message || 'Failed to reset operator login link' });
  }
});

// POST /api/counters/:id/credentials - Admin-only password reset / credential regenerate
// Temporary plaintext password is returned ONLY in this authorized response — never in
// ordinary counter payloads, socket events, or logs.
router.post('/:id/credentials', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const counter = await dal.getCounterById(req.params.id);
    if (!counter || counter.isDeleted) {
      return res.status(404).json({ success: false, error: 'Counter not found', message: 'Counter not found' });
    }

    // Verify operator user account assigned to this counter
    const existingUsers = await dal.getUsers({ counterId: req.params.id });

    // Orphan counter guard: return clear OPERATOR_ACCOUNT_MISSING instead of attempting silent account creation
    if (!existingUsers || existingUsers.length === 0) {
      return res.status(409).json({
        success: false,
        code: 'OPERATOR_ACCOUNT_MISSING',
        error: 'OPERATOR_ACCOUNT_MISSING',
        message: `Counter ${counter.counterNumber} has no assigned operator account. Please use Repair Operator Account to assign credentials.`,
        counterId: counter.id,
        counterNumber: counter.counterNumber,
        counterName: counter.name
      });
    }

    const operatorUser = existingUsers[0];
    if (String(operatorUser.counter_id || operatorUser.counterId || '') !== String(counter.id)) {
      return res.status(409).json({
        success: false,
        code: 'OPERATOR_ACCOUNT_MISSING',
        error: 'OPERATOR_ACCOUNT_MISSING',
        message: 'Assigned operator account does not belong to this counter.',
        counterId: counter.id
      });
    }

    const { password: requestedPassword } = req.body || {};
    const rawPassword = (requestedPassword && String(requestedPassword).trim().length >= 4)
      ? String(requestedPassword).trim()
      : generateSecurePassword();
    const hashedPassword = await bcrypt.hash(rawPassword, 12);

    const injectFailure = req.headers['x-test-inject-failure']
      ? String(req.headers['x-test-inject-failure'])
      : null;

    // Reset password by immutable user ID and revoke sessions atomically within a single database transaction
    await dal.resetOperatorPassword(
      counter.id,
      operatorUser.id,
      {
        passwordHash: hashedPassword,
        rawPassword,
        isActive: counter.enabled !== false
      },
      { injectFailure }
    );

    // Revoke active socket connections
    const io = req.app.get('io');
    if (io) {
      io.in(`user-${operatorUser.id}`).emit('user-session-revoked', {
        userId: operatorUser.id,
        reason: 'password_reset'
      });
      io.in(`user-${operatorUser.id}`).disconnectSockets(true);
    }

    const populated = await dal.getCounterById(req.params.id);
    const formatted = formatCounterResponse(populated, req);

    await dal.createActivity({
      action: 'COUNTER_CREDENTIALS_REGENERATED',
      counterId: counter.id,
      details: `Password reset for Counter ${counter.counterNumber} (operator ${operatorUser.username}, sessions revoked)`,
      user: req.user
    });

    // Socket refresh must remain display/staff-safe — never include temporary password
    if (io) {
      broadcastCounterUpdated(io, formatted, req);
    }

    console.log(`🔑 Password reset for Counter ${counter.counterNumber} (operator ${operatorUser.username}, sessions revoked)`);

    res.json({
      success: true,
      username: operatorUser.username,
      password: rawPassword,
      temporaryPassword: rawPassword,
      counter: formatted,
      sessionsRevoked: true,
      message: `Password reset for Counter ${counter.counterNumber}. Previous sessions were revoked.`
    });
  } catch (error) {
    console.error('❌ Error resetting counter credentials:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to reset credentials',
      message: error.message || 'Failed to reset credentials'
    });
  }
});

// POST /api/counters/:id/reveal-password and /api/counters/:id/credentials/reveal - Authorized administrator reveal using valid session
router.post(['/:id/reveal-password', '/:id/credentials/reveal'], authenticateToken, requireAdmin, async (req, res) => {
  try {
    const counter = await dal.getCounterById(req.params.id);
    if (!counter || counter.isDeleted) {
      return res.status(404).json({ success: false, error: 'Counter not found', message: 'Counter not found' });
    }

    const secretInfo = await dal.getCounterSecret(counter.id);
    if (!secretInfo || !secretInfo.canReveal) {
      // Existing hash-only passwords must show “Current password cannot be retrieved”; do not reset them automatically.
      await dal.createActivity({
        action: 'CREDENTIAL_REVEAL_ATTEMPTED',
        counterId: counter.id,
        details: `Credential reveal requested for Counter ${counter.counterNumber} but current password cannot be retrieved (hash-only)`,
        user: req.user
      });
      return res.json({
        success: false,
        retrievable: false,
        code: 'PASSWORD_NOT_RETRIEVABLE',
        message: 'Current password cannot be retrieved'
      });
    }

    let revealedPassword;
    try {
      revealedPassword = credentialVault.decrypt(secretInfo.encryptedSecret);
    } catch (vaultErr) {
      console.error('❌ Vault decryption failed for counter:', vaultErr.message);
      return res.status(500).json({
        success: false,
        code: 'VAULT_DECRYPTION_FAILED',
        error: 'Failed to decrypt credential from vault',
        message: 'Failed to decrypt credential from vault'
      });
    }

    // Audit the action WITHOUT recording the secret
    await dal.createActivity({
      action: 'CREDENTIAL_REVEALED',
      counterId: counter.id,
      details: `Credentials revealed for Counter ${counter.counterNumber} (${secretInfo.username || 'operator'}) by admin ${req.user.username}`,
      user: req.user
    });

    return res.json({
      success: true,
      retrievable: true,
      counterId: counter.id,
      counterNumber: counter.counterNumber,
      username: secretInfo.username,
      password: revealedPassword,
      message: 'Password revealed successfully'
    });
  } catch (error) {
    console.error('❌ Error revealing counter credentials:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to reveal credentials',
      message: error.message || 'Failed to reveal credentials'
    });
  }
});

// POST /api/counters/:id/repair-operator (and alias /repair) - Administrator-only atomic repair of orphan counter operator account
router.post(['/:id/repair-operator', '/:id/repair'], authenticateToken, requireAdmin, async (req, res) => {
  try {
    const counter = await dal.getCounterById(req.params.id);
    if (!counter || counter.isDeleted) {
      return res.status(404).json({ success: false, error: 'Counter not found', message: 'Counter not found' });
    }

    const existingUsers = await dal.getUsers({ counterId: req.params.id });
    if (existingUsers && existingUsers.length > 0) {
      return res.status(409).json({
        success: false,
        code: 'COUNTER_HAS_OPERATOR',
        error: 'Counter already has an assigned operator',
        message: `Counter ${counter.counterNumber} already has assigned operator '${existingUsers[0].username}'. Use Reset Password to reset credentials.`
      });
    }

    const { username, password: requestedPassword } = req.body || {};
    const cleanUsername = String(username || '').trim();

    if (!cleanUsername) {
      return res.status(400).json({
        success: false,
        code: 'USERNAME_REQUIRED',
        error: 'Operator username is required',
        message: 'A unique operator username is required to repair this counter.'
      });
    }

    // Check active and soft-deleted accounts for collision
    const isTaken = typeof dal.isUsernameTaken === 'function'
      ? await dal.isUsernameTaken(cleanUsername, { includeDeleted: true })
      : Boolean(await dal.getUserByUsernameIncludingDeleted(cleanUsername));

    if (isTaken) {
      return res.status(409).json({
        success: false,
        code: 'COUNTER_USERNAME_CONFLICT',
        error: 'Username already exists',
        message: `Username '${cleanUsername}' already exists. Please choose a different username.`
      });
    }

    const rawPassword = (requestedPassword && String(requestedPassword).trim().length >= 4)
      ? String(requestedPassword).trim()
      : generateSecurePassword();
    const hashedPassword = await bcrypt.hash(rawPassword, 12);

    const injectFailure = req.headers['x-test-inject-failure']
      ? String(req.headers['x-test-inject-failure'])
      : null;

    await dal.repairCounterOperator(req.params.id, {
      username: cleanUsername,
      passwordHash: hashedPassword,
      rawPassword,
      permissions: {
        canCallTokens: true,
        canGenerateTickets: false,
        canManageCounters: false,
        canViewReports: false
      }
    }, { injectFailure });

    const populated = await dal.getCounterById(req.params.id);
    const formatted = formatCounterResponse(populated, req);

    await dal.createActivity({
      action: 'COUNTER_OPERATOR_REPAIRED',
      counterId: counter.id,
      details: `Operator account '${cleanUsername}' created and linked to Counter ${counter.counterNumber}`,
      user: req.user
    });

    const io = req.app.get('io');
    if (io) {
      broadcastCounterUpdated(io, formatted, req);
    }

    console.log(`🔧 Operator account '${cleanUsername}' created and linked for Counter ${counter.counterNumber}`);

    res.status(201).json({
      success: true,
      repaired: true,
      username: cleanUsername,
      password: rawPassword,
      temporaryPassword: rawPassword,
      counter: formatted,
      message: `Operator account '${cleanUsername}' created and assigned to Counter ${counter.counterNumber}.`
    });
  } catch (error) {
    console.error('❌ Error repairing counter operator:', error.message);
    if (error.code === 'COUNTER_USERNAME_CONFLICT' || error.code === '23505') {
      return res.status(409).json({
        success: false,
        code: 'COUNTER_USERNAME_CONFLICT',
        error: 'Username already exists',
        message: error.message || 'Username already exists'
      });
    }
    res.status(error.status || 500).json({
      success: false,
      error: error.message || 'Failed to repair operator account',
      message: error.message || 'Failed to repair operator account'
    });
  }
});

// POST /api/counters/:id/test-connection - Test counter connectivity
router.post('/:id/test-connection', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const counter = await dal.getCounterById(req.params.id);
    if (!counter || counter.isDeleted) {
      return res.status(404).json({ error: 'Counter not found' });
    }

    // Check if counter has a user account
    const users = await dal.getUsers({ counterId: req.params.id });
    const hasCredentials = users.length > 0;

    // Check counter status
    const isEnabled = counter.enabled !== false && counter.status !== 'disabled';

    res.json({
      success: true,
      counterId: counter.id,
      counterNumber: counter.counterNumber,
      counterName: counter.name,
      department: counter.department?.name,
      enabled: isEnabled,
      status: counter.status,
      hasCredentials,
      username: counter.username || (users.length > 0 ? users[0].username : null),
      directLink: buildDirectLink(req, counter),
      deviceLink: buildDeviceLink(req, counter),
      serverReachable: true,
      message: isEnabled
        ? (hasCredentials ? 'Counter is ready for connection' : 'Counter needs credentials')
        : 'Counter is currently disabled'
    });
  } catch (error) {
    console.error('❌ Error testing connection:', error);
    res.status(500).json({
      success: false,
      error: 'Connection test failed',
      details: error.message
    });
  }
});

function counterConflictResponse(res, error, fallbackMessage) {
  const field = error.field || (error.code === 'COUNTER_USERNAME_CONFLICT' ? 'username' : 'counterNumber');
  const message = error.message || fallbackMessage || 'Conflict';
  return res.status(error.status || 409).json({
    success: false,
    error: message,
    message,
    code: error.code || 'COUNTER_NUMBER_CONFLICT',
    field,
    fields: { [field]: message }
  });
}

async function allocateAvailableUsername(baseUsername) {
  let candidate = baseUsername;
  let suffix = 1;
  // Soft-deleted users still occupy users.username (hard UNIQUE) — include them.
  while (typeof dal.isUsernameTaken === 'function'
    ? await dal.isUsernameTaken(candidate, { includeDeleted: true })
    : await dal.getUserByUsername(candidate)) {
    candidate = `${baseUsername}_${suffix}`;
    suffix += 1;
    if (suffix > 1000) {
      const err = new Error('Unable to allocate a unique operator username');
      err.status = 500;
      throw err;
    }
  }
  return candidate;
}

// POST /api/counters - Create new counter (atomic + idempotent)
router.post('/', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const {
      counterNumber,
      name,
      department,
      type = 'department',
      username,
      password,
      clientRequestId: bodyClientRequestId
    } = req.body;

    const clientRequestId = bodyClientRequestId
      || req.headers['idempotency-key']
      || req.headers['x-idempotency-key']
      || req.headers['x-request-id']
      || null;

    let departmentObj = null;
    if (department) {
      departmentObj = await dal.getDepartmentById(department);
      if (!departmentObj) {
        return res.status(400).json({ error: 'Department not found' });
      }
    } else if (type !== 'general' && type !== 'multi_department') {
      return res.status(400).json({ error: 'Department is required for department-specific counters' });
    }

    const scopeDeptId = departmentObj ? departmentObj.id : null;
    const scopeFilter = scopeDeptId ? { departmentId: scopeDeptId } : { unassignedOnly: true };

    // Determine counter number (unique among non-deleted in this scope)
    let num = counterNumber !== undefined && counterNumber !== null && counterNumber !== '' ? parseInt(counterNumber, 10) : null;
    if (!num || isNaN(num) || num < 1) {
      const existingCounters = await dal.getCounters(scopeFilter);
      const existingNums = existingCounters.map(c => c.counterNumber);
      num = existingNums.length > 0 ? Math.max(...existingNums) + 1 : 1;
    } else {
      const duplicate = typeof dal.findActiveCounterByNumber === 'function'
        ? await dal.findActiveCounterByNumber(num, scopeDeptId)
        : (await dal.getCounters(scopeFilter)).find(c => c.counterNumber === num);
      if (duplicate) {
        // Idempotent replay: same clientRequestId already owns this desk
        const dupSettings = duplicate.settings || duplicate.settings_json || {};
        if (clientRequestId && dupSettings.clientRequestId === String(clientRequestId)) {
          const populated = await dal.getCounterById(duplicate.id);
          const formatted = formatCounterResponse(populated, req);
          return res.status(200).json({
            success: true,
            replayed: true,
            counter: formatted,
            message: `Counter ${num} already registered for this request`
          });
        }
        const msg = `Counter ${num} already exists in ${departmentObj ? departmentObj.name : 'general scope'}`;
        return counterConflictResponse(res, {
          status: 409,
          code: 'COUNTER_NUMBER_CONFLICT',
          field: 'counterNumber',
          message: msg
        });
      }
    }

    const deptPrefix = departmentObj ? (departmentObj.prefix || departmentObj.code || 'CNT').toUpperCase() : 'GEN';
    const baseUsername = username ? username.trim() : `${deptPrefix}-C${num.toString().padStart(2, '0')}`;
    let finalUsername;
    if (username) {
      const taken = typeof dal.isUsernameTaken === 'function'
        ? await dal.isUsernameTaken(baseUsername, { includeDeleted: true })
        : Boolean(await dal.getUserByUsername(baseUsername));
      if (taken) {
        return counterConflictResponse(res, {
          status: 409,
          code: 'COUNTER_USERNAME_CONFLICT',
          field: 'username',
          message: `Username '${baseUsername}' already exists. Please choose a different username.`
        });
      }
      finalUsername = baseUsername;
    } else {
      finalUsername = await allocateAvailableUsername(baseUsername);
    }

    const rawPassword = password || generateSecurePassword();
    const hashedPassword = await bcrypt.hash(rawPassword, 12);
    const counterName = name ? name.trim() : `${departmentObj ? departmentObj.name : 'General'} Counter ${num}`;

    if (typeof dal.registerCounter !== 'function') {
      return res.status(500).json({
        success: false,
        error: 'Counter registration is unavailable on this server build',
        message: 'Counter registration is unavailable on this server build'
      });
    }

    const injectFailure = (process.env.NODE_ENV === 'test' && req.headers['x-test-inject-failure'])
      ? String(req.headers['x-test-inject-failure'])
      : null;

    // Atomic create on one connection: desk + operator account (+ assignment).
    // Does not restore deleted counter credentials, queue, or patient-screen links.
    const registration = await dal.registerCounter({
      counterNumber: num,
      name: counterName,
      departmentId: scopeDeptId,
      type,
      status: 'active',
      enabled: true,
      username: finalUsername,
      passwordHash: hashedPassword,
      rawPassword,
      clientRequestId: clientRequestId || undefined,
      permissions: {
        canCallTokens: true,
        canGenerateTickets: false,
        canManageCounters: false,
        canViewReports: false
      }
    }, {
      clientRequestId: clientRequestId || undefined,
      injectFailure
    });

    const created = registration.counter;
    const populated = await dal.getCounterById(created.id);
    const formatted = formatCounterResponse(populated, req);
    const replayed = Boolean(registration.replayed);

    // Post-commit notifications must never turn a committed create into a false failure
    try {
      if (!replayed) {
        await dal.createActivity({
          action: 'COUNTER_CREATED',
          counterId: created.id,
          details: `Counter ${num} (${counterName}) created for ${departmentObj ? departmentObj.name : 'General'}`,
          user: req.user
        });
      }
      const io = req.app.get('io');
      if (io && !replayed) io.emit('counter-created', formatted);
    } catch (postCommitErr) {
      console.warn('⚠️ Counter created but post-commit notification failed:', postCommitErr.message);
    }

    console.log(`✅ Counter ${num} ${replayed ? 'replayed' : 'created'} for: ${departmentObj ? departmentObj.name : 'General'}`);

    res.status(replayed ? 200 : 201).json({
      success: true,
      replayed,
      counter: formatted,
      generatedUsername: replayed ? undefined : finalUsername,
      generatedPassword: replayed ? undefined : rawPassword,
      message: replayed
        ? `Counter ${num} already registered for this request`
        : `Counter ${num} created successfully for ${departmentObj ? departmentObj.name : 'General'}`
    });

  } catch (error) {
    console.error('❌ Error creating counter:', error);
    if (
      error.status === 409 ||
      error.code === 'COUNTER_NUMBER_CONFLICT' ||
      error.code === 'COUNTER_USERNAME_CONFLICT' ||
      error.code === '23505'
    ) {
      const mapped = error.code === '23505' && dal._mapCounterUniqueViolation
        ? dal._mapCounterUniqueViolation(error)
        : error;
      return counterConflictResponse(res, mapped || {
        status: 409,
        code: 'COUNTER_NUMBER_CONFLICT',
        field: 'counterNumber',
        message: 'Counter number already exists in this department or scope.'
      });
    }
    const msg = error.message || 'Failed to create counter';
    res.status(error.status || 400).json({
      success: false,
      error: msg,
      message: msg,
      details: error.message,
      code: error.code
    });
  }
});

// PUT /api/counters/:id - Update counter (UUID stable; no password retrieval)
router.put('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const {
      counterNumber,
      name,
      department,
      type,
      status,
      enabled,
      settings,
      waitingScreenSettings,
      username
    } = req.body;

    const counter = await dal.getCounterById(req.params.id);
    if (!counter || counter.isDeleted) {
      return res.status(404).json({
        success: false,
        error: 'Counter not found',
        message: 'Counter not found'
      });
    }

    const targetDeptId = department !== undefined ? department : (counter.departmentId || counter.department?.id);

    if (department !== undefined && department) {
      const deptObj = await dal.getDepartmentById(department);
      if (!deptObj) {
        return res.status(400).json({
          success: false,
          error: 'Department not found',
          message: 'Invalid department assignment'
        });
      }
    }

    if (counterNumber !== undefined && counterNumber !== null && counterNumber !== '') {
      const parsedNum = parseInt(counterNumber, 10);
      if (!parsedNum || Number.isNaN(parsedNum) || parsedNum < 1) {
        return res.status(400).json({
          success: false,
          error: 'Counter number must be a positive integer',
          message: 'Counter number must be a positive integer',
          field: 'counterNumber',
          fields: { counterNumber: 'Counter number must be a positive integer' }
        });
      }
      if (parsedNum !== counter.counterNumber) {
        const duplicate = typeof dal.findActiveCounterByNumber === 'function'
          ? await dal.findActiveCounterByNumber(parsedNum, targetDeptId || null, req.params.id)
          : (await dal.getCounters(targetDeptId ? { departmentId: targetDeptId } : { unassignedOnly: true }))
              .find(c => c.counterNumber === parsedNum && String(c.id) !== String(req.params.id));
        if (duplicate) {
          const msg = `Counter ${parsedNum} already exists in target department or scope`;
          return counterConflictResponse(res, {
            status: 409,
            code: 'COUNTER_NUMBER_CONFLICT',
            field: 'counterNumber',
            message: msg
          });
        }
      }
    }

    let nextUsername = undefined;
    if (username !== undefined) {
      nextUsername = String(username || '').trim();
      if (!nextUsername) {
        return res.status(400).json({
          success: false,
          error: 'Operator username cannot be empty',
          message: 'Operator username cannot be empty',
          field: 'username',
          fields: { username: 'Operator username cannot be empty' }
        });
      }
      const occupant = typeof dal.getUserByUsernameIncludingDeleted === 'function'
        ? await dal.getUserByUsernameIncludingDeleted(nextUsername)
        : await dal.getUserByUsername(nextUsername);
      if (occupant && String(occupant.counter_id || occupant.counterId || '') !== String(counter.id)) {
        return counterConflictResponse(res, {
          status: 409,
          code: 'COUNTER_USERNAME_CONFLICT',
          field: 'username',
          message: `Username '${nextUsername}' is already assigned to another account`
        });
      }
    }

    const updates = {};
    // Password is never part of a counter detail update, even if a client echoes it.
    if (counterNumber !== undefined && counterNumber !== null && counterNumber !== '') {
      updates.counterNumber = parseInt(counterNumber, 10);
    }
    if (name !== undefined) updates.name = name;
    if (type !== undefined) updates.type = type;
    if (status !== undefined) updates.status = status;
    if (enabled !== undefined) updates.enabled = Boolean(enabled);
    if (settings) updates.settings = { ...counter.settings, ...settings };
    let nextWaiting = waitingScreenSettings;
    if (nextWaiting && Object.prototype.hasOwnProperty.call(nextWaiting, 'colorTheme')) {
      const rawTheme = nextWaiting.colorTheme;
      const clearing = rawTheme == null || (
        typeof rawTheme === 'string' &&
        ['', 'organization', 'org'].includes(rawTheme.toLowerCase().trim())
      );
      if (clearing) {
        const merged = { ...(counter.waitingScreenSettings || {}), ...nextWaiting };
        delete merged.colorTheme;
        updates.waitingScreenSettings = merged;
        nextWaiting = null;
      } else {
        const colorTheme = canonicalDisplayTheme(rawTheme);
        if (!colorTheme) {
          return res.status(400).json({
            success: false,
            error: 'Invalid applicant screen theme. Use light, dark, navy, or teal.',
            message: 'Invalid applicant screen theme. Use light, dark, navy, or teal.',
            field: 'colorTheme',
            fields: { colorTheme: 'Use light, dark, navy, or teal.' }
          });
        }
        nextWaiting = { ...nextWaiting, colorTheme };
      }
    }
    if (nextWaiting) updates.waitingScreenSettings = { ...counter.waitingScreenSettings, ...nextWaiting };
    if (department !== undefined) updates.departmentId = department || null;
    if (nextUsername !== undefined) updates.username = nextUsername;

    const updated = await dal.updateCounter(req.params.id, updates);

    // Sync associated operator account (username / active flag). Never touch passwords here.
    const users = await dal.getUsers({ counterId: req.params.id });
    for (const u of users) {
      const userUpdates = {};
      if (nextUsername !== undefined) userUpdates.username = nextUsername;
      if (updates.enabled === false || updates.status === 'disabled') {
        userUpdates.isActive = false;
      } else if (updates.enabled === true || (updates.status && updates.status !== 'disabled')) {
        userUpdates.isActive = true;
      }
      if (Object.keys(userUpdates).length > 0) {
        await dal.updateUser(u.id, userUpdates);
      }
    }

    const populated = await dal.getCounterById(req.params.id);
    const formatted = formatCounterResponse(populated || updated, req);

    await dal.createActivity({
      action: 'COUNTER_UPDATED',
      counterId: counter.id,
      details: `Counter ${counter.counterNumber} updated`,
      user: req.user
    });

    const io = req.app.get('io');
    if (io) broadcastCounterUpdated(io, formatted, req);

    console.log(`✅ Counter ${counter.counterNumber} updated successfully (id=${counter.id})`);

    res.json({
      success: true,
      counter: formatted,
      message: `Counter ${formatted.counterNumber || counter.counterNumber} updated successfully`
    });

  } catch (error) {
    console.error('❌ Error updating counter:', error);
    if (
      error.status === 409 ||
      error.code === 'COUNTER_NUMBER_CONFLICT' ||
      error.code === 'COUNTER_USERNAME_CONFLICT' ||
      error.code === '23505'
    ) {
      const mapped = error.code === '23505' && dal._mapCounterUniqueViolation
        ? dal._mapCounterUniqueViolation(error)
        : error;
      return counterConflictResponse(res, mapped || error, 'Counter number or username already exists in target department or scope.');
    }
    const msg = error.message || 'Failed to update counter';
    res.status(error.status || 400).json({
      success: false,
      error: msg,
      message: msg,
      details: error.message
    });
  }
});

// DELETE /api/counters/:id - Soft delete counter
router.delete('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const counter = await dal.getCounterById(req.params.id);
    if (!counter || counter.isDeleted) {
      return res.status(404).json({ error: 'Counter not found' });
    }

    if (counter.currentTicketId || counter.current_ticket_id || counter.currentTicket) {
      const msg = 'Cannot delete counter while it is currently serving an active ticket';
      return res.status(400).json({ success: false, error: msg, message: msg });
    }

    const oldOperatorToken = getOperatorLoginToken(counter);
    const users = await dal.getUsers({ counterId: req.params.id });

    await dal.deleteCounter(req.params.id);

    // Soft-delete operator accounts and revoke sessions so they cannot control a
    // later replacement counter that reuses this desk number.
    const io = req.app.get('io');
    for (const u of users) {
      await dal.updateUser(u.id, { isActive: false, isDeleted: true });
      if (typeof dal.revokeAllUserRefreshTokens === 'function') {
        await dal.revokeAllUserRefreshTokens(u.id, 'counter_soft_deleted').catch(() => {});
      }
      if (io) {
        io.in(`user-${u.id}`).emit('user-session-revoked', {
          userId: u.id,
          reason: 'counter_soft_deleted'
        });
        io.in(`user-${u.id}`).disconnectSockets(true);
      }
    }

    await dal.createActivity({
      action: 'COUNTER_DELETED',
      details: `Counter ${counter.counterNumber} soft-deleted (historical tickets preserved; operator link invalidated)`,
      user: req.user
    });

    if (io) {
      io.emit('counter-deleted', req.params.id);
      if (oldOperatorToken) {
        io.emit('counter-operator-link-invalidated', {
          counterId: req.params.id,
          reason: 'counter_soft_deleted'
        });
      }
    }

    console.log(`🗑️ Counter ${counter.counterNumber} soft-deleted`);

    res.json({
      success: true,
      message: 'Counter deleted successfully (historical tickets preserved)'
    });
  } catch (error) {
    console.error('❌ Error deleting counter:', error);
    const msg = error.message || 'Failed to delete counter';
    res.status(400).json({ success: false, error: msg, message: msg, details: error.message });
  }
});

// PUT /api/counters/:id/department - Reassign counter department
router.put('/:id/department', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { departmentId } = req.body;
    const counter = await dal.getCounterById(req.params.id);
    if (!counter || counter.isDeleted) {
      return res.status(404).json({ error: 'Counter not found' });
    }

    if (counter.currentTicketId || counter.current_ticket_id || counter.currentTicket) {
      const msg = 'Cannot reassign department while counter is actively serving an applicant. Please complete or transfer the active ticket first.';
      return res.status(400).json({
        success: false,
        error: msg,
        message: msg
      });
    }

    const newDept = await dal.getDepartmentById(departmentId);
    if (!newDept) {
      return res.status(400).json({ success: false, error: 'Department not found', message: 'Department not found' });
    }

    const updated = await dal.updateCounter(req.params.id, { departmentId });

    // Update associated users
    const users = await dal.getUsers({ counterId: req.params.id });
    for (const u of users) {
      await dal.updateUser(u.id, { departmentId });
    }

    const formatted = formatCounterResponse(updated, req);

    const io = req.app.get('io');
    if (io) broadcastCounterUpdated(io, formatted, req);

    res.json({
      success: true,
      counter: formatted,
      message: `Counter reassigned to ${newDept.name} successfully`
    });

  } catch (error) {
    console.error('❌ Error reassigning counter department:', error);
    const msg = error.message || 'Failed to reassign counter department';
    res.status(400).json({ success: false, error: msg, message: msg, details: error.message });
  }
});

module.exports = router;