/**
 * Shared Call Next & Recall Cooldown Manager for Hospital QMS
 * Enforces an 8-second shared cooldown per counter across Call Next, Recall,
 * and any other action triggering a new call announcement.
 *
 * Provides:
 * 1. Atomic reservation of counter before processing simultaneous first requests.
 * 2. Instant release of reservation on failure or client drop.
 * 3. 8-second cooldown starting only after server accepts action.
 * 4. Recovery of cooldown state across backend restarts via DB settings.
 */

const COOLDOWN_DURATION_MS = 8000;
/** Short anti-spam window after Recall — must NOT block recalling a ticket just called via Call Next */
const RECALL_COOLDOWN_DURATION_MS = 2000;
const RESERVATION_TTL_MS = 10000; // 10s maximum hold for in-flight requests

// In-memory store: counterId (string) -> expiresAt (timestamp ms)
const counterCooldowns = new Map();

// In-memory atomic reservation: counterId (string) -> { requestId, reservedAt, expiresAt }
const counterCallReservations = new Map();

let defaultDal = null;
try {
  defaultDal = require('../config/dal');
} catch (_) {}

/**
 * Get remaining cooldown in milliseconds for a counter.
 * Optionally restores from counter.settings?.callCooldownUntil for persistence across restarts/reloads.
 */
function getCounterCooldownRemaining(counterId, counterObj = null) {
  if (!counterId) return 0;
  const key = String(counterId);
  const now = Date.now();

  let expiresAt = counterCooldowns.get(key) || 0;

  // Restore from settings if present and newer than memory
  if (counterObj && counterObj.settings && typeof counterObj.settings.callCooldownUntil === 'number') {
    if (counterObj.settings.callCooldownUntil > expiresAt) {
      expiresAt = counterObj.settings.callCooldownUntil;
      counterCooldowns.set(key, expiresAt);
    }
  }

  const remaining = expiresAt - now;
  if (remaining <= 0) {
    if (counterCooldowns.has(key)) {
      counterCooldowns.delete(key);
    }
    return 0;
  }
  return remaining;
}

/**
 * Check if a counter is currently within its 8-second cooldown.
 */
function isCounterInCooldown(counterId, counterObj = null) {
  return getCounterCooldownRemaining(counterId, counterObj) > 0;
}

/**
 * Atomically reserve a counter for an in-flight call action.
 * Prevents two requests arriving when no cooldown exists from both proceeding.
 * Returns: { success: true } or { success: false, reason: 'COOLDOWN' | 'RESERVED', remainingMs }
 */
function tryReserveCounterCall(counterId, requestId = null, options = {}) {
  if (!counterId) return { success: true };
  const key = String(counterId);
  const now = Date.now();
  const bypassCooldown = Boolean(options && options.bypassCooldown);

  // 1. Check cooldown (skipped for Recall — operators must re-announce immediately after Call)
  const remainingCooldown = getCounterCooldownRemaining(key);
  if (remainingCooldown > 0 && !bypassCooldown) {
    return { success: false, reason: 'COOLDOWN', remainingMs: remainingCooldown };
  }

  // 2. Check active in-flight reservation
  const existing = counterCallReservations.get(key);
  if (existing) {
    if (now < existing.expiresAt) {
      if (requestId && existing.requestId === requestId) {
        // Idempotent retransmission with identical requestId - allow through to DB handler
        return { success: true };
      }
      return { success: false, reason: 'RESERVED', remainingMs: Math.max(100, existing.expiresAt - now) };
    }
    // Expired reservation - remove
    counterCallReservations.delete(key);
  }

  // 3. Atomically reserve counter
  counterCallReservations.set(key, {
    requestId: requestId || null,
    reservedAt: now,
    expiresAt: now + RESERVATION_TTL_MS
  });

  return { success: true };
}

/**
 * Release an in-flight counter reservation (on completion or failure).
 */
function releaseCounterCallReservation(counterId) {
  if (!counterId) return;
  counterCallReservations.delete(String(counterId));
}

/**
 * Check if counter is currently reserved by an in-flight request.
 */
function isCounterCallReserved(counterId) {
  if (!counterId) return false;
  const existing = counterCallReservations.get(String(counterId));
  if (!existing) return false;
  if (Date.now() >= existing.expiresAt) {
    counterCallReservations.delete(String(counterId));
    return false;
  }
  return true;
}

/**
 * Set the cooldown for a counter.
 * Scoped strictly to the specific counter.
 * Releases any pending in-flight reservation.
 */
