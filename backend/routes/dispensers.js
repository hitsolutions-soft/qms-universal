const express = require('express');
const router = express.Router();
const os = require('os');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const dal = require('../config/dal');
const credentialVault = require('../utils/credentialVault');
const jwtSecretService = require('../services/jwtSecretService');
const getJwtSecret = () => jwtSecretService.getJwtSecret();
const { authenticateToken, requireAdmin } = require('../middleware/auth');

const { getPrimaryServerIp } = require('../utils/networkInfo');

function getDeviceLoginToken(dispenser) {
  if (!dispenser) return null;
  return dispenser.deviceLoginToken || dispenser.device_login_token || null;
}

/** Post-login kiosk route — preserves existing /#/dispenser/<code> bookmarks. */
function buildKioskUrl(req, dispenser) {
  const ip = getPrimaryServerIp(req);
  const port = process.env.PORT || 5000;
  const code = typeof dispenser === 'object'
    ? (dispenser.dispenserId || dispenser.dispenser_id)
    : dispenser;
  const mode = typeof dispenser === 'object'
    ? String(dispenser.deviceMode || dispenser.device_mode || 'ticket').toLowerCase()
    : 'ticket';
  if (mode === 'feedback') {
    return `http://${ip}:${port}/#/feedback-kiosk/${code}`;
  }
  return `http://${ip}:${port}/#/dispenser/${code}`;
}

function buildFeedbackKioskUrl(req, dispenser) {
  const ip = getPrimaryServerIp(req);
  const port = process.env.PORT || 5000;
  const code = typeof dispenser === 'object'
    ? (dispenser.dispenserId || dispenser.dispenser_id)
    : dispenser;
  return `http://${ip}:${port}/#/feedback-kiosk/${code}`;
}

/**
 * Dedicated dispenser login URL uses an opaque link id (not the dispenser code).
 * Credentials for THIS kiosk are still required; wrong-kiosk credentials are rejected.
 */
function buildLoginUrl(req, dispenser) {
  const ip = getPrimaryServerIp(req);
  const port = process.env.PORT || 5000;
  const token = getDeviceLoginToken(dispenser);
  if (token) {
    return `http://${ip}:${port}/#/login/dispenser?t=${encodeURIComponent(token)}`;
  }
  return `http://${ip}:${port}/#/login/dispenser`;
}

function buildDispenserUrl(req, dispenser) {
  // Admin Open / Copy / QR prefer the bound login link; kiosk path remains available.
  if (typeof dispenser === 'object' && dispenser !== null) {
    return buildLoginUrl(req, dispenser);
  }
  return buildKioskUrl(req, dispenser);
}

async function ensureDeviceLoginToken(dispenser) {
  if (!dispenser) return dispenser;
  if (getDeviceLoginToken(dispenser)) return dispenser;
  const id = dispenser.id || dispenser._id;
  if (!id || typeof dal.resetDispenserDeviceLoginToken !== 'function') return dispenser;
  try {
    return await dal.resetDispenserDeviceLoginToken(id);
  } catch (err) {
    console.warn(`⚠️ Could not ensure device login token for dispenser ${id}:`, err.message);
    return dispenser;
  }
}

function formatDispenserLinks(req, dispenser) {
  if (!dispenser) return dispenser;
  const withToken = dispenser;
  return {
    ...withToken,
    deviceLoginToken: getDeviceLoginToken(withToken),
    loginUrl: buildLoginUrl(req, withToken),
    deviceLink: buildLoginUrl(req, withToken),
    kioskUrl: buildKioskUrl(req, withToken),
    feedbackKioskUrl: buildFeedbackKioskUrl(req, withToken),
    deviceMode: withToken.deviceMode || withToken.device_mode || 'ticket',
    feedbackSettings: withToken.feedbackSettings || withToken.feedback_settings || {}
  };
}

function generateSecurePassword(length = 8) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@#$';
  let pwd = '';
  for (let i = 0; i < length; i++) {
    pwd += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return pwd;
}

