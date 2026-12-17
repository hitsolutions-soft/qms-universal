const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const dal = require('../config/dal');
const credentialVault = require('../utils/credentialVault');
const { emitPublicCounterUpdated } = require('../utils/counterDisplayPayload');
const { authenticateToken, requireAdmin, userCanAccessCounter } = require('../middleware/auth');
const { isTransientInfraError } = require('../utils/transientErrors');
const { isRenewableStationSession, resolveRefreshAbsoluteExpiry } = require('../utils/sessionPolicy');
const { hashRefreshProof } = require('../utils/refreshProof');
const router = express.Router();
const LoginLockoutService = require('../services/loginLockoutService');
const loginLockout = () => new LoginLockoutService(dal.pool);
router.get('/login-lockout-settings', (req,res) => {
  res.set('Cache-Control','no-store');
  res.sendFile(require('path').join(__dirname,'../views/login-lockout-settings.html'));
});
router.get('/login-policy', authenticateToken, requireAdmin, async(req,res) => {
  try { res.set('Cache-Control','no-store');res.json(await loginLockout().policy()); }
  catch(e){res.status(503).json({message:'Login policy unavailable; check server migration logs.'});}
});
router.put('/login-policy', authenticateToken, requireAdmin, async(req,res) => {
  try {res.json(await loginLockout().save(req.body,req.user.id));}
  catch(e){res.status(e.status||503).json({message:e.status===400?e.message:'Unable to save login policy.'});}
});
router.get('/login-policy-readiness',async(req,res)=>{
  if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress))return res.sendStatus(403);
  try {await loginLockout().policy();res.json({ready:true,patch:'login-lockout-v1'});}
  catch(e){res.status(503).json({ready:false});}
});

const jwtSecretService = require('../services/jwtSecretService');

const getJwtSecret = () => jwtSecretService.getJwtSecret();
const getJwtRefreshSecret = () => jwtSecretService.getJwtRefreshSecret();

// Generate tokens: default 15m access lifetime (short-lived) and 7d absolute bounded revocable refresh
const generateTokens = (user, existingAbsoluteExpiry = null, existingFamilyId = null) => {
  const familyId = existingFamilyId || crypto.randomBytes(16).toString('hex');
  const absoluteExpiry = existingAbsoluteExpiry || (Date.now() + 7 * 24 * 60 * 60 * 1000);
  
  // Calculate remaining seconds until absoluteExpiry for the refresh token JWT
  const remainingSeconds = Math.max(1, Math.floor((absoluteExpiry - Date.now()) / 1000));
  const refreshExpiresIn = Math.min(remainingSeconds, 7 * 24 * 60 * 60);

  const tokenVersion = (typeof user.token_version === 'number')
    ? user.token_version
    : ((user.permissions && typeof user.permissions.token_version === 'number') ? user.permissions.token_version : 1);

  const dispenserId = user.dispenser_id || user.dispenserId || user.dispenser?.id || user.dispenser?._id || null;
  const dispenserCode = user.dispenser?.dispenser_id || user.dispenser?.dispenserId || null;
  const counterId = user.counter_id || user.counterId || user.counter?.id || user.counter?._id || null;

  const accessToken = jwt.sign(
    {
      userId: user.id || user._id,
      username: user.username,
      role: user.role,
      dispenserId,
      dispenserCode,
      counterId,
      tokenVersion,
      familyId
    },
    getJwtSecret(),
    { algorithm: 'HS256', expiresIn: process.env.JWT_EXPIRES_IN || '15m' }
  );

  const refreshToken = jwt.sign(
    {
      userId: user.id || user._id,
      familyId,
      absoluteExpiry,
      tokenVersion,
      jti: crypto.randomBytes(16).toString('hex')
    },
    getJwtRefreshSecret(),
    { algorithm: 'HS256', expiresIn: refreshExpiresIn }
  );

  return { accessToken, refreshToken, absoluteExpiry, familyId };
};