async function setCounterCooldown(counterId, durationMs = COOLDOWN_DURATION_MS, dal = null, io = null, explicitCooldownUntil = null) {
  if (!counterId) return { cooldownUntil: 0, remainingMs: 0 };
  const key = String(counterId);
  const now = Date.now();
  const cooldownUntil = (typeof explicitCooldownUntil === 'number' && explicitCooldownUntil > now)
    ? explicitCooldownUntil
    : (now + durationMs);
  const remainingMs = Math.max(0, cooldownUntil - now);

  counterCooldowns.set(key, cooldownUntil);
  releaseCounterCallReservation(key);

  // Broadcast via Socket.IO if io is provided
  if (io) {
    try {
      const payload = {
        counterId: key,
        cooldownUntil,
        remainingMs
      };
      io.emit('counter-call-cooldown', payload);
      io.to(`counter-${key}`).emit('counter-call-cooldown', payload);
    } catch (err) {
      console.warn('⚠️ Error emitting counter-call-cooldown socket event:', err.message);
    }
  }

  // Persist reliably to counter settings in database if not already persisted in transaction
  if (!explicitCooldownUntil) {
    const activeDal = dal || defaultDal;
    if (activeDal && typeof activeDal.updateCounter === 'function') {
      try {
        const counter = await activeDal.getCounterById(counterId);
        if (counter) {
          const mergedSettings = {
            ...(counter.settings || {}),
            callCooldownUntil: cooldownUntil
          };
          await activeDal.updateCounter(counterId, { settings: mergedSettings });
        }
      } catch (err) {
        console.warn(`⚠️ Failed to persist callCooldownUntil to counter ${counterId}:`, err.message);
      }
    }
  }

  return {
    cooldownUntil,
    remainingMs
  };
}

/**
 * Preload active counter cooldowns from database into memory on backend boot.
 */
async function preloadActiveCounterCooldowns(dalInstance = null) {
  const activeDal = dalInstance || defaultDal;
  if (!activeDal || typeof activeDal.getCounters !== 'function') return 0;
  try {
    const counters = await activeDal.getCounters();
    const now = Date.now();
    let count = 0;
    if (Array.isArray(counters)) {
      for (const counter of counters) {
        const id = counter.id || counter._id;
        const until = counter.settings?.callCooldownUntil;
        if (id && typeof until === 'number' && until > now) {
          counterCooldowns.set(String(id), until);
          count++;
        }
      }
    }
    if (count > 0) {
      console.log(`✅ [CounterCooldown] Restored ${count} active counter cooldown(s) after restart`);
    }
    return count;
  } catch (err) {
    console.warn('⚠️ [CounterCooldown] Failed to preload cooldowns on boot:', err.message);
    return 0;
  }
}

/**
 * Clear the cooldown for a counter (e.g. for testing or resets).
 */
function clearCounterCooldown(counterId) {
  if (!counterId) return;
  const key = String(counterId);
  counterCooldowns.delete(key);
  counterCallReservations.delete(key);
}

/**
 * Clear all counter cooldowns (e.g. between tests or whole system reset).
 */
function clearAllCounterCooldowns() {
  counterCooldowns.clear();
  counterCallReservations.clear();
}

/**
 * Attach cooldown properties to a formatted counter object.
 */
function attachCounterCooldown(counter) {
  if (!counter) return counter;
  const id = counter.id || counter._id;
  if (!id) return counter;

  const remainingMs = getCounterCooldownRemaining(id, counter);
  const until = remainingMs > 0 ? (counterCooldowns.get(String(id)) || (Date.now() + remainingMs)) : null;

  counter.callCooldownUntil = until;
  counter.callCooldownRemainingMs = remainingMs;
  counter.isCallCooldownActive = remainingMs > 0;
  return counter;
}

/**
 * Express middleware to enforce counter cooldown and atomic in-flight reservation.
 *
 * Rules:
 * 1. If counter is in 8-second cooldown -> reject with HTTP 429 COOLDOWN_ACTIVE.
 * 2. If no cooldown exists, atomically reserve counter for this call action.
 *    If another request is currently in-flight -> reject with HTTP 409 CONCURRENT_OPERATION_BLOCKED.
 * 3. On response finish/close/error -> auto-release reservation (so failure frees counter immediately).
 * 4. On restart recovery -> checks database persistence if in-memory is empty.
 */
