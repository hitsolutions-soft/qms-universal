/**
 * Registered workstation management — pairing, approval, heartbeat, fleet status.
 * Device roles are installation identities; user auth remains separate.
 */
const express = require('express');
const crypto = require('crypto');
const os = require('os');
const router = express.Router();
const dal = require('../config/dal');
const { authenticateToken, requireAdmin } = require('../middleware/auth');

const ALLOWED_ROLES = new Set([
  'dispenser',
  'counter',
  'reception',
  'waiting',
  'department',
  'client'
]);

const ONLINE_WINDOW_MS = 90 * 1000;

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function generateDeviceToken() {
  return crypto.randomBytes(32).toString('hex');
}

function generatePairingCode() {
  // Cryptographically strong 6-digit numeric code, easy to read aloud across the LAN desk
  return String(crypto.randomInt(100000, 1000000));
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || a.length !== b.length) {
    return false;
  }
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const registerRateWindowMs = 60 * 1000;
const registerRateMaxAttempts = 15;
const registerRateMap = new Map();

function checkWorkstationRegisterRateLimit(ipKey) {
  const now = Date.now();
  const key = String(ipKey || 'unknown');
  const entry = registerRateMap.get(key);
  if (!entry || (now - entry.windowStart) > registerRateWindowMs) {
    registerRateMap.set(key, { windowStart: now, count: 1 });
    if (registerRateMap.size > 1000) {
      for (const [k, v] of registerRateMap.entries()) {
        if ((now - v.windowStart) > registerRateWindowMs) registerRateMap.delete(k);
      }
    }
    return { allowed: true };
  }
  entry.count += 1;
  if (entry.count > registerRateMaxAttempts) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((registerRateWindowMs - (now - entry.windowStart)) / 1000))
    };
  }
  return { allowed: true };
}

function normalizeRole(role) {
  const r = String(role || '').trim().toLowerCase();
  return ALLOWED_ROLES.has(r) ? r : null;
}

function enrichWorkstation(row) {
  if (!row) return null;
  const lastHb = row.lastHeartbeatAt || row.last_heartbeat_at || null;
  const lastSeen = row.lastSeenAt || row.last_seen_at || lastHb;
  const lastMs = lastSeen ? new Date(lastSeen).getTime() : 0;
  const status = row.status || 'pending';
  const online = status === 'approved' && lastMs > 0 && (Date.now() - lastMs) <= ONLINE_WINDOW_MS;
  return {
    ...row,
    connection: online ? 'online' : 'offline',
    isOnline: online,
    lastSeenAt: lastSeen,
    deviceTokenHash: undefined,
    device_token_hash: undefined
  };
}

function emitFleetUpdate(req, payload) {
  try {
    const io = req.app.get('io');
    if (io) io.emit('workstations-updated', payload || { at: new Date().toISOString() });
  } catch (_) {}
}