// Universal login for all components
router.post('/login', async (req, res) => {
  try {
    const { username, password, component } = req.body;
    const boundLoginToken = (req.body.loginToken || req.body.operatorLoginToken || '').toString().trim() || null;

    console.log(`🔐 Login attempt: ${username} for ${component}${boundLoginToken ? ' (bound link)' : ''}`);

    if (!username || !password) {
      return res.status(400).json({
        success: false,
        message: 'Username and password are required'
      });
    }

    // Dedicated counter/dispenser-login link path: resolve opaque token BEFORE issuing any session.
    // Invalid/reset/disabled links return unavailable — never fall through to admin/general login.
    let boundCounter = null;
    let boundDispenser = null;
    if (component === 'counter' && boundLoginToken) {
      boundCounter = typeof dal.getCounterByOperatorLoginToken === 'function'
        ? await dal.getCounterByOperatorLoginToken(boundLoginToken)
        : null;
      if (!boundCounter || boundCounter.isDeleted) {
        return res.status(404).json({
          success: false,
          code: 'COUNTER_LOGIN_UNAVAILABLE',
          message: 'This counter login link is unavailable or has been reset.'
        });
      }
      if (boundCounter.enabled === false || boundCounter.status === 'disabled') {
        return res.status(403).json({
          success: false,
          code: 'COUNTER_LOGIN_UNAVAILABLE',
          message: 'This counter is currently disabled. Login is unavailable.'
        });
      }
    }
    if (component === 'dispenser' && boundLoginToken) {
      boundDispenser = typeof dal.getDispenserByDeviceLoginToken === 'function'
        ? await dal.getDispenserByDeviceLoginToken(boundLoginToken)
        : null;
      if (!boundDispenser || boundDispenser.isDeleted) {
        return res.status(404).json({
          success: false,
          code: 'DISPENSER_LOGIN_UNAVAILABLE',
          message: 'This dispenser login link is unavailable or has been reset.'
        });
      }
      if (boundDispenser.enabled === false) {
        return res.status(403).json({
          success: false,
          code: 'DISPENSER_LOGIN_UNAVAILABLE',
          message: 'This dispenser is currently disabled. Login is unavailable.'
        });
      }
    }

    // Look up user — getUserByUsername returns password hash for auth
    let user = await dal.getUserByUsername(username);

    if (!user) {
      console.log('❌ User not found:', username);
      return res.status(401).json({
        success: false,
        message: 'Invalid username or password'
      });
    }

    // Check if account or device is disabled or deleted
    if (user.isActive === false || user.is_active === false || user.isDeleted === true || user.is_deleted === true) {
      return res.status(403).json({
        success: false,
        message: 'This account or device is currently disabled or removed by administrator. Access denied.'
      });
    }

    // Check associated counter status
    if (user.counter_id || user.counter) {
      const counter = await dal.getCounterById(user.counter_id || user.counter?.id || user.counter);
      if (counter) {
        if (counter.isDeleted) {
          return res.status(403).json({
            success: false,
            message: 'This counter has been removed by administrator.'
          });
        }
        if (counter.enabled === false || counter.status === 'disabled') {
          return res.status(403).json({
            success: false,
            message: 'This counter is currently disabled by administrator. Access denied.'
          });
        }
      }
    }

    // Check associated dispenser status
    if (user.dispenser_id || user.dispenser) {
      const dispenser = await dal.getDispenserById(user.dispenser_id || user.dispenser?.id || user.dispenser);
      if (dispenser) {
        if (dispenser.isDeleted) {
          return res.status(403).json({
            success: false,
            message: 'This dispenser has been removed by administrator.'
          });
        }
        if (dispenser.enabled === false) {
          return res.status(403).json({
            success: false,
            message: 'This dispenser is currently disabled by administrator. Access denied.'
          });
        }
      }
    }

    // Serialize password verification and failed-attempt accounting on the user row.
    const passwordResult = await loginLockout().verify(user.id,password);
    if(!passwordResult.valid) {
      if(passwordResult.locked) {
        res.set('Retry-After',String(passwordResult.retryAfterSeconds));
        return res.status(423).json({success:false,code:'ACCOUNT_LOCKED',...passwordResult});
      }
      return res.status(401).json({success:false,message:'Invalid username or password'});
    }

    // Check component-specific access — BEFORE issuing tokens
    let hasAccess = false;
    let redirectPath = '/';

    switch (component) {
      case 'admin':
        hasAccess = user.role === 'admin';
        redirectPath = '/admin';
        break;
      case 'counter': {
        // Counter-login endpoint must never mint an administrator session.
        // Admins use /login/admin (component: 'admin') exclusively.
        if (user.role === 'admin') {
          return res.status(403).json({
            success: false,
            code: 'ADMIN_USE_ADMIN_LOGIN',
            message: 'Administrator accounts must sign in through the Admin login.'
          });
        }

        const allowedCounterRoles = ['operator', 'counter', 'reception'];
        if (!allowedCounterRoles.includes(user.role)) {
          return res.status(403).json({
            success: false,
            message: 'Access denied for this component'
          });
        }

        const assignedCounterId = user.counter_id || user.counterId || user.counter?.id || user.counter?._id ||
          (typeof user.counter === 'string' ? user.counter : null);

        if (boundCounter) {
          // Strict counter-bound authentication: credentials must belong to THIS link's counter
          if (!assignedCounterId || String(assignedCounterId) !== String(boundCounter.id || boundCounter._id)) {
            console.log(`🛑 Counter-bound login rejected: ${username} not assigned to counter ${boundCounter.id}`);
            return res.status(403).json({
              success: false,
              code: 'COUNTER_ASSIGNMENT_MISMATCH',
              message: 'These credentials are not authorized for this counter.'
            });
          }
          hasAccess = true;
          redirectPath = `/counter/${boundCounter.id || boundCounter._id}`;
        } else {
          // Unbound /login/counter (no opaque token): still counter-role only, land on assigned desk
          if (!assignedCounterId) {
            return res.status(403).json({
              success: false,
              message: 'This account is not assigned to a counter.'
            });
          }
          hasAccess = true;
          redirectPath = `/counter/${assignedCounterId}`;
        }
        break;
      }
      case 'dispenser': {
        // Dispenser-login endpoint must never mint an administrator session on a kiosk link.
        if (user.role === 'admin') {
          return res.status(403).json({
            success: false,
            code: 'ADMIN_USE_ADMIN_LOGIN',
            message: 'Administrator accounts must sign in through the Admin login.'
          });
        }

        const allowedDispenserRoles = ['dispenser', 'reception'];
        const canGenerate = Boolean(user.permissions?.canGenerateTickets);
        if (!allowedDispenserRoles.includes(user.role) && !canGenerate) {
          return res.status(403).json({
            success: false,
            message: 'Access denied for this component'
          });
        }

        const assignedDispenserId = user.dispenser_id || user.dispenserId || user.dispenser?.id || user.dispenser?._id ||
          (typeof user.dispenser === 'string' ? user.dispenser : null);
        const assignedDispenserCode = user.dispenser?.dispenserId || user.dispenser?.dispenser_id || null;

        if (boundDispenser) {
          const boundId = String(boundDispenser.id || boundDispenser._id);
          const boundCode = String(boundDispenser.dispenserId || boundDispenser.dispenser_id || '').toLowerCase();
          const matchesBound =
            (assignedDispenserId && String(assignedDispenserId) === boundId) ||
            (assignedDispenserCode && boundCode && String(assignedDispenserCode).toLowerCase() === boundCode);
          if (!matchesBound) {
            console.log(`🛑 Dispenser-bound login rejected: ${username} not assigned to dispenser ${boundDispenser.dispenserId}`);
            return res.status(403).json({
              success: false,
              code: 'DISPENSER_ASSIGNMENT_MISMATCH',
              message: 'These credentials are not authorized for this dispenser.'
            });
          }
          hasAccess = true;
          redirectPath = `/dispenser/${boundDispenser.dispenserId}`;
        } else {
          if (!assignedDispenserId && user.role === 'dispenser') {
            return res.status(403).json({
              success: false,
              message: 'This account is not assigned to a dispenser.'
            });
          }
          hasAccess = true;
          redirectPath = assignedDispenserCode
            ? `/dispenser/${assignedDispenserCode}`
            : (user.dispenser?.dispenserId ? `/dispenser/${user.dispenser.dispenserId}` : '/dispenser');
        }
        break;
      }
      case 'waiting':
        hasAccess = ['admin', 'display', 'reception'].includes(user.role);
        redirectPath = '/waiting';
        break;
      case 'display':
        hasAccess = ['admin', 'display', 'reception'].includes(user.role);
        redirectPath = '/display/main';
        break;
      case 'reception':
        hasAccess = ['admin', 'reception', 'operator'].includes(user.role);
        redirectPath = '/reception';
        break;
      case undefined:
      case null:
      case '':
      case 'general': {
        if (boundCounter || boundDispenser) {
          hasAccess = false;
          break;
        }
        hasAccess = true;
        if (user.role === 'admin') redirectPath = '/admin';
        else if (['operator', 'counter'].includes(user.role)) {
          const cid = user.counter_id || user.counterId || user.counter?.id || user.counter?._id || null;
          if (!cid) {
            return res.status(403).json({
              success: false,
              message: 'This account is not assigned to a counter.'
            });
          }
          redirectPath = `/counter/${cid}`;
        } else if (user.role === 'dispenser') {
          const did = user.dispenser_id || user.dispenserId || user.dispenser?.id || user.dispenser?._id || null;
          const dcode = user.dispenser?.dispenserId || user.dispenser?.dispenser_id || null;
          if (!did && !dcode) {
            return res.status(403).json({
              success: false,
              message: 'This account is not assigned to a dispenser.'
            });
          }
          redirectPath = dcode ? `/dispenser/${dcode}` : '/dispenser';
        } else if (user.role === 'display') {
          redirectPath = '/waiting';
        } else if (user.role === 'reception') {
          redirectPath = '/reception';
        }
        break;
      }
      default:
        hasAccess = false;
    }

    if (!hasAccess) {
      console.log(`❌ Access denied for ${user.role} to ${component}`);
      return res.status(403).json({
        success: false,
        message: 'Access denied for this component'
      });
    }

    // Successful authorization: NOW issue session tokens
    const now = new Date();
    const sessionExpiry = new Date(Date.now() + 8 * 60 * 60 * 1000);
    const { accessToken, refreshToken, absoluteExpiry, familyId } = generateTokens(user);

    try {
      await dal.updateUser(user.id, {
        lastLogin: now.toISOString(),
        sessionExpiry: sessionExpiry.toISOString()
      });
    } catch (metaErr) {
      console.warn('⚠️ Could not update user login timestamp:', metaErr.message);
    }

    try {
      const userAgent = req.headers['user-agent'] || null;
      const ipAddress = req.ip || req.socket.remoteAddress || null;
      await dal.addRefreshToken(user.id, refreshToken, new Date(absoluteExpiry).toISOString(), userAgent, ipAddress, familyId);
    } catch (refErr) {
      console.warn('⚠️ Could not persist refresh token:', refErr.message);
    }

    console.log(`✅ Login successful: ${username} (${user.role})`);

    const counterId = user.counter_id || user.counterId || user.counter?.id || user.counter?._id || (typeof user.counter === 'string' ? user.counter : null);
    const departmentId = user.department_id || user.departmentId || user.department?.id || user.department?._id || (typeof user.department === 'string' ? user.department : null);
    const dispenserId = user.dispenser_id || user.dispenserId || user.dispenser?.id || user.dispenser?._id || (typeof user.dispenser === 'string' ? user.dispenser : null);

    res.json({
      success: true,
      message: 'Login successful',
      user: {
        id: user.id,
        _id: user.id,
        username: user.username,
        role: user.role,
        counter: user.counter,
        counterId: counterId,
        counter_id: counterId,
        dispenser: user.dispenser,
        dispenserId: dispenserId,
        department: user.department,
        departmentId: departmentId,
        permissions: user.permissions,
        isActive: user.isActive !== false && user.is_active !== false
      },
      redirectPath,
      accessToken,
      refreshToken,
      ...(boundCounter && boundLoginToken
        ? { operatorLoginToken: boundLoginToken, loginPath: `/login/counter?t=${encodeURIComponent(boundLoginToken)}` }
        : {}),
      ...(boundDispenser && boundLoginToken
        ? { deviceLoginToken: boundLoginToken, loginPath: `/login/dispenser?t=${encodeURIComponent(boundLoginToken)}` }
        : {})
    });

  } catch (error) {
    console.error('❌ Login error:', error);
    if (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE') {
      return res.status(503).json({
        success: false,
        error: error.message || 'Database unavailable: local database is not connected',
        code: 'SERVICE_UNAVAILABLE'
      });
    }
    res.status(500).json({
      success: false,
      message: 'Server error during login. Please try again.'
    });
  }
});