async function findDispenserAccount(dispenser) {
  const dispenserRowId = dispenser?.id || dispenser?._id;
  if (dispenserRowId && dal.pool) {
    const { rows } = await dal.pool.query(
      `SELECT id, username, password, dispenser_id, role, is_active, is_deleted
       FROM users
       WHERE dispenser_id = $1 AND is_deleted = FALSE
       ORDER BY created_at ASC
       LIMIT 1`,
      [dispenserRowId]
    );
    if (rows[0]) return rows[0];
  }
  if (dispenser?.username) {
    return dal.getUserByUsername(dispenser.username);
  }
  return null;
}

/**
 * Keep the dispenser login account bound to this device.
 * Password is written only when allowPasswordChange is set by an explicit
 * authorized password action. Missing accounts are not backfilled with a
 * generated or default password.
 */
async function syncDispenserUser(dispenser, rawPassword, { allowPasswordChange = false } = {}) {
  try {
    if (!dispenser) return;
    const nextUsername = dispenser.username ? String(dispenser.username).trim() : '';
    const user = await findDispenserAccount(dispenser);
    const explicitPassword = allowPasswordChange && rawPassword ? String(rawPassword) : '';

    if (!user) {
      if (!explicitPassword || !nextUsername || !dispenser.id) return;
      await dal.createUser({
        username: nextUsername,
        password: await bcrypt.hash(explicitPassword, 10),
        role: 'dispenser',
        dispenserId: dispenser.id,
        permissions: {
          canGenerateTickets: true,
          canCallTokens: false,
          canManageCounters: false,
          canViewReports: false
        },
        isActive: dispenser.enabled !== false
      });
      return;
    }

    const updates = {
      dispenserId: dispenser.id,
      role: 'dispenser',
      isActive: dispenser.enabled !== false && !dispenser.isDeleted,
      isDeleted: Boolean(dispenser.isDeleted)
    };
    if (nextUsername) updates.username = nextUsername;

    if (explicitPassword) {
      const currentHash = user.password;
      const alreadyCurrent = Boolean(
        currentHash &&
        typeof currentHash === 'string' &&
        currentHash.startsWith('$2') &&
        await bcrypt.compare(explicitPassword, currentHash)
      );
      if (!alreadyCurrent) {
        updates.password = await bcrypt.hash(explicitPassword, 10);
      }
    }

    await dal.updateUser(user.id, updates);
  } catch (err) {
    console.error(`⚠️ Error syncing dispenser user (${dispenser.username}):`, err.message);
  }
}

// GET /api/dispensers/generate-id
// Suggestion only — final ID is allocated under lock at registration commit.
// Must consider ALL rows covered by UNIQUE(dispenser_id), including soft-deleted.
router.get('/generate-id', async (req, res) => {
  try {
    const newId = await dal.suggestNextDispenserId();
    res.json({
      success: true,
      dispenserId: newId,
      suggestion: true,
      message: 'Suggested ID only. Final ID is confirmed when registration commits.'
    });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, error: error.message, code: error.code });
  }
});

function conflictResponse(res, error) {
  const status = error.status || (error.code === 'DISPENSER_ID_CONFLICT' || error.code === 'DISPENSER_USERNAME_CONFLICT' ? 409 : 500);
  const field = error.field || (error.code === 'DISPENSER_USERNAME_CONFLICT' ? 'username' : 'dispenserId');
  return res.status(status).json({
    success: false,
    error: error.message,
    message: error.message,
    code: error.code || 'DISPENSER_CONFLICT',
    field,
    fields: { [field]: error.message }
  });
}

