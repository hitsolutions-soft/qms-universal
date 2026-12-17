const jwt = require('jsonwebtoken');
const dal = require('../config/dal');
const { isTransientInfraError } = require('../utils/transientErrors');

const jwtSecretService = require('../services/jwtSecretService');

const getJwtSecret = () => jwtSecretService.getJwtSecret();

// Rate-limiting map for diagnostic auth logs (suppresses repetitive identical logs within window)
const authLogThrottle = new Map();
const AUTH_LOG_INTERVAL_MS = 60000; // Log at most once per 60 seconds per key

const logRateLimitedAuth = (key, logFn) => {
  const now = Date.now();
  const last = authLogThrottle.get(key) || 0;
  if (now - last > AUTH_LOG_INTERVAL_MS) {
    authLogThrottle.set(key, now);
    logFn();
  }
};

// Periodic cleanup of throttle map
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of authLogThrottle.entries()) {
    if (now - v > AUTH_LOG_INTERVAL_MS * 2) {
      authLogThrottle.delete(k);
    }
  }
}, 120000).unref();

// Helper to safely extract token from request
const extractToken = (req) => {
  const authHeader = req.headers['authorization'] || 
                     req.headers['Authorization'] || 
                     req.headers['x-access-token'] || 
                     req.headers['x-auth-token'];
  if (authHeader && typeof authHeader === 'string') {
    const trimmed = authHeader.trim();
    if (trimmed.startsWith('Bearer ') || trimmed.startsWith('bearer ')) {
      return trimmed.substring(7).trim();
    }
    if (!trimmed.includes(' ')) {
      return trimmed;
    }
    return trimmed.split(/\s+/)[1]?.trim() || null;
  }
  if (req.query && req.query.token && typeof req.query.token === 'string') {
    return req.query.token.trim();
  }
  return null;
};

// Token authentication middleware
const authenticateToken = async (req, res, next) => {
  try {
    const token = extractToken(req);

    if (!token || token === 'null' || token === 'undefined' || token === '') {
      return res.status(401).json({
        success: false,
        code: 'AUTH_REQUIRED',
        message: 'Access token required. Please login to continue.'
      });
    }

    const decoded = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
    // Consistent session revocation: always bypass 60-second in-memory user cache across all HTTP methods (including GET)
    const user = await dal.getUserById(decoded.userId, { skipCache: true });

    if (!user) {
      return res.status(401).json({
        success: false,
        code: 'USER_NOT_FOUND',
        message: 'User account not found or removed.'
      });
    }

    if (user.isActive === false || user.is_active === false || user.isDeleted === true || user.is_deleted === true) {
      return res.status(401).json({
        success: false,
        code: 'USER_DISABLED',
        message: 'User account is currently disabled or removed by administrator.'
      });
    }

    // Session Family Explicit Revocation Guard
    if (decoded.familyId && dal && typeof dal.isFamilyRevoked === 'function') {
      const isFamilyRevoked = await dal.isFamilyRevoked(decoded.familyId);
      if (isFamilyRevoked) {
        return res.status(401).json({
          success: false,
          code: 'SESSION_REVOKED',
          message: 'This session has been explicitly logged out. Please login again.'
        });
      }
    }

    // Session Revocation & Password Reset Guard
    const currentTokenVersion = (typeof user.token_version === 'number')
      ? user.token_version
      : ((user.permissions && typeof user.permissions.token_version === 'number') ? user.permissions.token_version : 1);
    const tokenValidAfter = user.token_valid_after || user.permissions?.token_valid_after || 0;

    let isRevoked = false;
    if (decoded.tokenVersion !== undefined) {
      if (decoded.tokenVersion !== currentTokenVersion) {
        isRevoked = true;
      }
    } else {
      // Legacy token issued before session versioning was introduced:
      if (currentTokenVersion > 1 || tokenValidAfter > 0) {
        isRevoked = true;
      } else if (tokenValidAfter && decoded.iat && decoded.iat < tokenValidAfter) {
        isRevoked = true;
      }
    }

    if (isRevoked) {
      return res.status(401).json({
        success: false,
        code: 'TOKEN_REVOKED',
        message: 'Authentication session has been revoked due to password or security update. Please login again.'
      });
    }

    if (user.lockUntil && new Date(user.lockUntil).getTime() > Date.now()) {
      return res.status(423).json({
        success: false,
        code: 'ACCOUNT_LOCKED',
        message: 'Account is temporarily locked. Please try again later.'
      });
    }

    // Enforce server-side idle timeout (8 hours max inactivity)
    const sessionExpiry = user.sessionExpiry || user.session_expiry;
    if (sessionExpiry && new Date(sessionExpiry).getTime() <= Date.now()) {
      return res.status(401).json({
        success: false,
        code: 'IDLE_TIMEOUT',
        message: 'Session timed out due to 8 hours of inactivity. Please login again.'
      });
    }

    // State-mutating user actions (POST/PUT/PATCH/DELETE) bump server-side idle timeout by 8 hours
    // Background polling (GET) does NOT bump session expiry
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && user.id) {
      dal.updateUser(user.id, {
        sessionExpiry: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString()
      }).catch(() => {});
    }

    delete user.password;
    req.user = user;
    next();
  } catch (error) {
    if (isTransientInfraError(error)) {
      return res.status(503).json({
        success: false,
        code: 'SERVICE_UNAVAILABLE',
        message: 'The server is temporarily unavailable. Your session is unchanged.'
      });
    }

    const clientIp = req.ip || req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'client';
    const isExpired = error.name === 'TokenExpiredError';

    if (isExpired) {
      logRateLimitedAuth(`token-expired:${clientIp}:${req.baseUrl || req.path}`, () => {
        console.log(`ℹ️ [Auth] Routine access token expiry on ${req.method} ${req.originalUrl || req.url} from ${clientIp} - awaiting client renewal`);
      });

      return res.status(401).json({
        success: false,
        code: 'TOKEN_EXPIRED',
        isExpired: true,
        message: 'Authentication token has expired. Please refresh session.'
      });
    }

    logRateLimitedAuth(`token-invalid:${clientIp}:${error.message}`, () => {
      console.warn(`⚠️ [Auth] Invalid token on ${req.method} ${req.originalUrl || req.url} from ${clientIp}: ${error.message}`);
    });

    return res.status(401).json({
      success: false,
      code: 'TOKEN_INVALID',
      isExpired: false,
      message: 'Invalid authentication token. Please login again.'
    });
  }
};