// GET /api/auth/validate - Validate current access token
router.get('/validate', authenticateToken, (req, res) => {
  res.json({
    valid: true,
    user: req.user
  });
});

// POST /api/auth/activity - Heartbeat pulse for genuine user input (throttled to 2-5m from client)
router.post('/activity', authenticateToken, async (req, res) => {
  try {
    const newExpiry = new Date(Date.now() + 8 * 60 * 60 * 1000);
    await dal.updateUser(req.user.id, {
      sessionExpiry: newExpiry.toISOString()
    });
    res.json({ success: true, sessionExpiry: newExpiry.toISOString() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/auth/ui-preferences
 * Returns the authenticated user's UI appearance prefs.
 * Optional ?counterId=UUID includes that counter's appearance (authorized).
 * Identity always comes from JWT (req.user.id) — never from a client-supplied user id.
 */
router.get('/ui-preferences', authenticateToken, async (req, res) => {
  try {
    const prefs = await dal.getUserUiPreferences(req.user.id);
    const counterId = req.query.counterId || req.query.counter_id || null;
    let counterAppearance = null;
    if (counterId) {
      if (!userCanAccessCounter(req.user, counterId)) {
        return res.status(403).json({
          success: false,
          code: 'INSUFFICIENT_PERMISSIONS',
          message: 'Access denied. You are not authorized for this counter preference.'
        });
      }
      counterAppearance = prefs.counters[String(counterId)] || 'light';
    }
    res.json({
      success: true,
      preferences: {
        admin: prefs.admin || 'light',
        counters: prefs.counters || {},
        ...(counterId ? { counterId: String(counterId), counterAppearance } : {})
      }
    });
  } catch (err) {
    console.error('GET /auth/ui-preferences error:', err.message);
    res.status(500).json({ success: false, error: err.message || 'Failed to load preferences' });
  }
});

/**
 * PUT /api/auth/ui-preferences
 * Body: { scope: 'admin'|'counter', appearance, counterId?: uuid }
 * Admin: light, dark, navy, teal, or system. Counter operators: light, dark, or system.
 * Resolves user from JWT. Counter scope requires authorization for that counter UUID.
 */
router.put('/ui-preferences', authenticateToken, async (req, res) => {
  try {
    const scope = String(req.body?.scope || '').toLowerCase();
    const appearance = req.body?.appearance;
    const counterId = req.body?.counterId || req.body?.counter_id || null;

    // Reject attempts to set preferences for another user
    if (req.body?.userId || req.body?.user_id) {
      return res.status(400).json({
        success: false,
        code: 'USER_ID_NOT_ALLOWED',
        message: 'userId must not be supplied. Preferences are bound to the authenticated session.'
      });
    }

    if (scope === 'counter') {
      if (!userCanAccessCounter(req.user, counterId)) {
        return res.status(403).json({
          success: false,
          code: 'INSUFFICIENT_PERMISSIONS',
          message: 'Access denied. You cannot change another counter’s appearance preference.'
        });
      }
    } else if (scope === 'admin') {
      // Admin UI preference: any authenticated user may set their own admin-shell appearance.
      // (Operators typically use counter scope; admins use this for Admin Dashboard.)
    } else {
      return res.status(400).json({
        success: false,
        code: 'INVALID_SCOPE',
        message: 'scope must be admin or counter'
      });
    }

    const updated = await dal.setUserUiAppearance(req.user.id, {
      scope,
      counterId: scope === 'counter' ? counterId : null,
      appearance
    });

    if (!updated) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    res.json({
      success: true,
      preferences: updated,
      applied: {
        scope,
        appearance: String(appearance || '').toLowerCase(),
        ...(scope === 'counter' ? { counterId: String(counterId) } : {})
      }
    });
  } catch (err) {
    const status = err.status || 500;
    console.error('PUT /auth/ui-preferences error:', err.message);
    res.status(status).json({
      success: false,
      code: err.code || 'PREFERENCE_SAVE_FAILED',
      error: err.message || 'Failed to save preference'
    });
  }
});

// GET /api/auth/users - Get all users
router.get('/users', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { role, counterId, departmentId, status, search } = req.query;
    const filter = {};
    if (role) filter.role = role;
    if (counterId) filter.counterId = counterId;
    if (departmentId) filter.departmentId = departmentId;
    if (status === 'active') filter.isActive = true;
    if (status === 'disabled') filter.isActive = false;
    if (search) filter.search = search;

    const users = await dal.getUsers(filter);
    res.json({
      success: true,
      users
    });
  } catch (error) {
    console.error('Get users error:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching users from database'
    });
  }
});

// POST /api/auth/users - Create user
router.post('/users', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { username, password, role, counterId, departmentId, permissions } = req.body;

    if (!username || !password) {
      return res.status(400).json({
        success: false,
        message: 'Username and password are required'
      });
    }

    const existingUser = await dal.getUserByUsername(username);
    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: 'Username already exists. Please choose a different username.'
      });
    }

    if (counterId && (role === 'counter' || role === 'operator')) {
      const existingCounterUsers = await dal.getUsers({ counterId });
      const activeClaim = existingCounterUsers.find(u => (u.isActive || u.is_active) && !u.isDeleted && !u.is_deleted);
      if (activeClaim) {
        return res.status(400).json({
          success: false,
          message: `Counter station is already assigned to active operator '${activeClaim.username}'. Please reassign or detach that operator first.`
        });
      }
    }

    const hashedPassword = await bcrypt.hash(password, 12);
    const encryptedPassword = credentialVault.encrypt(password);
    const created = await dal.createUser({
      username: username.trim(),
      password: hashedPassword,
      encryptedPassword,
      role: role || 'operator',
      counterId: (role === 'counter' || role === 'operator') && counterId ? counterId : null,
      departmentId: departmentId || null,
      permissions: permissions || {},
      isActive: true
    });

    const io = req.app.get('io');
    if (io) {
      io.emit('user-created', created);
      io.emit('user-updated', created);
    }

    res.status(201).json({
      success: true,
      message: 'User created successfully',
      user: created
    });
  } catch (error) {
    console.error('Create user error:', error);
    if (error.code === '23505') {
      if (error.constraint === 'users_username_key' || error.detail?.includes('(username)')) {
        return res.status(400).json({
          success: false,
          code: 'USERNAME_EXISTS',
          message: 'Username already exists. Please choose a different username.'
        });
      }
      return res.status(400).json({
        success: false,
        code: 'COUNTER_ALREADY_ASSIGNED',
        message: 'This counter station is already assigned to another active operator.'
      });
    }
    res.status(400).json({
      success: false,
      message: 'Error creating user: ' + error.message
    });
  }
});

