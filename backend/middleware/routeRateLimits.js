'use strict';

/**
 * Per-route rate limits for administrative, resource-heavy and frequently polled endpoints.
 *
 * The limiters run BEFORE authenticateToken, so token verification and the admin check are
 * themselves rate-limited (an unauthenticated flood cannot hammer authorization). At that point
 * no user is known, so buckets are keyed by client IP (each counter PC has its own; windows on
 * the server PC share 127.0.0.1, which the limits allow for). A req.user set by earlier
 * middleware is used when present. Limits sit far above legitimate use and exist to stop
 * runaway clients or a stolen admin token from hammering backup/restore, queue wipes, or audio
 * generation.
 */
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

function rateLimitKey(req) {
  const user = req.user;
  const userId = user && (user.id || user._id || user.userId || user.username);
  if (userId !== undefined && userId !== null && String(userId) !== '') {
    return `user:${String(userId)}`;
  }
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
  return `ip:${ipKeyGenerator(ip)}`;
}

function createRouteLimiter({ name, windowMs, limit }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: rateLimitKey,
    handler: (req, res) => {
      res.status(429).json({
        success: false,
        code: 'RATE_LIMITED',
        error: `Too many ${name} requests. Please wait and try again.`,
      });
    },
  });
}

const RATE_LIMITS = Object.freeze({
  backupOperation: Object.freeze({ name: 'backup/restore', windowMs: 15 * 60 * 1000, limit: 10 }),
  adminOperation: Object.freeze({ name: 'administrative', windowMs: 60 * 1000, limit: 30 }),
  voiceOperation: Object.freeze({ name: 'voice announcement', windowMs: 60 * 1000, limit: 600 }),
  // Polled about once a second by db-error.html/Electron readiness checks; several windows on the
  // server PC share 127.0.0.1, so allow 20 requests/second per IP.
  healthCheck: Object.freeze({ name: 'health check', windowMs: 60 * 1000, limit: 1200 }),
  // Ticket printing, print-job reserve/complete/reconcile and receipt rendering (5/second per IP).
  printOperation: Object.freeze({ name: 'printing', windowMs: 60 * 1000, limit: 300 }),
  // Video/audio playback issues many HTTP range requests per item; display screens share an IP.
  mediaStream: Object.freeze({ name: 'media stream', windowMs: 60 * 1000, limit: 1200 }),
});

module.exports = {
  RATE_LIMITS,
  rateLimitKey,
  createRouteLimiter,
  backupOperationLimiter: createRouteLimiter(RATE_LIMITS.backupOperation),
  adminOperationLimiter: createRouteLimiter(RATE_LIMITS.adminOperation),
  voiceOperationLimiter: createRouteLimiter(RATE_LIMITS.voiceOperation),
  healthCheckLimiter: createRouteLimiter(RATE_LIMITS.healthCheck),
  printOperationLimiter: createRouteLimiter(RATE_LIMITS.printOperation),
  mediaStreamLimiter: createRouteLimiter(RATE_LIMITS.mediaStream),
};