// Optional authentication — attaches user if token present but does not block
const optionalAuth = async (req, res, next) => {
  try {
    const token = extractToken(req);

    if (token && token !== 'null' && token !== 'undefined' && token !== '') {
      const decoded = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
      const user = await dal.getUserById(decoded.userId, { skipCache: true });
      if (user && user.isActive !== false && user.is_active !== false && !user.isDeleted && !user.is_deleted) {
        let isRevoked = false;
        if (decoded.familyId && dal && typeof dal.isFamilyRevoked === 'function') {
          if (await dal.isFamilyRevoked(decoded.familyId)) {
            isRevoked = true;
          }
        }
        const currentTokenVersion = (typeof user.token_version === 'number')
          ? user.token_version
          : ((user.permissions && typeof user.permissions.token_version === 'number') ? user.permissions.token_version : 1);
        const tokenValidAfter = user.token_valid_after || user.permissions?.token_valid_after || 0;
        if (!isRevoked) {
          if (decoded.tokenVersion !== undefined) {
            if (decoded.tokenVersion !== currentTokenVersion) isRevoked = true;
          } else {
            if (currentTokenVersion > 1 || tokenValidAfter > 0) isRevoked = true;
            else if (tokenValidAfter && decoded.iat && decoded.iat < tokenValidAfter) isRevoked = true;
          }
        }
        if (!isRevoked && user.lockUntil && new Date(user.lockUntil).getTime() > Date.now()) {
          isRevoked = true;
        }
        const sessionExpiry = user.sessionExpiry || user.session_expiry;
        if (!isRevoked && sessionExpiry && new Date(sessionExpiry).getTime() <= Date.now()) {
          isRevoked = true;
        }
        if (!isRevoked) {
          delete user.password;
          req.user = user;
        }
      }
    }
  } catch (_) {
    // Token invalid or expired — proceed without user
  }
  next();
};

// Admin authorization middleware
const requireAdmin = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      code: 'AUTH_REQUIRED',
      message: 'Authentication required'
    });
  }
  if (req.user.role !== 'admin') {
    return res.status(403).json({
      success: false,
      code: 'INSUFFICIENT_PERMISSIONS',
      message: 'Administrative access required for this operation'
    });
  }
  next();
};