// PUT /api/auth/users/:id - Update user
router.put('/users/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { username, role, counterId, counter_id, departmentId, department_id, permissions, password } = req.body;
    const userId = req.params.id;

    const existingUser = await dal.getUserById(userId);
    if (!existingUser) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    const updates = {};
    if (role !== undefined) updates.role = role;
    if (permissions !== undefined) {
      const cleanPerms = (typeof permissions === 'object' && permissions !== null) ? { ...permissions } : {};
      delete cleanPerms.token_valid_after;
      delete cleanPerms.token_version;
      delete cleanPerms.tokenVersion;
      delete cleanPerms.session_version;
      delete cleanPerms.pwdVersion;
      updates.permissions = cleanPerms;
    }
    if (username) updates.username = username.trim();

    const targetCounterId = counterId !== undefined ? counterId : (counter_id !== undefined ? counter_id : undefined);
    if (targetCounterId !== undefined) {
      // Clinical State Guard: Cannot reassign or detach operator while counter is actively serving an applicant
      if (existingUser.counter_id && targetCounterId !== existingUser.counter_id) {
        const currentCounter = await dal.getCounterById(existingUser.counter_id);
        if (currentCounter && (currentCounter.currentTicket || currentCounter.current_ticket_id || currentCounter.status === 'busy')) {
          return res.status(400).json({
            success: false,
            code: 'COUNTER_BUSY',
            message: `Cannot reassign or detach operator while their assigned Counter #${currentCounter.counterNumber} is actively serving an applicant. Please complete or transfer the active ticket first.`
          });
        }
      }

      if (targetCounterId) {
        const existingCounterUsers = await dal.getUsers({ counterId: targetCounterId });
        const activeClaim = existingCounterUsers.find(u => String(u.id) !== String(userId) && (u.isActive || u.is_active) && !u.isDeleted && !u.is_deleted);
        if (activeClaim) {
          return res.status(400).json({
            success: false,
            message: `Counter station is already assigned to active operator '${activeClaim.username}'. Please reassign or detach that operator first.`
          });
        }
        updates.counterId = targetCounterId;
      } else {
        updates.counterId = null;
      }
    }

    const targetDeptId = departmentId !== undefined ? departmentId : (department_id !== undefined ? department_id : undefined);
    if (targetDeptId !== undefined) {
      updates.departmentId = targetDeptId || null;
    }

    const explicitPassword = password && String(password).trim() !== '' ? String(password).trim() : null;
    if (explicitPassword) {
      updates.password = await bcrypt.hash(explicitPassword, 12);
      updates.encryptedPassword = credentialVault.encrypt(explicitPassword);
    }

    const updated = await dal.updateUser(userId, updates);
    if (!updated) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Keep dispenser device-table plaintext aligned with the login hash so the
    // admin kiosk UI never shows a stale secret after an authorized user edit.
    if (explicitPassword) {
      const dispenserRowId = updated.dispenser_id || updated.dispenserId || existingUser.dispenser_id || existingUser.dispenserId;
      if (dispenserRowId && typeof dal.updateDispenser === 'function') {
        try {
          await dal.updateDispenser(dispenserRowId, {
            password: explicitPassword,
            allowPasswordChange: true
          });
        } catch (syncErr) {
          console.warn('⚠️ Could not align dispenser device password after user update:', syncErr.message);
        }
      }
    }

    const io = req.app.get('io');
    if (io) {
      io.emit('user-updated', updated);
      if (updates.password || (updates.role && updates.role !== existingUser.role)) {
        await dal.revokeAllUserRefreshTokens(userId).catch(() => {});
        io.in(`user-${userId}`).emit('user-session-revoked', { userId, reason: updates.password ? 'password_reset' : 'role_changed' });
        io.in(`user-${userId}`).disconnectSockets(true);
      }
    }

    res.json({
      success: true,
      message: 'User updated successfully',
      user: updated
    });
  } catch (error) {
    console.error('Update user error:', error);
    if (error.code === 'LAST_ADMIN_PROTECTED' || error.status === 400) {
      return res.status(400).json({
        success: false,
        code: error.code || 'BAD_REQUEST',
        message: error.message
      });
    }
    if (error.code === '23505') {
      if (error.constraint === 'users_username_key' || error.detail?.includes('(username)')) {
        return res.status(400).json({
          success: false,
          code: 'USERNAME_EXISTS',
          message: 'Username already exists. Please choose a different username.'
        });
      }
      return res.status(400).json({
        success: false,
        code: 'COUNTER_ALREADY_ASSIGNED',
        message: 'This counter station is already assigned to another active operator.'
      });
    }
    res.status(400).json({
      success: false,
      message: 'Error updating user: ' + error.message
    });
  }
});