function sanitizeDispenser(disp, req) {
  if (!disp) return disp;
  const clean = { ...disp };
  let isAdmin = false;
  try {
    const authHeader = req && (req.headers['authorization'] || req.headers['Authorization']);
    if (authHeader) {
      const token = authHeader.replace(/^Bearer\s+/i, '').trim();
      const decoded = require('jsonwebtoken').verify(token, getJwtSecret(), { algorithms: ['HS256'] });
      if (decoded && (decoded.role === 'admin' || decoded.role === 'staff')) {
        isAdmin = true;
      }
    }
  } catch (_) {}

  // Ordinary responses NEVER expose stored passwords or encrypted envelopes
  clean.hasStoredPassword = Boolean(disp.password);
  clean.canRetrievePassword = Boolean(disp.password && credentialVault.isEncrypted(disp.password));

  delete clean.password;
  delete clean.encrypted_password;
  delete clean.encryptedPassword;

  if (!isAdmin) {
    delete clean.deviceToken;
    delete clean.device_token;
    delete clean.deviceLoginToken;
    delete clean.device_login_token;
  }
  return clean;
}

/**
 * Public resolve of an opaque dispenser-login link.
 * Returns kiosk identity only — never issues a session and never exposes credentials.
 */
router.get('/device-login/:token', async (req, res) => {
  try {
    const token = String(req.params.token || '').trim();
    if (!token || token.length < 16) {
      return res.status(404).json({
        success: false,
        code: 'DISPENSER_LOGIN_UNAVAILABLE',
        message: 'This dispenser login link is unavailable.'
      });
    }

    const dispenser = await dal.getDispenserByDeviceLoginToken(token);
    if (!dispenser || dispenser.isDeleted) {
      return res.status(404).json({
        success: false,
        code: 'DISPENSER_LOGIN_UNAVAILABLE',
        message: 'This dispenser login link is unavailable or has been reset.'
      });
    }

    if (dispenser.enabled === false) {
      return res.status(403).json({
        success: false,
        code: 'DISPENSER_LOGIN_UNAVAILABLE',
        message: 'This dispenser is currently disabled. Login is unavailable.'
      });
    }

    const id = dispenser.id || dispenser._id;
    const deviceMode = String(dispenser.deviceMode || dispenser.device_mode || 'ticket').toLowerCase();
    return res.json({
      success: true,
      dispenser: {
        id,
        _id: id,
        name: dispenser.name,
        dispenserId: dispenser.dispenserId,
        location: dispenser.location || null,
        deviceMode,
        enabled: true
      },
      loginPath: `/login/dispenser?t=${encodeURIComponent(token)}`,
      kioskPath: deviceMode === 'feedback'
        ? `/feedback-kiosk/${dispenser.dispenserId}`
        : `/dispenser/${dispenser.dispenserId}`
    });
  } catch (error) {
    console.error('❌ Error resolving dispenser login link:', error);
    return res.status(500).json({
      success: false,
      code: 'DISPENSER_LOGIN_UNAVAILABLE',
      message: 'This dispenser login link is unavailable.'
    });
  }
});