/**
 * Role-based authorization middleware factory.
 * Usage: requireRole('admin', 'operator', 'counter', 'reception')
 * Allows access if the authenticated user has any of the listed roles.
 */
const requireRole = (...roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        code: 'AUTH_REQUIRED',
        message: 'Authentication required'
      });
    }

    if (!roles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        code: 'INSUFFICIENT_PERMISSIONS',
        message: `Access denied. Required role: ${roles.join(' or ')}`
      });
    }

    next();
  };
};

/**
 * Resolve the counter UUID assigned to a user (if any).
 */
function getUserAssignedCounterId(user) {
  if (!user) return null;
  return user.counter_id ||
    user.counterId ||
    user.counter?.id ||
    user.counter?._id ||
    (typeof user.counter === 'string' ? user.counter : null) ||
    null;
}

/**
 * True when the user may operate/read operational data for the given counter.
 * Admins always; assigned counter/operator/reception only for their own counter.
 */
function userCanAccessCounter(user, counterId) {
  if (!user || !counterId) return false;
  if (String(user.role || '').toLowerCase() === 'admin') return true;
  const assigned = getUserAssignedCounterId(user);
  if (!assigned) return false;
  return String(assigned) === String(counterId);
}

/**
 * Counter access authorization middleware.
 * Ensures a counter operator can only operate their assigned counter.
 * Admins bypass this check.
 * Checks counterId from params (:id, :counterId) or body (counterId).
 */
const requireCounterAccess = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      code: 'AUTH_REQUIRED',
      message: 'Authentication required'
    });
  }

  // Admins can operate any counter
  if (req.user.role === 'admin') {
    return next();
  }

  const requestedCounterId = req.params.id || req.params.counterId || req.body?.counterId;
  const userCounterId = getUserAssignedCounterId(req.user);

  if (!requestedCounterId || !userCounterId || userCounterId.toString() !== requestedCounterId.toString()) {
    return res.status(403).json({
      success: false,
      code: 'INSUFFICIENT_PERMISSIONS',
      message: 'Access denied. You are not authorized to operate this counter.'
    });
  }

  next();
};

/**
 * Ensure a ticket-scoped action is only performed by the counter that owns
 * the ticket (assigned_counter_id / current counter), or by an admin.
 * Looks up the ticket by :ticketId or :id.
 */
const requireTicketCounterAccess = async (req, res, next) => {
  try {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        code: 'AUTH_REQUIRED',
        message: 'Authentication required'
      });
    }

    if (String(req.user.role || '').toLowerCase() === 'admin') {
      return next();
    }

    const ticketId = req.params.ticketId || req.params.id;
    if (!ticketId) {
      return res.status(400).json({
        success: false,
        code: 'BAD_REQUEST',
        message: 'Ticket id is required'
      });
    }

    const ticket = await dal.getTicketById(ticketId);
    if (!ticket) {
      return res.status(404).json({
        success: false,
        code: 'NOT_FOUND',
        message: 'Ticket not found'
      });
    }

    const ticketCounterId =
      ticket.assigned_counter_id ||
      ticket.assignedCounterId ||
      ticket.assignedCounter?.id ||
      ticket.assigned_counter?.id ||
      ticket.counter_id ||
      ticket.counterId ||
      null;

    const userCounterId = getUserAssignedCounterId(req.user);

    // Assigned counter operators may only act on tickets bound to their counter.
    // Unassigned operators/reception/counter roles are denied (no general-staff bypass).
    if (!userCounterId || !ticketCounterId || String(userCounterId) !== String(ticketCounterId)) {
      return res.status(403).json({
        success: false,
        code: 'INSUFFICIENT_PERMISSIONS',
        message: 'Access denied. You are not authorized to operate this ticket.'
      });
    }

    req.ticket = ticket;
    return next();
  } catch (err) {
    console.error('requireTicketCounterAccess error:', err.message);
    return res.status(500).json({
      success: false,
      code: 'SERVER_ERROR',
      message: 'Failed to authorize ticket access'
    });
  }
};

module.exports = {
  authenticate: authenticateToken,
  authenticateToken,
  optionalAuth,
  requireAdmin,
  requireRole,
  requireCounterAccess,
  requireTicketCounterAccess,
  getUserAssignedCounterId,
  userCanAccessCounter
};