// PATCH /api/auth/users/:id/status - Toggle user active status
router.patch('/users/:id/status', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { isActive } = req.body;
    const targetUserId = req.params.id;

    const existingUser = await dal.getUserById(targetUserId);
    if (!existingUser) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Clinical State Guard: Cannot deactivate operator while counter is actively serving an applicant
    if (!Boolean(isActive) && existingUser.counter_id) {
      const currentCounter = await dal.getCounterById(existingUser.counter_id);
      if (currentCounter && (currentCounter.currentTicket || currentCounter.current_ticket_id || currentCounter.status === 'busy')) {
        return res.status(400).json({
          success: false,
          code: 'COUNTER_BUSY',
          message: `Cannot deactivate operator while their assigned Counter #${currentCounter.counterNumber} is actively serving an applicant. Please complete or transfer the active ticket first.`
        });
      }
    }

    const updated = await dal.updateUser(targetUserId, { isActive: Boolean(isActive) });

    if (!updated) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    const io = req.app.get('io');
    if (io) {
      io.emit('user-status-changed', { userId: updated.id, isActive: updated.isActive });
      io.emit('user-updated', updated);
      if (!updated.isActive) {
        await dal.revokeAllUserRefreshTokens(updated.id).catch(() => {});
        io.in(`user-${updated.id}`).emit('user-session-revoked', { userId: updated.id, reason: 'account_disabled' });
        io.in(`user-${updated.id}`).disconnectSockets(true);
      }
    }

    res.json({
      success: true,
      message: `User ${updated.isActive ? 'enabled' : 'disabled'} successfully`,
      user: updated
    });
  } catch (error) {
    console.error('Toggle status error:', error);
    if (error.code === 'LAST_ADMIN_PROTECTED' || error.status === 400) {
      return res.status(400).json({
        success: false,
        code: error.code || 'BAD_REQUEST',
        message: error.message
      });
    }
    res.status(500).json({
      success: false,
      message: 'Error updating account status: ' + error.message
    });
  }
});

// POST /api/auth/users/:id/reset-password - Reset password
router.post('/users/:id/reset-password', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { password } = req.body;
    if (!password || password.trim().length < 4) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 4 characters long'
      });
    }

    const explicitPassword = String(password).trim();
    const hashedPassword = await bcrypt.hash(explicitPassword, 12);
    const encryptedPassword = credentialVault.encrypt(explicitPassword);
    const updated = await dal.updateUser(req.params.id, {
      password: hashedPassword,
      encryptedPassword,
      loginAttempts: 0,
      lockUntil: null
    });

    if (!updated) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    const dispenserRowId = updated.dispenser_id || updated.dispenserId;
    if (dispenserRowId && typeof dal.updateDispenser === 'function') {
      try {
        await dal.updateDispenser(dispenserRowId, {
          password: explicitPassword,
          allowPasswordChange: true
        });
      } catch (syncErr) {
        console.warn('⚠️ Could not align dispenser device password after reset:', syncErr.message);
      }
    }

    const io = req.app.get('io');
    if (io) {
      await dal.revokeAllUserRefreshTokens(updated.id).catch(() => {});
      io.in(`user-${updated.id}`).emit('user-session-revoked', { userId: updated.id, reason: 'password_reset' });
      io.in(`user-${updated.id}`).disconnectSockets(true);
      io.emit('user-updated', updated);
    }

    res.json({
      success: true,
      message: 'Password reset successfully',
      user: updated
    });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({
      success: false,
      message: 'Error resetting password'
    });
  }
});

// Per-admin rate limit map for sensitive credential reveal re-authentication
const revealPasswordRateLimit = new Map();
const REVEAL_MAX_FAILURES = 5;
const REVEAL_LOCK_WINDOW_MS = 15 * 60 * 1000;

function checkRevealRateLimit(key) {
  const now = Date.now();
  const entry = revealPasswordRateLimit.get(key);
  if (!entry) return { allowed: true };
  if (entry.lockUntil && entry.lockUntil > now) {
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((entry.lockUntil - now) / 1000)) };
  }
  if (entry.lockUntil && entry.lockUntil <= now) {
    revealPasswordRateLimit.delete(key);
  }
  return { allowed: true };
}

function recordRevealFailure(key) {
  const now = Date.now();
  const entry = revealPasswordRateLimit.get(key) || { count: 0, lockUntil: 0 };
  entry.count += 1;
  if (entry.count >= REVEAL_MAX_FAILURES) {
    entry.lockUntil = now + REVEAL_LOCK_WINDOW_MS;
  }
  revealPasswordRateLimit.set(key, entry);
  return entry;
}