// GET /api/dispensers - Get all non-deleted dispensers
router.get('/', async (req, res) => {
  try {
    const dispensers = await dal.getDispensers();
    const enriched = [];
    for (const disp of dispensers) {
      const ensured = await ensureDeviceLoginToken(disp);
      enriched.push(sanitizeDispenser(formatDispenserLinks(req, ensured), req));
    }

    res.json({
      success: true,
      serverIp: getPrimaryServerIp(req),
      dispensers: enriched
    });
  } catch (error) {
    console.error('Error fetching dispensers:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/dispensers/:id - Get dispenser by ID or dispenserId
router.get('/:id', async (req, res) => {
  try {
    let dispenser = await dal.getDispenserById(req.params.id);
    if (!dispenser) {
      return res.status(404).json({ success: false, error: 'Dispenser device not found' });
    }
    dispenser = await ensureDeviceLoginToken(dispenser);

    const result = sanitizeDispenser(formatDispenserLinks(req, dispenser), req);

    res.json({ success: true, dispenser: result });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/dispensers - Create new dispenser (atomic registration)
router.post('/', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const {
      dispenserId,
      name,
      departments,
      enabled,
      location,
      settings,
      deviceMode,
      feedbackSettings,
      username,
      password,
      idSource,
      clientRequestId
    } = req.body || {};

    if (name !== undefined && (typeof name !== 'string' || name.trim().length === 0)) {
      return res.status(400).json({
        success: false,
        error: 'Dispenser device name cannot be empty.',
        field: 'name',
        fields: { name: 'Dispenser device name cannot be empty.' }
      });
    }
    if (dispenserId !== undefined && dispenserId !== null && (typeof dispenserId !== 'string' || dispenserId.trim().length === 0)) {
      return res.status(400).json({
        success: false,
        error: 'Dispenser ID cannot be empty string.',
        field: 'dispenserId',
        fields: { dispenserId: 'Dispenser ID cannot be empty string.' }
      });
    }

    const resolvedClientRequestId = clientRequestId
      || req.headers['idempotency-key']
      || req.headers['x-idempotency-key']
      || null;

    const resolvedIdSource = String(idSource || '').toLowerCase() === 'manual' ? 'manual' : 'auto';
    const injectFailure = (process.env.NODE_ENV === 'test' && req.headers['x-test-inject-failure'])
      ? String(req.headers['x-test-inject-failure'])
      : null;

    const normalizedMode = ['ticket', 'feedback', 'hybrid'].includes(String(deviceMode || 'ticket').toLowerCase())
      ? String(deviceMode || 'ticket').toLowerCase()
      : 'ticket';
    const cleanSettings = settings && typeof settings === 'object' ? { ...settings } : {};
    if (normalizedMode === 'feedback') {
      cleanSettings.printEnabled = false;
      cleanSettings.autoPrint = false;
    }

    const registration = await dal.registerDispenser({
      dispenserId: dispenserId || null,
      name: name || undefined,
      departments: Array.isArray(departments) ? departments : [],
      enabled: enabled !== undefined ? Boolean(enabled) : true,
      username: username || undefined,
      password: (password && String(password).trim()) || generateSecurePassword(8),
      deviceToken: crypto.randomBytes(16).toString('hex'),
      location: location || '',
      settings: cleanSettings,
      deviceMode: normalizedMode,
      feedbackSettings: feedbackSettings && typeof feedbackSettings === 'object' ? feedbackSettings : {},
      idSource: resolvedIdSource,
      clientRequestId: resolvedClientRequestId
    }, {
      idSource: resolvedIdSource,
      clientRequestId: resolvedClientRequestId,
      injectFailure
    });

    const created = registration.dispenser;
    if (!registration.replayed) {
      await dal.createActivity({
        action: 'DISPENSER_CREATED',
        details: `Dispenser ${created.dispenserId} (${created.name}) created with user ${created.username}`,
        user: req.user || 'admin'
      });

      const io = req.app.get('io');
      if (io) {
        io.emit('dispenser-updated', { type: 'create', dispenser: created });
      }
    }

    const result = sanitizeDispenser(formatDispenserLinks(req, created), req);

    res.status(registration.replayed ? 200 : 201).json({
      success: true,
      message: registration.replayed
        ? 'Dispenser registration already completed for this request'
        : 'Dispenser created successfully',
      replayed: Boolean(registration.replayed),
      dispenser: result,
      // One-time password only on first successful create response (not replays / not ordinary GETs)
      generatedPassword: registration.replayed ? undefined : registration.plaintextPassword
    });
  } catch (error) {
    console.error('Error creating dispenser:', error.message);
    if (error.status === 409 || error.code === 'DISPENSER_ID_CONFLICT' || error.code === 'DISPENSER_USERNAME_CONFLICT') {
      return conflictResponse(res, error);
    }
    if (error.status === 400) {
      return res.status(400).json({
        success: false,
        error: error.message,
        message: error.message,
        code: error.code,
        field: error.field,
        fields: error.field ? { [error.field]: error.message } : undefined
      });
    }
    res.status(500).json({ success: false, error: error.message || 'Failed to create dispenser' });
  }
});

// PUT /api/dispensers/:id - Update dispenser
router.put('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, departments, enabled, location, settings, deviceMode, feedbackSettings, username, password, dispenserId, passwordChanged } = req.body;

    const dispenser = await dal.getDispenserById(id);
    if (!dispenser) {
      return res.status(404).json({ success: false, error: 'Dispenser not found' });
    }

    // Device-detail saves often echo the stored password. That is not an
    // authorized password change and must not rewrite the login hash.
    const explicitPassword = passwordChanged === true && password !== undefined && String(password).trim()
      ? String(password).trim()
      : null;

    const updates = {};
    if (dispenserId !== undefined) updates.dispenserId = String(dispenserId).toUpperCase().trim();
    if (name !== undefined) updates.name = name.trim();
    if (departments !== undefined) updates.departments = departments;
    if (enabled !== undefined) updates.enabled = Boolean(enabled);
    if (location !== undefined) updates.location = location;
    if (username !== undefined && username.trim()) updates.username = username.trim();
    if (explicitPassword) {
      updates.password = explicitPassword;
      updates.allowPasswordChange = true;
    }
    if (settings !== undefined) updates.settings = { ...dispenser.settings, ...settings };
    const effectiveMode = String(
      deviceMode !== undefined ? deviceMode : (dispenser.deviceMode || dispenser.device_mode || 'ticket')
    ).toLowerCase();
    if (deviceMode !== undefined) {
      updates.deviceMode = deviceMode;
    }
    if (effectiveMode === 'feedback') {
      updates.settings = {
        ...(updates.settings || dispenser.settings || {}),
        printEnabled: false,
        autoPrint: false
      };
    }
    if (feedbackSettings !== undefined) {
      updates.feedbackSettings = {
        ...(dispenser.feedbackSettings || dispenser.feedback_settings || {}),
        ...(feedbackSettings && typeof feedbackSettings === 'object' ? feedbackSettings : {})
      };
    }

    const updated = await dal.updateDispenser(dispenser.id, updates);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Dispenser not found' });
    }
    await syncDispenserUser(updated, explicitPassword, { allowPasswordChange: Boolean(explicitPassword) });

    await dal.createActivity({
      action: 'DISPENSER_UPDATED',
      details: `Dispenser ${dispenser.dispenserId} updated`,
      user: req.user || 'admin'
    });

    const io = req.app.get('io');
    if (io) {
      io.emit('dispenser-updated', { type: 'update', dispenser: updated });
      io.emit('dispenser-status-updated', {
        dispenserId: updated.dispenserId,
        enabled: updated.enabled,
        status: updated.status
      });
    }

    const result = sanitizeDispenser(formatDispenserLinks(req, updated), req);

    res.json({
      success: true,
      message: 'Dispenser updated successfully',
      dispenser: result
    });
  } catch (error) {
    console.error('Error updating dispenser:', error.message);
    if (error.status === 409 || error.code === 'DISPENSER_ID_CONFLICT') {
      return conflictResponse(res, error);
    }
    if (error.status === 400) {
      return res.status(400).json({
        success: false,
        error: error.message,
        message: error.message,
        code: error.code,
        field: error.field,
        fields: error.field ? { [error.field]: error.message } : undefined
      });
    }
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/dispensers/:id/regenerate-credentials
// Intentional password rotation only — does NOT change the stable device login link.
router.post('/:id/regenerate-credentials', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const dispenser = await dal.getDispenserById(req.params.id);
    if (!dispenser) {
      return res.status(404).json({ success: false, error: 'Dispenser not found' });
    }

    const newPassword = generateSecurePassword(10);
    const username = dispenser.username || `dispenser_${dispenser.dispenserId.toLowerCase().replace(/[^a-z0-9]/g, '')}`;

    const updated = await dal.updateDispenser(dispenser.id, {
      username,
      password: newPassword,
      allowPasswordChange: true
    });

    await syncDispenserUser(updated, newPassword, { allowPasswordChange: true });

    await dal.createActivity({
      action: 'DISPENSER_CREDENTIALS_REGENERATED',
      details: `Credentials regenerated for Dispenser ${dispenser.dispenserId} (${username})`,
      user: req.user || 'admin'
    });

    const linked = formatDispenserLinks(req, updated);
    res.json({
      success: true,
      message: `Credentials regenerated for ${dispenser.dispenserId}`,
      dispenserId: dispenser.dispenserId,
      username: updated.username,
      password: newPassword,
      loginUrl: linked.loginUrl,
      deviceLink: linked.deviceLink,
      kioskUrl: linked.kioskUrl
    });
  } catch (error) {
    console.error('Error regenerating dispenser credentials:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/dispensers/:id/reveal-password and /api/dispensers/:id/credentials/reveal - Authorized administrator reveal using valid session
router.post(['/:id/reveal-password', '/:id/credentials/reveal'], authenticateToken, requireAdmin, async (req, res) => {
  try {
    const dispenser = await dal.getDispenserById(req.params.id);
    if (!dispenser) {
      return res.status(404).json({ success: false, error: 'Dispenser not found' });
    }

    const secretInfo = await dal.getDispenserSecret(dispenser.id);
    if (!secretInfo || !secretInfo.canReveal) {
      // Existing hash-only passwords must show “Current password cannot be retrieved”; do not reset them automatically.
      await dal.createActivity({
        action: 'CREDENTIAL_REVEAL_ATTEMPTED',
        details: `Credential reveal requested for Dispenser ${dispenser.dispenserId} but current password cannot be retrieved (hash-only)`,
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
      console.error('❌ Vault decryption failed for dispenser:', vaultErr.message);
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
      details: `Credentials revealed for Dispenser ${dispenser.dispenserId} (${secretInfo.username || dispenser.username}) by admin ${req.user.username}`,
      user: req.user
    });

    return res.json({
      success: true,
      retrievable: true,
      dispenserId: dispenser.dispenserId,
      username: secretInfo.username || dispenser.username,
      password: revealedPassword,
      message: 'Password revealed successfully'
    });
  } catch (error) {
    console.error('Error revealing dispenser password:', error.message);
    res.status(500).json({ success: false, error: error.message || 'Failed to reveal password' });
  }
});

// POST /api/dispensers/:id/reset-device-link - Admin-only opaque login-link rotation
router.post('/:id/reset-device-link', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const dispenser = await dal.getDispenserById(req.params.id);
    if (!dispenser) {
      return res.status(404).json({ success: false, error: 'Dispenser not found' });
    }

    const updated = await dal.resetDispenserDeviceLoginToken(dispenser.id);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Dispenser not found' });
    }

    await dal.createActivity({
      action: 'DISPENSER_DEVICE_LINK_RESET',
      details: `Device login link rotated for Dispenser ${dispenser.dispenserId}`,
      user: req.user || 'admin'
    });

    const linked = formatDispenserLinks(req, updated);
    res.json({
      success: true,
      message: 'Dispenser login link reset. The previous link is invalid. Credentials and authenticated sessions were not changed.',
      deviceLoginToken: linked.deviceLoginToken,
      loginUrl: linked.loginUrl,
      deviceLink: linked.deviceLink,
      kioskUrl: linked.kioskUrl,
      dispenser: sanitizeDispenser(linked, req)
    });
  } catch (error) {
    console.error('Error resetting dispenser device link:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// PATCH /api/dispensers/:id/toggle
router.patch('/:id/toggle', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const dispenser = await dal.getDispenserById(req.params.id);
    if (!dispenser) {
      return res.status(404).json({ success: false, error: 'Dispenser not found' });
    }

    const enabled = req.body.enabled !== undefined ? Boolean(req.body.enabled) : !dispenser.enabled;
    const updated = await dal.updateDispenser(dispenser.id, { enabled });

    await syncDispenserUser(updated);

    await dal.createActivity({
      action: 'DISPENSER_TOGGLED',
      details: `Dispenser ${updated.dispenserId} ${updated.enabled ? 'enabled' : 'disabled'}`,
      user: req.user || 'admin'
    });

    const io = req.app.get('io');
    if (io) {
      io.emit('dispenser-status-updated', {
        dispenserId: updated.dispenserId,
        enabled: updated.enabled,
        status: updated.status
      });
      io.emit('dispenser-updated', { type: 'toggle', dispenser: updated });
    }

    res.json({
      success: true,
      message: `Dispenser ${updated.dispenserId} ${updated.enabled ? 'enabled' : 'disabled'} successfully`,
      enabled: updated.enabled
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/dispensers/:id/test-connection - Read-only configuration and route verification
router.get('/:id/test-connection', async (req, res) => {
  try {
    const dispenser = await dal.getDispenserById(req.params.id);
    if (!dispenser) {
      return res.status(404).json({ success: false, error: 'Dispenser device not found' });
    }

    const linked = formatDispenserLinks(req, await ensureDeviceLoginToken(dispenser));
    const deviceLink = linked.deviceLink;

    res.json({
      success: true,
      dispenserId: dispenser.dispenserId,
      name: dispenser.name,
      status: dispenser.status || 'unknown',
      enabled: dispenser.enabled,
      username: dispenser.username,
      deviceLink: deviceLink,
      lastPing: dispenser.last_ping || dispenser.lastPing || null,
      message: 'Dispenser route and configuration verified. Device presence requires active device socket.'
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/dispensers/:id/check-printer - Check Printer Connection using the actual target device
router.post('/:id/check-printer', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    let dispenser = null;
    if (typeof dal.getDispenserById === 'function') {
      dispenser = await dal.getDispenserById(id);
    }
    if (!dispenser && typeof dal.getDispenserByCode === 'function') {
      dispenser = await dal.getDispenserByCode(id);
    }
    if (!dispenser) {
      return res.status(404).json({ success: false, error: 'Dispenser not found' });
    }
    if (String(dispenser.deviceMode || dispenser.device_mode || 'ticket').toLowerCase() === 'feedback') {
      return res.status(400).json({
        success: false,
        code: 'FEEDBACK_MODE_NO_PRINTER',
        error: 'Feedback-only kiosks do not use ticket printers or receipt hardware.'
      });
    }

    const { resolveDispenserPrintSettings, PRINT_MODES } = require('../utils/receiptTemplates');
    const printSettings = resolveDispenserPrintSettings(dispenser.settings || {});
    const printMode = printSettings.printMode;
    const targetPrinterName = printSettings.printerName;

    const printingSystem = req.app.get('printingSystem');
    const io = req.app.get('io');
    const getPresenceSnapshot = req.app.get('getPresenceSnapshot');

    // Route 1: Server Printer (Central Host)
    if (printMode === PRINT_MODES.SERVER_PRINTER) {
      if (!printingSystem) {
        return res.status(500).json({ success: false, error: 'Printing system not initialized on server' });
      }
      const printerInfo = await printingSystem.getPrinters();
      const selection = printingSystem.determineTargetPrinterSync(
        printerInfo.printers,
        printerInfo.eligiblePrinters,
        targetPrinterName
      );
      const isReady = Boolean(selection.printer && !selection.printer.isOffline);
      return res.json({
        success: isReady,
        verified: true,
        printMode: PRINT_MODES.SERVER_PRINTER,
        targetDevice: 'Server Host',
        targetPrinter: targetPrinterName || selection.printer?.name || 'Auto-Detect',
        status: isReady ? 'ready' : (selection.mode || 'error'),
        message: selection.message || (isReady ? `Server printer "${selection.printer?.name}" is online and ready.` : 'Server printer check failed.'),
        details: {
          selectionMode: selection.mode,
          installedPrinters: (printerInfo.printers || []).map(p => ({
            name: p.name,
            isEligible: p.isEligible,
            isOffline: p.isOffline,
            status: p.status
          }))
        }
      });
    }

    // Route 2 & 3: Remote Kiosk Device (electron_local or browser_bridge)
    // Target device is the physical remote kiosk PC. Never substitute admin PC's printers!
    const canonicalId = dispenser.id || id;
    const code = dispenser.dispenserId;

    let isConnected = false;
    if (typeof getPresenceSnapshot === 'function') {
      const snap = getPresenceSnapshot();
      if (snap?.dispensers && (snap.dispensers.includes(String(canonicalId)) || (code && snap.dispensers.includes(String(code))))) {
        isConnected = true;
      }
    }

    if (!isConnected || !io) {
      return res.json({
        success: false,
        verified: false,
        printMode,
        targetDevice: `Remote Kiosk (${dispenser.name || code || id})`,
        targetPrinter: targetPrinterName || 'Not configured',
        status: 'not_verified',
        message: `Remote dispenser device "${dispenser.name || code}" is currently offline or not connected to the server. Printer status: Not verified.`,
        setupProblem: `Remote device is offline. Kiosk PC must be connected to LAN and running the ${printMode === PRINT_MODES.ELECTRON_LOCAL ? 'HitzQMS application (Hospital-QMS.exe)' : 'browser with QZ Tray'}.`
      });
    }

    // Remote device is online: query it via socket
    const checkRequestId = crypto.randomBytes(6).toString('hex');
    const targetRoom = `dispenser-${canonicalId}`;
    const checkEmitter = req.app.get('dispenserPrinterCheckEmitter');

    const queryResult = await new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          if (checkEmitter) checkEmitter.off(`result-${checkRequestId}`, handler);
          resolve({
            verified: false,
            status: 'not_verified',
            message: `Remote dispenser device did not respond within timeout (4s). Printer status: Not verified.`,
            setupProblem: 'Kiosk device is connected to socket but did not respond to printer verification query.'
          });
        }
      }, 4000);

      const handler = (data) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (checkEmitter) checkEmitter.off(`result-${checkRequestId}`, handler);
          resolve(data);
        }
      };

      if (checkEmitter) {
        checkEmitter.once(`result-${checkRequestId}`, handler);
      }

      io.to(targetRoom).emit('check-dispenser-printer', {
        requestId: checkRequestId,
        printMode,
        targetPrinterName
      });
      if (code && code !== canonicalId) {
        io.to(`dispenser-${code}`).emit('check-dispenser-printer', {
          requestId: checkRequestId,
          printMode,
          targetPrinterName
        });
      }
    });

    return res.json({
      success: queryResult.verified !== false && queryResult.status === 'ready',
      printMode,
      targetDevice: `Remote Kiosk (${dispenser.name || code || id})`,
      targetPrinter: targetPrinterName || 'Not configured',
      ...queryResult
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// DELETE /api/dispensers/:id - Soft delete dispenser
router.delete('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const dispenser = await dal.getDispenserById(req.params.id);
    if (!dispenser) {
      return res.status(404).json({ success: false, error: 'Dispenser not found' });
    }

    await dal.deleteDispenser(dispenser.id);
    await syncDispenserUser({ ...dispenser, isDeleted: true });

    await dal.createActivity({
      action: 'DISPENSER_DELETED',
      details: `Dispenser ${dispenser.dispenserId} (${dispenser.name}) deleted`,
      user: req.user || 'admin'
    });

    const io = req.app.get('io');
    if (io) {
      io.emit('dispenser-updated', { type: 'delete', dispenserId: dispenser.dispenserId });
    }

    res.json({
      success: true,
      message: `Dispenser ${dispenser.dispenserId} deleted successfully`
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

module.exports = router;
