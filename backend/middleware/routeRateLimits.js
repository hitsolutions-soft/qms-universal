'use strict';

/**
 * Per-route rate limits for authenticated administrative and resource-heavy endpoints.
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
});

module.exports = {
  RATE_LIMITS,
  rateLimitKey,
  createRouteLimiter,
  backupOperationLimiter: createRouteLimiter(RATE_LIMITS.backupOperation),
  adminOperationLimiter: createRouteLimiter(RATE_LIMITS.adminOperation),
  voiceOperationLimiter: createRouteLimiter(RATE_LIMITS.voiceOperation),
};