// POST /api/auth/users/:id/reveal-password - Admin re-auth reveal of user password
router.post('/users/:id/reveal-password', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { adminPassword } = req.body || {};
    const adminUserId = req.user.id || req.user.userId;
    const rateKey = `reveal:${adminUserId || req.ip || 'unknown'}`;
    const rateCheck = checkRevealRateLimit(rateKey);
    if (!rateCheck.allowed) {
      res.set('Retry-After', String(rateCheck.retryAfterSeconds));
      return res.status(429).json({
        success: false,
        code: 'REAUTH_RATE_LIMITED',
        retryAfterSeconds: rateCheck.retryAfterSeconds,
        message: 'Too many failed password verification attempts. Please wait before trying again.'
      });
    }

    const adminUser = await dal.getUserByIdWithPassword(adminUserId) || await dal.getUserByUsername(req.user.username);

    if (!adminPassword || typeof adminPassword !== 'string' || !adminUser || !adminUser.password) {
      recordRevealFailure(rateKey);
      await dal.createActivity({
        action: 'CREDENTIAL_REVEAL_DENIED',
        details: `Admin re-authentication missing for reveal attempt on User ${req.params.id}`,
        user: req.user
      });
      return res.status(401).json({
        success: false,
        code: 'REAUTH_FAILED',
        message: 'Administrator password verification failed.'
      });
    }

    const isValid = await bcrypt.compare(adminPassword, adminUser.password);
    if (!isValid) {
      const state = recordRevealFailure(rateKey);
      await dal.createActivity({
        action: 'CREDENTIAL_REVEAL_DENIED',
        details: `Admin re-authentication invalid password for reveal attempt on User ${req.params.id}`,
        user: req.user
      });
      if (state.lockUntil && state.lockUntil > Date.now()) {
        const retryAfterSeconds = Math.max(1, Math.ceil((state.lockUntil - Date.now()) / 1000));
        res.set('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({
          success: false,
          code: 'REAUTH_RATE_LIMITED',
          retryAfterSeconds,
          message: 'Too many failed password verification attempts. Please wait before trying again.'
        });
      }
      return res.status(401).json({
        success: false,
        code: 'REAUTH_FAILED',
        message: 'Administrator password verification failed.'
      });
    }
    revealPasswordRateLimit.delete(rateKey);

    const targetUser = await dal.getUserById(req.params.id);
    if (!targetUser || targetUser.isDeleted) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const secretInfo = await dal.getUserSecret(targetUser.id);
    if (!secretInfo || !secretInfo.canReveal) {
      // Existing hash-only passwords must show “Current password cannot be retrieved”; do not reset them automatically.
      await dal.createActivity({
        action: 'CREDENTIAL_REVEAL_ATTEMPTED',
        details: `Credential reveal requested for User ${targetUser.username} but current password cannot be retrieved (hash-only)`,
        user: req.user
      });
      return res.json({
        success: false,
        retrievable: false,
        code: 'PASSWORD_NOT_RETRIEVABLE',
        message: 'Current password cannot be retrieved'
      });
    }

    const revealedPassword = credentialVault.decrypt(secretInfo.encryptedSecret);

    // Audit the action WITHOUT recording the secret
    await dal.createActivity({
      action: 'CREDENTIAL_REVEALED',
      details: `Credentials revealed for User ${targetUser.username} by admin ${req.user.username}`,
      user: req.user
    });

    return res.json({
      success: true,
      retrievable: true,
      userId: targetUser.id,
      username: targetUser.username,
      password: revealedPassword,
      message: 'Password revealed successfully'
    });
  } catch (error) {
    console.error('Error revealing user password:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to reveal password: ' + error.message
    });
  }
});

// DELETE /api/auth/users/:id - Soft delete user
router.delete('/users/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const targetUserId = req.params.id;
    const existingUser = await dal.getUserById(targetUserId);
    if (!existingUser) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Clinical State Guard: Cannot delete operator while counter is actively serving an applicant
    if (existingUser.counter_id) {
      const currentCounter = await dal.getCounterById(existingUser.counter_id);
      if (currentCounter && (currentCounter.currentTicket || currentCounter.current_ticket_id || currentCounter.status === 'busy')) {
        return res.status(400).json({
          success: false,
          code: 'COUNTER_BUSY',
          message: `Cannot delete operator while their assigned Counter #${currentCounter.counterNumber} is actively serving an applicant. Please complete or transfer the active ticket first.`
        });
      }
    }

    const updated = await dal.deleteUser(targetUserId);
    if (!updated) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    const io = req.app.get('io');
    if (io) {
      await dal.revokeAllUserRefreshTokens(targetUserId).catch(() => {});
      io.in(`user-${targetUserId}`).emit('user-session-revoked', { userId: targetUserId, reason: 'account_deleted' });
      io.in(`user-${targetUserId}`).disconnectSockets(true);
      io.emit('user-deleted', { userId: targetUserId });
      io.emit('user-updated', { id: targetUserId, isDeleted: true, isActive: false });
    }

    res.json({
      success: true,
      message: 'User deleted safely'
    });
  } catch (error) {
    console.error('Delete user error:', error);
    if (error.code === 'LAST_ADMIN_PROTECTED' || error.status === 400) {
      return res.status(400).json({
        success: false,
        code: error.code || 'BAD_REQUEST',
        message: error.message
      });
    }
    res.status(500).json({
      success: false,
      message: 'Error deleting user: ' + error.message
    });
  }
});

// GET /api/auth/users/:id - Get user by ID
router.get('/users/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const user = await dal.getUserById(req.params.id);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    res.json({
      success: true,
      user
    });
  } catch (error) {
    console.error('Get user error:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching user'
    });
  }
});

// POST /api/auth/counters/:id/create-user - Create user account for counter
router.post('/counters/:id/create-user', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const counterId = req.params.id;
    const { username, password } = req.body;

    const counter = await dal.getCounterById(counterId);
    if (!counter) {
      return res.status(404).json({
        success: false,
        message: 'Counter not found'
      });
    }

    const existingUsers = await dal.getUsers({ counterId });
    if (existingUsers.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'User already exists for this counter'
      });
    }

    const explicitPassword = String(password).trim();
    const hashedPassword = await bcrypt.hash(explicitPassword, 12);
    const encryptedPassword = credentialVault.encrypt(explicitPassword);
    const user = await dal.createUser({
      username: username || `counter${counter.counterNumber}`,
      password: hashedPassword,
      encryptedPassword,
      role: 'counter',
      counterId: counterId,
      departmentId: counter.departmentId || counter.department?.id,
      permissions: {
        canCallTokens: true,
        canGenerateTickets: false
      }
    });

    if (counterId) {
      await dal.pool.query('UPDATE counters SET password = $1, updated_at = NOW() WHERE id = $2', [encryptedPassword, counterId]).catch(() => {});
    }

    const io = req.app.get('io');
    if (io) {
      io.emit('user-created', user);
      emitPublicCounterUpdated(io, counter);
    }

    res.status(201).json({
      success: true,
      message: 'Counter user created successfully',
      user
    });
  } catch (error) {
    console.error('Create counter user error:', error);
    res.status(500).json({
      success: false,
      message: 'Error creating counter user'
    });
  }
});