function isRecallHttpRequest(req) {
  try {
    const path = String(req.path || '');
    const url = String(req.originalUrl || req.url || '');
    return /\/recall\/?$/i.test(path) || /\/counters\/[^/]+\/recall/i.test(url);
  } catch (_) {
    return false;
  }
}

async function checkCounterCooldownMiddleware(req, res, next) {
  const counterId = req.params.id || req.params.counterId || req.body?.counterId;
  if (!counterId) {
    return next();
  }

  const requestId = req.body?.requestId || req.headers['x-request-id'] || req.headers['idempotency-key'];
  const activeDal = defaultDal;
  const isRecall = isRecallHttpRequest(req);
  req.qmsIsRecallAction = isRecall;

  // If client is retransmitting the exact requestId that was last accepted, allow idempotent recovery
  if (requestId && activeDal && typeof activeDal.getCounterById === 'function') {
    try {
      const counter = await activeDal.getCounterById(counterId);
      const settings = counter && counter.settings ? counter.settings : null;
      const lastId = settings && (settings.lastRecallRequestId || settings.lastCallRequestId);
      if (
        counter &&
        settings &&
        lastId &&
        String(lastId) === String(requestId) &&
        (counter.current_ticket_id || counter.currentTicketId || counter.currentTicket)
      ) {
        return next();
      }
    } catch (_) {}
  }

  // Check cooldown first (with database fallback for restart recovery)
  let remainingMs = getCounterCooldownRemaining(counterId);
  if (remainingMs <= 0 && activeDal && typeof activeDal.getCounterById === 'function') {
    try {
      const counter = await activeDal.getCounterById(counterId);
      if (counter && counter.settings && typeof counter.settings.callCooldownUntil === 'number') {
        remainingMs = getCounterCooldownRemaining(counterId, counter);
      }
    } catch (_) {}
  }

  // CRITICAL: Recall must work immediately after Call Next. The 8s shared cooldown
  // previously made Recall appear to "do nothing" (429 / disabled button) right when
  // operators most need to re-announce the current ticket. Call Next still uses 8s.
  if (remainingMs > 0 && !isRecall) {
    const retryAfter = Math.ceil(remainingMs / 1000);
    res.set('Retry-After', String(retryAfter));
    return res.status(429).json({
      success: false,
      code: 'COOLDOWN_ACTIVE',
      error: `Please wait ${retryAfter}s before calling another ticket.`,
      cooldownRemainingMs: remainingMs,
      retryAfterMs: remainingMs,
      retryAfter
    });
  }

  // Atomically reserve counter for this call/recall action
  const reserveResult = tryReserveCounterCall(counterId, requestId, {
    bypassCooldown: isRecall,
  });

  if (!reserveResult.success) {
    if (reserveResult.reason === 'COOLDOWN') {
      const retryAfter = Math.ceil(reserveResult.remainingMs / 1000);
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({
        success: false,
        code: 'COOLDOWN_ACTIVE',
        error: `Please wait ${retryAfter}s before calling another ticket.`,
        cooldownRemainingMs: reserveResult.remainingMs,
        retryAfterMs: reserveResult.remainingMs,
        retryAfter
      });
    }

    return res.status(409).json({
      success: false,
      code: 'CONCURRENT_OPERATION_BLOCKED',
      error: isRecall
        ? 'A recall operation is already in progress for this counter. Please wait.'
        : 'A call operation is already in progress for this counter. Please wait.',
      retryAfterMs: 1000
    });
  }

  // CRITICAL: Do NOT release on 'close'! A client connection may disconnect
  // while PostgreSQL is still actively processing the call. Releasing on 'close'
  // would allow another concurrent request to enter before the first operation commits or rolls back.
  // The reservation is released strictly in the operation's finally block.
  // Safety net: only if response successfully finishes at the HTTP level (meaning route completed).
  res.once('finish', () => {
    releaseCounterCallReservation(counterId);
  });

  next();
}

module.exports = {
  COOLDOWN_DURATION_MS,
  RECALL_COOLDOWN_DURATION_MS,
  getCounterCooldownRemaining,
  isCounterInCooldown,
  tryReserveCounterCall,
  releaseCounterCallReservation,
  isCounterCallReserved,
  setCounterCooldown,
  clearCounterCooldown,
  clearAllCounterCooldowns,
  attachCounterCooldown,
  preloadActiveCounterCooldowns,
  checkCounterCooldownMiddleware,
  isRecallHttpRequest
};