// GET /api/workstations — admin fleet list
router.get('/', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const rows = await dal.listRegisteredWorkstations();
    res.json({
      success: true,
      workstations: (rows || []).map(enrichWorkstation),
      onlineWindowMs: ONLINE_WINDOW_MS
    });
  } catch (error) {
    console.error('Error listing workstations:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/workstations/pairing-code — admin issues short-lived pairing code
router.post('/pairing-code', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const ttlMinutes = Math.min(60, Math.max(5, Number(req.body?.ttlMinutes) || 15));
    const code = generatePairingCode();
    const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString();
    const createdBy = req.user?.username || req.user?.email || req.user?.id || 'admin';
    await dal.createWorkstationPairingCode({ code, expiresAt, createdBy });
    await dal.createActivity({
      action: 'WORKSTATION_PAIRING_CODE_ISSUED',
      details: `Pairing code issued (expires ${expiresAt})`,
      user: createdBy
    });
    res.json({ success: true, code, expiresAt, ttlMinutes });
  } catch (error) {
    console.error('Error creating pairing code:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/workstations/register — first-time / reconnect registration
// Pairing code → approved immediately. Without code → pending admin approval.
router.post('/register', async (req, res) => {
  try {
    const rateCheck = checkWorkstationRegisterRateLimit(req.ip || req.socket?.remoteAddress);
    if (!rateCheck.allowed) {
      res.set('Retry-After', String(rateCheck.retryAfterSeconds));
      return res.status(429).json({
        success: false,
        code: 'WORKSTATION_REGISTER_RATE_LIMITED',
        error: 'Too many workstation registration attempts. Please wait and try again.'
      });
    }
    const body = req.body || {};
    const deviceId = String(body.deviceId || '').trim();
    const deviceRole = normalizeRole(body.deviceRole);
    if (!deviceId || deviceId.length < 8) {
      return res.status(400).json({ success: false, error: 'Valid deviceId is required' });
    }
    if (!deviceRole || deviceRole === 'server') {
      return res.status(400).json({
        success: false,
        error: 'deviceRole must be a workstation role (dispenser, counter, reception, waiting, department)'
      });
    }

    const hostname = String(body.hostname || os.hostname() || '').trim().slice(0, 255);
    const ipAddress = String(body.ipAddress || body.ip || '').trim().slice(0, 64);
    const softwareVersion = String(body.softwareVersion || body.version || '').trim().slice(0, 64);
    const deviceName = String(body.deviceName || hostname || deviceId).trim().slice(0, 255);
    const pairingCode = String(body.pairingCode || '').trim();

    let status = 'pending';
    let deviceToken = null;
    let approvedBy = null;

    if (pairingCode) {
      const consumed = await dal.consumeWorkstationPairingCode(pairingCode, deviceId);
      if (!consumed) {
        return res.status(403).json({
          success: false,
          error: 'Invalid or expired pairing code. Ask the Main Server administrator for a new code.'
        });
      }
      status = 'approved';
      deviceToken = generateDeviceToken();
      approvedBy = consumed.createdBy || 'pairing-code';
    }

    const existing = await dal.getRegisteredWorkstationByDeviceId(deviceId);
    if (existing && existing.status === 'disabled') {
      return res.status(403).json({
        success: false,
        error: 'This workstation was disabled by an administrator. Contact the Main Server admin.'
      });
    }

    // Reconnecting approved device with valid token keeps approval
    if (existing && existing.status === 'approved' && body.deviceToken) {
      const expected = existing.deviceTokenHash || existing.device_token_hash;
      if (expected && timingSafeEqualHex(expected, hashToken(body.deviceToken))) {
        const updated = await dal.upsertRegisteredWorkstation({
          deviceId,
          deviceName,
          deviceRole,
          hostname,
          ipAddress,
          softwareVersion,
          status: 'approved',
          lastHeartbeatAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
          metadata: body.metadata || {}
        });
        emitFleetUpdate(req, { action: 'heartbeat', deviceId });
        return res.json({
          success: true,
          status: 'approved',
          workstation: enrichWorkstation(updated),
          deviceToken: body.deviceToken,
          message: 'Workstation reconnected'
        });
      }
    }

    const payload = {
      deviceId,
      deviceName,
      deviceRole,
      hostname,
      ipAddress,
      softwareVersion,
      status,
      deviceTokenHash: deviceToken ? hashToken(deviceToken) : (existing && existing.deviceTokenHash) || null,
      approvedAt: status === 'approved' ? new Date().toISOString() : null,
      approvedBy: status === 'approved' ? approvedBy : null,
      lastSeenAt: new Date().toISOString(),
      lastHeartbeatAt: status === 'approved' ? new Date().toISOString() : null,
      metadata: body.metadata || {}
    };

    const row = await dal.upsertRegisteredWorkstation(payload);
    await dal.createActivity({
      action: status === 'approved' ? 'WORKSTATION_REGISTERED' : 'WORKSTATION_PENDING',
      details: `${deviceRole} workstation ${deviceName || deviceId} (${status})`,
      user: approvedBy || 'system'
    });
    emitFleetUpdate(req, { action: 'register', deviceId, status });

    res.status(status === 'approved' ? 200 : 202).json({
      success: true,
      status,
      workstation: enrichWorkstation(row),
      deviceToken: deviceToken || undefined,
      message: status === 'approved'
        ? 'Workstation approved and registered'
        : 'Registration pending administrator approval'
    });
  } catch (error) {
    console.error('Error registering workstation:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/workstations/heartbeat
router.post('/heartbeat', async (req, res) => {
  try {
    const body = req.body || {};
    const deviceId = String(body.deviceId || '').trim();
    const deviceToken = String(body.deviceToken || '').trim();
    if (!deviceId || !deviceToken) {
      return res.status(400).json({ success: false, error: 'deviceId and deviceToken are required' });
    }
    const existing = await dal.getRegisteredWorkstationByDeviceId(deviceId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Workstation not registered' });
    }
    if (existing.status === 'disabled' || existing.status === 'rejected') {
      return res.status(403).json({ success: false, error: `Workstation is ${existing.status}` });
    }
    if (existing.status !== 'approved') {
      return res.status(403).json({ success: false, error: 'Workstation is pending approval', status: existing.status });
    }
    const expected = existing.deviceTokenHash || existing.device_token_hash;
    if (!expected || !timingSafeEqualHex(expected, hashToken(deviceToken))) {
      return res.status(401).json({ success: false, error: 'Invalid device token' });
    }

    const updated = await dal.upsertRegisteredWorkstation({
      deviceId,
      hostname: body.hostname != null ? String(body.hostname).trim().slice(0, 255) : undefined,
      ipAddress: body.ipAddress != null ? String(body.ipAddress).trim().slice(0, 64) : undefined,
      softwareVersion: body.softwareVersion != null ? String(body.softwareVersion).trim().slice(0, 64) : undefined,
      deviceName: body.deviceName != null ? String(body.deviceName).trim().slice(0, 255) : undefined,
      assignedEntityType: body.assignedEntityType,
      assignedEntityId: body.assignedEntityId,
      lastHeartbeatAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      status: 'approved'
    });

    res.json({ success: true, workstation: enrichWorkstation(updated) });
  } catch (error) {
    console.error('Error workstation heartbeat:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/workstations/:id/approve
router.post('/:id/approve', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const id = req.params.id;
    const existing = await dal.getRegisteredWorkstationById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Workstation not found' });
    }
    const deviceToken = generateDeviceToken();
    const approvedBy = req.user?.username || req.user?.email || req.user?.id || 'admin';
    const updated = await dal.upsertRegisteredWorkstation({
      deviceId: existing.deviceId || existing.device_id,
      status: 'approved',
      deviceTokenHash: hashToken(deviceToken),
      approvedAt: new Date().toISOString(),
      approvedBy,
      lastSeenAt: new Date().toISOString()
    });
    await dal.createActivity({
      action: 'WORKSTATION_APPROVED',
      details: `Approved workstation ${existing.deviceName || existing.device_id}`,
      user: approvedBy
    });
    emitFleetUpdate(req, { action: 'approve', deviceId: existing.deviceId || existing.device_id });
    res.json({
      success: true,
      workstation: enrichWorkstation(updated),
      deviceToken,
      message: 'Workstation approved. Deliver the device token to the workstation once; it is not shown again.'
    });
  } catch (error) {
    console.error('Error approving workstation:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/workstations/:id/disable
router.post('/:id/disable', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const existing = await dal.getRegisteredWorkstationById(req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Workstation not found' });
    }
    const updated = await dal.upsertRegisteredWorkstation({
      deviceId: existing.deviceId || existing.device_id,
      status: 'disabled',
      disabledAt: new Date().toISOString()
    });
    await dal.createActivity({
      action: 'WORKSTATION_DISABLED',
      details: `Disabled workstation ${existing.deviceName || existing.device_id}`,
      user: req.user?.username || 'admin'
    });
    emitFleetUpdate(req, { action: 'disable', deviceId: existing.deviceId || existing.device_id });
    res.json({ success: true, workstation: enrichWorkstation(updated) });
  } catch (error) {
    console.error('Error disabling workstation:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// PATCH /api/workstations/:id — reassignment / rename
router.patch('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const existing = await dal.getRegisteredWorkstationById(req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Workstation not found' });
    }
    const body = req.body || {};
    const role = body.deviceRole != null ? normalizeRole(body.deviceRole) : null;
    const updated = await dal.upsertRegisteredWorkstation({
      deviceId: existing.deviceId || existing.device_id,
      deviceName: body.deviceName != null ? String(body.deviceName).trim().slice(0, 255) : undefined,
      deviceRole: role || undefined,
      assignedEntityType: body.assignedEntityType !== undefined ? body.assignedEntityType : undefined,
      assignedEntityId: body.assignedEntityId !== undefined ? body.assignedEntityId : undefined,
      status: body.status && ['pending', 'approved', 'disabled', 'rejected'].includes(body.status)
        ? body.status
        : undefined
    });
    emitFleetUpdate(req, { action: 'update', deviceId: existing.deviceId || existing.device_id });
    res.json({ success: true, workstation: enrichWorkstation(updated) });
  } catch (error) {
    console.error('Error updating workstation:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

module.exports = router;