// In-flight refresh coalescing map and short-lived recent rotation cache for grace window replays
const inflightRefreshes = new Map();
const recentRotations = new Map();

function setRecentRotation(token, data) {
  if (!token) return;
  const now = Date.now();
  if (recentRotations.size > 500) {
    for (const [k, v] of recentRotations.entries()) {
      if (v.expiresAt <= now) {
        recentRotations.delete(k);
      }
    }
  }
  recentRotations.set(token, data);
}

function evictRecentRotations({ token, familyId, userId }) {
  if (token) {
    recentRotations.delete(token);
  }
  if (familyId || userId) {
    for (const [k, v] of recentRotations.entries()) {
      if ((familyId && v.familyId === familyId) || (userId && v.userId === userId)) {
        recentRotations.delete(k);
      }
    }
  }
}

// POST /api/auth/logout - Logout endpoint
router.post('/logout', async (req, res) => {
  try {
    const { refreshToken, allSessions } = req.body;
    let userId = null;
    let familyId = null;

    // Check authorization header for userId and familyId
    const authHeader = req.headers['authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const decodedAccess = jwt.verify(authHeader.substring(7).trim(), getJwtSecret(), { algorithms: ['HS256'] });
        if (decodedAccess?.userId) userId = decodedAccess.userId;
        if (decodedAccess?.familyId) familyId = decodedAccess.familyId;
      } catch (_) {}
    }

    if (refreshToken && typeof refreshToken === 'string' && refreshToken.trim()) {
      const cleanToken = refreshToken.trim();
      try {
        let decoded;
        try {
          decoded = jwt.verify(cleanToken, getJwtRefreshSecret(), { algorithms: ['HS256'] });
        } catch (vErr) {
          if (vErr.name === 'TokenExpiredError') {
            decoded = jwt.verify(cleanToken, getJwtRefreshSecret(), { algorithms: ['HS256'], ignoreExpiration: true });
          }
        }
        if (decoded?.userId) userId = userId || decoded.userId;
        if (decoded?.familyId) familyId = familyId || decoded.familyId;
      } catch (_) {}
      await dal.revokeRefreshToken(cleanToken, 'explicit_logout');
      evictRecentRotations({ token: cleanToken, familyId, userId });
    }

    const io = req.app.get('io');

    if (allSessions === true && userId) {
      // Explicit request to log out ALL sessions for this user
      if (dal && typeof dal.revokeAllUserRefreshTokens === 'function') {
        await dal.revokeAllUserRefreshTokens(userId, 'logout_all').catch(() => {});
      }
      evictRecentRotations({ familyId, userId });
      if (io) {
        try {
          io.to(`user-${userId}`).emit('user-session-revoked', {
            reason: 'explicit_logout_all',
            message: 'All your sessions have been logged out.'
          });
          const sockets = await io.in(`user-${userId}`).fetchSockets();
          for (const s of sockets) s.disconnect(true);
        } catch (_) {}
      }
    } else {
      // Ordinary logout: Scope strictly to the current login session / token family!
      if (familyId && dal && typeof dal.revokeSessionFamily === 'function') {
        await dal.revokeSessionFamily(familyId, userId, 'explicit_logout').catch(() => {});
      }
      evictRecentRotations({ familyId, userId });
      if (io && familyId) {
        try {
          io.to(`session-${familyId}`).emit('user-session-revoked', {
            reason: 'explicit_logout',
            message: 'You have been logged out.'
          });
          const sockets = await io.in(`session-${familyId}`).fetchSockets();
          for (const s of sockets) s.disconnect(true);
        } catch (_) {}
      }
    }

    res.json({
      success: true,
      message: 'Logged out successfully'
    });
  } catch (error) {
    console.error('Logout error:', error);
    res.status(500).json({
      success: false,
      code: 'SERVER_ERROR',
      message: 'Error during logout'
    });
  }
});

