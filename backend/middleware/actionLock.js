/**
 * Action Lock & Idempotency Middleware for Hospital QMS
 * Prevents concurrent duplicate operations and double-click race conditions.
 */

const activeLocks = new Map(); // key -> { timestamp, expiresAt }
const LOCK_TIMEOUT_MS = 8000;  // Maximum lock hold time (safety TTL)
const DEBOUNCE_WINDOW_MS = 600; // Minimum time between consecutive actions for the same actor/target

/**
 * Acquire a lock for a key.
 * Returns true if lock acquired, false if already locked.
 */
function acquireLock(key, ttlMs = LOCK_TIMEOUT_MS, requestId = null) {
  const now = Date.now();
  const existing = activeLocks.get(key);

  if (existing) {
    if (now < existing.expiresAt) {
      if (requestId && existing.requestId === requestId) {
        return true; // Permit identical request ID through to database-level transactional idempotency
      }
      return false; // Still locked by different request
    }
    // Expired lock, overwrite
    activeLocks.delete(key);
  }

  activeLocks.set(key, {
    timestamp: now,
    expiresAt: now + ttlMs,
    requestId: requestId || null
  });

  return true;
}

/**
 * Release a lock for a key.
 */
function releaseLock(key) {
  activeLocks.delete(key);
}

/**
 * Middleware factory for locking counter operations.
 * Protects call-next, serve, complete, recall, skip, cancel, hold, transfer.
 */
function counterActionLock(actionName = 'action') {
  return (req, res, next) => {
    const counterId = req.params.id || req.params.counterId || req.body?.counterId;
    if (!counterId) {
      return next();
    }

    const requestId = req.body?.requestId || req.headers['x-request-id'] || req.headers['idempotency-key'];
    const lockKey = `counter:${counterId}:${actionName}`;

    if (!acquireLock(lockKey, LOCK_TIMEOUT_MS, requestId)) {
      return res.status(409).json({
        success: false,
        error: 'Operation already in progress. Please wait a moment before trying again.',
        code: 'CONCURRENT_OPERATION_BLOCKED',
        retryAfterMs: 1000
      });
    }

    // Auto-release on response completion or abort
    let released = false;
    const cleanUp = () => {
      if (!released) {
        released = true;
        // Keep brief debounce window before allowing next click
        setTimeout(() => releaseLock(lockKey), DEBOUNCE_WINDOW_MS);
      }
    };

    res.once('finish', cleanUp);
    res.once('close', cleanUp);
    res.once('error', cleanUp);

    next();
  };
}

/**
 * Middleware factory for locking ticket generation operations (Dispenser double-click guard).
 */
function ticketGenerateLock() {
  return (req, res, next) => {
    const departmentId = req.body?.departmentId;
    const dispenserId = req.body?.dispenserId || 'web';
    const patientPhone = req.body?.patientPhone;

    if (!departmentId) {
      return next();
    }

    // When client provides an explicit requestId, database-backed idempotency
    // (PostgreSQL advisory lock & unique constraint) handles concurrency and deduplication atomically.
    if (req.body?.requestId) {
      return next();
    }

    // Lock key scoped to dispenser + department + phone (if provided)
    const lockKey = `generate:${dispenserId}:${departmentId}${patientPhone ? `:${patientPhone}` : ''}`;

    if (!acquireLock(lockKey, 3000)) {
      return res.status(409).json({
        success: false,
        error: 'Ticket generation in progress. Please wait.',
        code: 'GENERATION_IN_PROGRESS',
        retryAfterMs: 800
      });
    }

    let released = false;
    const cleanUp = () => {
      if (!released) {
        released = true;
        setTimeout(() => releaseLock(lockKey), 500);
      }
    };

    res.once('finish', cleanUp);
    res.once('close', cleanUp);
    res.once('error', cleanUp);

    next();
  };
}

/**
 * Middleware factory for locking specific ticket operations (e.g., serve/complete/resume by ticketId).
 */
function ticketActionLock(actionName = 'action') {
  return (req, res, next) => {
    const ticketId = req.params.id || req.params.ticketId || req.body?.ticketId;
    if (!ticketId) {
      return next();
    }

    const lockKey = `ticket:${ticketId}:${actionName}`;

    if (!acquireLock(lockKey)) {
      return res.status(409).json({
        success: false,
        error: 'This ticket is currently being processed by another request.',
        code: 'TICKET_LOCKED',
        retryAfterMs: 1000
      });
    }

    let released = false;
    const cleanUp = () => {
      if (!released) {
        released = true;
        setTimeout(() => releaseLock(lockKey), DEBOUNCE_WINDOW_MS);
      }
    };

    res.once('finish', cleanUp);
    res.once('close', cleanUp);
    res.once('error', cleanUp);

    next();
  };
}

/**
 * Immediately clear a counter action lock (including post-response debounce).
 * Used when a subsequent distinct operator action must be allowed right away
 * (e.g. Call Next after a successful Transfer) without waiting for debounce TTL.
 */
function releaseCounterActionLock(counterId, actionName = 'action') {
  if (!counterId) return;
  releaseLock(`counter:${counterId}:${actionName}`);
}

module.exports = {
  counterActionLock,
  ticketGenerateLock,
  ticketActionLock,
  acquireLock,
  releaseLock,
  releaseCounterActionLock
};