// POST /api/auth/refresh-token - Refresh access token with atomic rotation & replay protection
router.post('/refresh-token', async (req, res) => {
  const { refreshToken, refreshProof } = req.body;

  if (!refreshToken || typeof refreshToken !== 'string' || refreshToken.trim() === '') {
    return res.status(401).json({
      success: false,
      code: 'AUTH_REQUIRED',
      message: 'Refresh token required'
    });
  }

  const cleanToken = refreshToken.trim();
  const attemptProof = typeof refreshProof === 'string' ? refreshProof : '';
  // Coalesce only identical attempts. A request that lacks the attempt proof
  // must not receive the body of a rotation that included it.
  const inflightKey = `${cleanToken}|${hashRefreshProof(attemptProof) || ''}`;

  // If another request is currently rotating this exact token, coalesce on the in-flight promise
  if (inflightRefreshes.has(inflightKey)) {
    try {
      const inflightResult = await inflightRefreshes.get(inflightKey);
      return res.status(inflightResult.status).json(inflightResult.body);
    } catch (err) {
      return res.status(err.status || 401).json(err.body || {
        success: false,
        code: 'SESSION_REVOKED',
        message: 'Invalid or expired session. Please login again.'
      });
    }
  }

  const executionPromise = (async () => {
    try {
    // 1. Verify cryptographic validity & expiration of refresh token JWT
    let decoded;
    try {
      decoded = jwt.verify(cleanToken, getJwtRefreshSecret(), { algorithms: ['HS256'] });
    } catch (jwtErr) {
      if (jwtErr.name === 'TokenExpiredError') {
        await dal.revokeRefreshToken(cleanToken).catch(() => {});
        return {
          status: 401,
          body: {
            success: false,
            code: 'TOKEN_EXPIRED',
            message: 'Refresh token has expired. Please login again.'
          }
        };
      }
      return {
        status: 401,
        body: {
          success: false,
          code: 'TOKEN_INVALID',
          message: 'Invalid refresh token.'
        }
      };
    }

    if (!decoded || !decoded.userId) {
      return {
        status: 401,
        body: {
          success: false,
          code: 'TOKEN_INVALID',
          message: 'Malformed refresh token payload.'
        }
      };
    }

    // 2. Fetch authoritative user record with cache bypass
    const userRecord = await dal.getUserById(decoded.userId, { skipCache: true });
    if (!userRecord || userRecord.isActive === false || userRecord.is_active === false || userRecord.isDeleted === true || userRecord.is_deleted === true) {
      await dal.revokeAllUserRefreshTokens(decoded.userId).catch(() => {});
      return {
        status: 401,
        body: {
          success: false,
          code: 'USER_DISABLED',
          message: 'User account is disabled or removed.'
        }
      };
    }

    // Token version / revocation guard
    const currentTokenVersion = (typeof userRecord.token_version === 'number')
      ? userRecord.token_version
      : ((userRecord.permissions && typeof userRecord.permissions.token_version === 'number') ? userRecord.permissions.token_version : 1);
    const tokenValidAfter = userRecord.token_valid_after || userRecord.permissions?.token_valid_after || 0;

    let isRevoked = false;
    if (decoded.tokenVersion !== undefined) {
      if (decoded.tokenVersion !== currentTokenVersion) {
        isRevoked = true;
      }
    } else {
      if (currentTokenVersion > 1 || tokenValidAfter > 0) {
        isRevoked = true;
      } else if (tokenValidAfter && decoded.iat && decoded.iat < tokenValidAfter) {
        isRevoked = true;
      }
    }

    if (isRevoked) {
      await dal.revokeAllUserRefreshTokens(decoded.userId).catch(() => {});
      return {
        status: 401,
        body: {
          success: false,
          code: 'TOKEN_REVOKED',
          message: 'Authentication session has been revoked. Please login again.'
        }
      };
    }

    // 3. Station sessions renew their window. Other sessions keep the original 7-day cap.
    const existingFamilyId = decoded.familyId || null;
    const slidingExpiry = resolveRefreshAbsoluteExpiry(userRecord, decoded);
    if (!slidingExpiry) {
      return {
        status: 401,
        body: {
          success: false,
          code: 'TOKEN_EXPIRED',
          message: 'This session reached its 7-day limit. Please login again.'
        }
      };
    }

    const { accessToken: newAccessToken, refreshToken: newRefreshToken } = generateTokens(userRecord, slidingExpiry, existingFamilyId);
    const refreshExpiry = new Date(slidingExpiry);
    const userAgent = req.headers['user-agent'] || null;
    const ipAddress = req.ip || req.socket.remoteAddress || null;

    // 4. Atomically rotate in authoritative local PostgreSQL with 30s grace window
    const rotateResult = await dal.rotateRefreshToken(
      cleanToken,
      newRefreshToken,
      refreshExpiry.toISOString(),
      userAgent,
      ipAddress,
      30,
      attemptProof
    );

    if (!rotateResult.success) {
      if (rotateResult.code === 'SERVER_ERROR') {
        return {
          status: 503,
          body: {
            success: false,
            code: 'SERVICE_UNAVAILABLE',
            message: 'Session service is temporarily unavailable. Your login is unchanged.'
          }
        };
      }
      return {
        status: 401,
        body: {
          success: false,
          code: rotateResult.code || 'SESSION_REVOKED',
          message: rotateResult.message || 'Session renewal rejected.'
        }
      };
    }

    // A real station rotation keeps the idle clock aligned with the new refresh window.
    // Lost-response recovery and admin refreshes do not move sessionExpiry.
    if (!rotateResult.isGraceReplay && isRenewableStationSession(userRecord)) {
      try {
        await dal.updateUser(userRecord.id, {
          sessionExpiry: new Date(slidingExpiry).toISOString()
        });
      } catch (_) {}
    }

    const returnRefreshToken = rotateResult.activeRefreshToken || newRefreshToken;
    let returnAccessToken = newAccessToken;

    // If this was a grace replay (lost response or near-simultaneous request), recover the exact access token issued
    if (rotateResult.isGraceReplay && recentRotations.has(cleanToken)) {
      const cached = recentRotations.get(cleanToken);
      if (cached && cached.expiresAt > Date.now()) {
        returnAccessToken = cached.accessToken;
      }
    }

    const user = userRecord;
    const counterId = user.counter_id || user.counterId || user.counter?.id || user.counter?._id || (typeof user.counter === 'string' ? user.counter : null);
    const departmentId = user.department_id || user.departmentId || user.department?.id || user.department?._id || (typeof user.department === 'string' ? user.department : null);
    const dispenserId = user.dispenser_id || user.dispenserId || user.dispenser?.id || user.dispenser?._id || (typeof user.dispenser === 'string' ? user.dispenser : null);

    const rotationPayload = {
      accessToken: returnAccessToken,
      refreshToken: returnRefreshToken,
      familyId: existingFamilyId,
      userId: user.id,
      expiresAt: Date.now() + 35000
    };

    setRecentRotation(cleanToken, rotationPayload);
    if (returnRefreshToken !== cleanToken) {
      setRecentRotation(returnRefreshToken, rotationPayload);
    }

    return {
      status: 200,
      body: {
        success: true,
        accessToken: returnAccessToken,
        refreshToken: returnRefreshToken,
        expiresIn: 15 * 60, // 15 minutes in seconds
        user: {
          id: user.id,
          _id: user.id,
          username: user.username,
          role: user.role,
          counter: user.counter,
          counterId: counterId,
          dispenser: user.dispenser,
          dispenserId: dispenserId,
          department: user.department,
          departmentId: departmentId,
          permissions: user.permissions,
          isActive: user.isActive !== false && user.is_active !== false
        }
      }
    };
    } catch (error) {
      if (isTransientInfraError(error)) {
        console.warn('⚠️ [Auth] Refresh paused; database or network is unavailable:', error.message);
        return {
          status: 503,
          body: {
            success: false,
            code: 'SERVICE_UNAVAILABLE',
            message: 'Session service is temporarily unavailable. Your login is unchanged.'
          }
        };
      }
      console.error('Refresh token error:', error.message);
      return {
        status: 401,
        body: {
          success: false,
          code: 'SESSION_REVOKED',
          message: 'Invalid or expired session. Please login again.'
        }
      };
    }
  })();

  inflightRefreshes.set(inflightKey, executionPromise);
  try {
    const outcome = await executionPromise;
    return res.status(outcome.status).json(outcome.body);
  } finally {
    inflightRefreshes.delete(inflightKey);
  }
});

module.exports = router;
module.exports.authenticateToken = authenticateToken;
module.exports.requireAdmin = requireAdmin;