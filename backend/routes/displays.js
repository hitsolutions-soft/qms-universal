const express = require('express');
const router = express.Router();
const os = require('os');
const dal = require('../config/dal');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const { canonicalDisplayTheme } = require('../utils/displayThemes');

function presentDisplay(display) {
  if (!display || typeof display !== 'object') return display;
  return {
    ...display,
    settings: { ...(display.settings || {}), videoSound: false }
  };
}

function forceSilentAdvertisementSettings(settings) {
  const next = settings && typeof settings === 'object' ? { ...settings } : {};
  next.videoSound = false;
  return next;
}

const { getPrimaryServerIp } = require('../utils/networkInfo');

function getViewToken(display) {
  if (!display) return null;
  return display.viewToken || display.view_token || null;
}

/**
 * Stable view-only waiting display URL.
 * Prefers opaque view_token so renaming displayId does not break Open/Copy/QR links.
 * Existing /#/waiting/<displayId> and UUID routes remain resolvable by the DAL.
 */
function buildDisplayUrl(req, display) {
  const ip = getPrimaryServerIp(req);
  const port = process.env.PORT || 5000;
  if (typeof display === 'object' && display !== null) {
    if (display.type === 'department') {
      const dept = display.department || (Array.isArray(display.departments) && display.departments[0]);
      if (dept) {
        const deptCode = typeof dept === 'object' ? (dept.code || dept.name) : dept;
        if (deptCode) return `http://${ip}:${port}/#/department/${encodeURIComponent(deptCode)}`;
      }
    }
    if (display.type === 'reception') {
      const viewKey = getViewToken(display) || display.displayId || display.id || display._id;
      return `http://${ip}:${port}/#/reception/${viewKey}`;
    }
    if (display.type === 'counter') {
      const counterId = display.counterId || display.counter || (Array.isArray(display.counters) && display.counters[0]);
      const cVal = typeof counterId === 'object' ? (counterId.id || counterId._id || counterId.counterNumber) : counterId;
      return `http://${ip}:${port}/#/waiting/counter/${cVal || ''}`;
    }
    const viewKey = getViewToken(display) || display.displayId || display.id || display._id;
    return `http://${ip}:${port}/#/waiting/${viewKey}`;
  }
  return `http://${ip}:${port}/#/waiting/${display}`;
}

async function ensureViewToken(display) {
  if (!display) return display;
  if (getViewToken(display)) return display;
  const id = display.id || display._id;
  if (!id || typeof dal.resetDisplayViewToken !== 'function') return display;
  try {
    return await dal.resetDisplayViewToken(id);
  } catch (err) {
    console.warn(`⚠️ Could not ensure view token for display ${id}:`, err.message);
    return display;
  }
}

function formatDisplayLinks(req, display) {
  if (!display) return display;
  return {
    ...display,
    viewToken: getViewToken(display),
    deviceLink: buildDisplayUrl(req, display)
  };
}

// GET /api/displays/generate-id
router.get('/generate-id', async (req, res) => {
  try {
    const prefix = req.query.prefix || 'WAIT';
    const newId = await dal.generateUniqueDisplayId(prefix);
    res.json({ success: true, displayId: newId });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * Public resolve of an opaque waiting-display view link.
 * Returns display identity + config pointer only — view-only, no credentials.
 */
router.get('/view-link/:token', async (req, res) => {
  try {
    const token = String(req.params.token || '').trim();
    if (!token || token.length < 16) {
      return res.status(404).json({
        success: false,
        code: 'DISPLAY_UNAVAILABLE',
        message: 'This waiting display link is unavailable.'
      });
    }

    const display = await dal.getDisplayByViewToken(token);
    if (!display || display.isDeleted) {
      return res.status(404).json({
        success: false,
        code: 'DISPLAY_UNAVAILABLE',
        message: 'This waiting display link is unavailable or has been reset.'
      });
    }

    if (display.enabled === false || display.status === 'disabled') {
      return res.status(403).json({
        success: false,
        code: 'DISPLAY_UNAVAILABLE',
        message: 'This waiting display is currently disabled.'
      });
    }

    const id = display.id || display._id;
    return res.json({
      success: true,
      display: {
        id,
        _id: id,
        name: display.name,
        displayId: display.displayId,
        type: display.type,
        enabled: true
      },
      viewPath: `/waiting/${encodeURIComponent(token)}`,
      deviceLink: buildDisplayUrl(req, display)
    });
  } catch (error) {
    console.error('❌ Error resolving display view link:', error);
    return res.status(500).json({
      success: false,
      code: 'DISPLAY_UNAVAILABLE',
      message: 'This waiting display link is unavailable.'
    });
  }
});

// GET /api/displays - Get all non-deleted displays
router.get('/', async (req, res) => {
  try {
    const displays = await dal.getDisplays();
    const enriched = [];
    for (const disp of displays) {
      const ensured = await ensureViewToken(disp);
      enriched.push(presentDisplay(formatDisplayLinks(req, ensured)));
    }

    res.json({
      success: true,
      serverIp: getPrimaryServerIp(req),
      displays: enriched
    });
  } catch (error) {
    console.error('Error fetching displays:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/displays/:id - Get display by ID, displayId, or stable view_token
router.get('/:id', async (req, res) => {
  try {
    let display = await dal.getDisplayById(req.params.id);
    if (!display) {
      return res.status(404).json({
        success: false,
        code: 'DISPLAY_NOT_FOUND',
        error: 'Display device not found',
        message: 'This waiting display is not registered or has been removed.'
      });
    }
    // Disabled displays stay addressable for the unavailable screen — never alias to another device.
    if (display.enabled !== false) {
      display = await ensureViewToken(display);
    }

    const result = presentDisplay(formatDisplayLinks(req, display));

    res.json({ success: true, display: result });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/displays - Register new display
router.post('/', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { displayId, name, location, type, departments, counters, settings, enabled } = req.body;

    let finalId = displayId ? String(displayId).toUpperCase().trim() : null;
    if (finalId) {
      const isTaken = await dal.isDisplayIdTaken(finalId);
      if (isTaken) {
        return res.status(409).json({
          success: false,
          error: 'Display ID already exists',
          message: 'Display ID already exists'
        });
      }
    }

    let finalType = type || 'waiting';
    let finalSettings = settings ? { ...settings } : {};
    if (Object.prototype.hasOwnProperty.call(finalSettings, 'colorTheme')) {
      const colorTheme = canonicalDisplayTheme(finalSettings.colorTheme);
      if (!colorTheme) {
        return res.status(400).json({
          success: false,
          error: 'Invalid display theme. Use light, dark, navy, or teal.',
          message: 'Invalid display theme. Use light, dark, navy, or teal.',
          field: 'colorTheme'
        });
      }
      finalSettings.colorTheme = colorTheme;
    }
    if (finalSettings.layout === 'universal' || finalType === 'universal') {
      finalType = 'universal';
      finalSettings.layout = 'universal';
      if (finalSettings.soundNotifications === undefined) finalSettings.soundNotifications = false;
    } else if (finalSettings.layout === 'standard') {
      if (finalType === 'universal') finalType = 'waiting';
    }

    finalSettings = forceSilentAdvertisementSettings(finalSettings);

    const created = await dal.createDisplay({
      displayId: finalId,
      name: name || (finalId ? `Waiting Screen (${finalId})` : undefined),
      location: location || '',
      type: finalType,
      departments: Array.isArray(departments) ? departments : [],
      counters: Array.isArray(counters) ? counters : [],
      enabled: enabled !== undefined ? Boolean(enabled) : true,
      settings: finalSettings
    });

    await dal.createActivity({
      action: 'DISPLAY_CREATED',
      details: `Display ${created.displayId} (${created.name}) registered`,
      user: req.user || 'admin'
    });

    displayDataCache.clear();
    const io = req.app.get('io');
    if (io) {
      io.emit('display-updated', { type: 'create', display: presentDisplay(created) });
    }

    const result = presentDisplay(formatDisplayLinks(req, created));

    res.status(201).json({
      success: true,
      message: 'Display device registered successfully',
      display: result
    });
  } catch (error) {
    console.error('Error creating display device:', error);
    if (error.status === 409 || error.code === 'DISPLAY_ID_EXISTS' || error.code === '23505' || (error.message && error.message.includes('displays_display_id_key'))) {
      return res.status(409).json({
        success: false,
        error: 'Display ID already exists',
        message: 'Display ID already exists'
      });
    }
    res.status(500).json({ success: false, error: error.message });
  }
});

// PUT /api/displays/:id - Update display
router.put('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const display = await dal.getDisplayById(req.params.id);
    if (!display) {
      return res.status(404).json({ success: false, error: 'Display device not found' });
    }

    const { displayId, name, location, type, departments, counters, settings, enabled, active, currentContent } = req.body;
    const updates = {};
    if (displayId !== undefined && displayId !== null) {
      const cleanDid = String(displayId).toUpperCase().trim();
      if (cleanDid !== display.displayId) {
        const isTaken = await dal.isDisplayIdTaken(cleanDid);
        if (isTaken) {
          return res.status(409).json({
            success: false,
            error: 'Display ID already exists',
            message: 'Display ID already exists'
          });
        }
        updates.displayId = cleanDid;
      }
    }
    if (name !== undefined) updates.name = name.trim();
    if (location !== undefined) updates.location = location;
    if (type !== undefined) updates.type = type;
    if (departments !== undefined) updates.departments = departments;
    if (counters !== undefined) updates.counters = counters;
    if (enabled !== undefined) updates.enabled = Boolean(enabled);
    if (active !== undefined) updates.active = Boolean(active);
    if (settings !== undefined) {
      const nextSettings = { ...settings };
      if (Object.prototype.hasOwnProperty.call(nextSettings, 'colorTheme')) {
        const colorTheme = canonicalDisplayTheme(nextSettings.colorTheme);
        if (!colorTheme) {
          return res.status(400).json({
            success: false,
            error: 'Invalid display theme. Use light, dark, navy, or teal.',
            message: 'Invalid display theme. Use light, dark, navy, or teal.',
            field: 'colorTheme'
          });
        }
        nextSettings.colorTheme = colorTheme;
      }
      updates.settings = { ...display.settings, ...nextSettings };
    }
    if (currentContent !== undefined) updates.currentContent = currentContent;

    // Normalize type and settings.layout consistency
    const nextLayout = updates.settings ? updates.settings.layout : display.settings?.layout;
    const nextType = updates.type !== undefined ? updates.type : display.type;

    if (nextLayout === 'universal' || nextType === 'universal') {
      if (nextLayout === 'standard') {
        // User explicitly chose Standard layout
        updates.type = 'waiting';
        if (!updates.settings) updates.settings = { ...display.settings };
        updates.settings.layout = 'standard';
      } else {
        // Universal mode
        updates.type = 'universal';
        if (!updates.settings) updates.settings = { ...display.settings };
        updates.settings.layout = 'universal';
        if (updates.settings.soundNotifications === undefined && display.settings?.soundNotifications === undefined) {
          updates.settings.soundNotifications = false;
        }
      }
    } else if (nextLayout === 'standard') {
      if (updates.type === 'universal' || display.type === 'universal') {
        updates.type = 'waiting';
      }
      if (!updates.settings) updates.settings = { ...display.settings };
      updates.settings.layout = 'standard';
    }

    if (updates.settings) {
      updates.settings = forceSilentAdvertisementSettings(updates.settings);
    } else if (display.settings?.videoSound === true) {
      updates.settings = forceSilentAdvertisementSettings(display.settings);
    }

    const updated = await dal.updateDisplay(display.id, updates);

    await dal.createActivity({
      action: 'DISPLAY_UPDATED',
      details: `Display ${updated.displayId} updated`,
      user: req.user || 'admin'
    });

    displayDataCache.clear();
    const io = req.app.get('io');
    if (io) {
      io.emit('display-updated', { type: 'update', display: presentDisplay(updated) });
      io.emit('display-status-updated', {
        displayId: updated.displayId,
        enabled: updated.enabled,
        status: updated.status
      });
    }

    const result = presentDisplay(formatDisplayLinks(req, updated));

    res.json({
      success: true,
      message: 'Display settings updated successfully',
      display: result
    });
  } catch (error) {
    console.error('Error updating display:', error);
    if (error.status === 409 || error.code === 'DISPLAY_ID_EXISTS' || error.code === '23505' || (error.message && error.message.includes('displays_display_id_key'))) {
      return res.status(409).json({
        success: false,
        error: 'Display ID already exists',
        message: 'Display ID already exists'
      });
    }
    res.status(500).json({ success: false, error: error.message });
  }
});

// PATCH /api/displays/:id/toggle - Toggle display enabled
router.patch('/:id/toggle', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const display = await dal.getDisplayById(req.params.id);
    if (!display) {
      return res.status(404).json({ success: false, error: 'Display device not found' });
    }

    const enabled = req.body.enabled !== undefined ? Boolean(req.body.enabled) : !display.enabled;
    const updated = await dal.updateDisplay(display.id, { enabled });

    displayDataCache.clear();
    const io = req.app.get('io');
    if (io) {
      io.emit('display-status-updated', {
        displayId: display.displayId,
        enabled: updated.enabled,
        status: updated.status
      });
      io.emit('display-updated', { type: 'toggle', display: presentDisplay(updated) });
    }

    res.json({
      success: true,
      message: `Display ${display.displayId} ${updated.enabled ? 'enabled' : 'disabled'} successfully`,
      enabled: updated.enabled
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/displays/:id/test-connection - Read-only configuration and route verification
router.get('/:id/test-connection', async (req, res) => {
  try {
    const display = await ensureViewToken(await dal.getDisplayById(req.params.id));
    if (!display) {
      return res.status(404).json({ success: false, error: 'Display device not found' });
    }

    const linked = formatDisplayLinks(req, display);

    res.json({
      success: true,
      displayId: display.displayId,
      name: display.name,
      status: display.status || 'unknown',
      enabled: display.enabled,
      deviceLink: linked.deviceLink,
      viewToken: linked.viewToken,
      lastPing: display.last_ping || display.lastPing || null,
      message: 'Display route and configuration verified. Device presence requires active device socket.'
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/displays/:id/reset-view-link - Admin-only opaque view-link rotation
router.post('/:id/reset-view-link', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const display = await dal.getDisplayById(req.params.id);
    if (!display) {
      return res.status(404).json({ success: false, error: 'Display device not found' });
    }

    const updated = await dal.resetDisplayViewToken(display.id);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Display device not found' });
    }

    await dal.createActivity({
      action: 'DISPLAY_VIEW_LINK_RESET',
      details: `View link rotated for Display ${display.displayId}`,
      user: req.user || 'admin'
    });

    const linked = formatDisplayLinks(req, updated);
    res.json({
      success: true,
      message: 'Waiting display link reset. The previous link is invalid.',
      viewToken: linked.viewToken,
      deviceLink: linked.deviceLink,
      display: presentDisplay(linked)
    });
  } catch (error) {
    console.error('Error resetting display view link:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// DELETE /api/displays/:id - Soft delete display
router.delete('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const display = await dal.getDisplayById(req.params.id);
    if (!display) {
      return res.status(404).json({ success: false, error: 'Display device not found' });
    }

    await dal.deleteDisplay(display.id);

    displayDataCache.clear();
    const io = req.app.get('io');
    if (io) {
      io.emit('display-updated', { type: 'delete', displayId: display.displayId });
    }

    res.json({
      success: true,
      message: `Display ${display.displayId} deactivated successfully`
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Short-lived in-memory cache for display live data (2 seconds TTL)
const displayDataCache = new Map();
const DISPLAY_DATA_CACHE_TTL = 2000;

function clearDisplayDataCache() {
  displayDataCache.clear();
}
router.clearDisplayDataCache = clearDisplayDataCache;

// GET /api/displays/:id/data - Get live display data (Consolidated Batched Query)
router.get('/:id/data', async (req, res) => {
  const cacheKey = req.params.id;
  const noCache = req.query.nocache === '1' || req.query.nocache === 'true' || req.headers['cache-control']?.includes('no-cache');
  const now = Date.now();
  const cached = displayDataCache.get(cacheKey);
  if (!noCache && cached && (now - cached.timestamp < DISPLAY_DATA_CACHE_TTL)) {
    return res.json(cached.data);
  }

  try {
    let display = await dal.getDisplayById(req.params.id);

    // If not found as display record, check if :id is a department code/id (e.g. LAB, dept-LAB)
    if (!display) {
      const cleanId = req.params.id.replace(/^dept-/, '');
      let deptRecord = await dal.getDepartmentByCode(cleanId).catch(() => null);
      if (!deptRecord) {
        deptRecord = await dal.getDepartmentById(cleanId).catch(() => null);
      }
      if (deptRecord) {
        display = {
          _id: `dept-${deptRecord.code || deptRecord.id}`,
          displayId: `dept-${deptRecord.code || deptRecord.id}`,
          name: `${deptRecord.name} Display`,
          type: 'department',
          department: deptRecord,
          departments: [deptRecord],
          enabled: deptRecord.active !== false,
          status: 'online',
          settings: {}
        };
      }
    }

    // Explicit check: If display is completely unknown or has been soft-deleted
    if (!display) {
      let isSoftDeleted = false;
      try {
        const deletedCheck = await dal.pool.query(
          'SELECT display_id, is_deleted, enabled FROM displays WHERE (id::text = $1 OR UPPER(display_id) = UPPER($1))',
          [req.params.id]
        );
        if (deletedCheck.rows.length > 0 && deletedCheck.rows[0].is_deleted) {
          isSoftDeleted = true;
        }
      } catch (_) {}

      return res.status(404).json({
        success: false,
        error: 'DISPLAY_NOT_FOUND',
        notFound: true,
        isDeleted: isSoftDeleted,
        message: isSoftDeleted
          ? `Display screen "${req.params.id}" has been removed and is no longer available.`
          : `Display device "${req.params.id}" not found.`,
        display: {
          displayId: req.params.id,
          name: 'Display Not Found',
          type: 'unknown',
          enabled: false,
          status: 'deleted'
        },
        currentTickets: [],
        departmentCounts: [],
        counters: []
      });
    }

    // Explicit check: If display exists but is disabled
    if (display.enabled === false) {
      return res.json({
        success: true,
        error: 'DISPLAY_DISABLED',
        message: `Display screen "${display.displayId}" is disabled.`,
        display: {
          ...presentDisplay(display),
          deviceLink: buildDisplayUrl(req, display)
        },
        currentTickets: [],
        departmentCounts: [],
        counters: [],
        lastUpdated: new Date()
      });
    }

    const filter = {};
    const isUniversal = display?.settings?.layout === 'universal' || (display?.type === 'universal' && display?.settings?.layout !== 'standard');
    if (!isUniversal) {
      if (display && display.departments && display.departments.length > 0) {
        const deptIds = display.departments.map(d => (typeof d === 'object' ? (d.id || d._id) : d)).filter(Boolean);
        if (deptIds.length > 0) {
          filter.departmentId = deptIds;
        }
      } else if (display && display.department) {
        const dId = typeof display.department === 'object' ? (display.department.id || display.department._id) : display.department;
        if (dId) filter.departmentId = [dId];
      }
    }

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayStartISO = todayStart.toISOString();

    const [counters, currentTickets, allDepts, waitingTicketsResult] = await Promise.all([
      dal.getCounters({
        status: ['active', 'busy', 'serving'],
        ...(filter.departmentId ? { departmentId: filter.departmentId } : {})
      }),
      dal.getTickets({
        status: ['called', 'serving'],
        ...(filter.departmentId ? { departmentId: filter.departmentId } : {})
      }, { limit: 10, orderBy: 'called_at', ascending: false }),
      dal.getDepartments({ active: true }),
      dal.client
        .from('tickets')
        .select('id, department_id')
        .eq('status', 'waiting')
        .gte('generated_at', todayStartISO)
    ]);

    // Group waiting counts in memory
    const waitingCountsByDept = new Map();
    (waitingTicketsResult.data || []).forEach(t => {
      if (t.department_id) {
        const key = String(t.department_id);
        waitingCountsByDept.set(key, (waitingCountsByDept.get(key) || 0) + 1);
      }
    });

    const targetDepts = filter.departmentId 
      ? allDepts.filter(d => filter.departmentId.some(fId => String(fId) === String(d.id)))
      : allDepts;

    const departmentCounts = (targetDepts.length > 0 ? targetDepts : allDepts).map(dept => {
      const deptIdStr = String(dept.id);
      const count = waitingCountsByDept.get(deptIdStr) || 0;
      return {
        _id: dept.id,
        id: dept.id,
        name: dept.name,
        code: dept.code,
        prefix: dept.prefix,
        waitingCount: count
      };
    });

    // Public Display Data Minimization: strip applicant contact info, notes, and internal secrets
    // Non-sensitive routing and identity fields (id, ticketId, counterId, departmentId) are strictly preserved
    const sanitizedTickets = (currentTickets || []).map(t => ({
      _id: t.id || t._id,
      id: t.id || t._id,
      ticketId: t.id || t._id,
      ticketNumber: t.ticketNumber || t.ticket_number || t.number,
      departmentId: t.department_id || t.departmentId || (t.department ? (t.department.id || t.department._id) : null),
      counterId: t.assigned_counter_id || (t.assigned_counter ? (t.assigned_counter.id || t.assigned_counter._id) : (t.assignedCounter ? (t.assignedCounter.id || t.assignedCounter._id) : null)),
      status: t.status,
      calledAt: t.calledAt || t.called_at,
      isRecall: Boolean(t.isRecall || (t.call_count && t.call_count > 1) || (t.callCount && t.callCount > 1)),
      department: t.department ? {
        _id: t.department.id || t.department._id,
        id: t.department.id || t.department._id,
        name: t.department.name,
        code: t.department.code,
        prefix: t.department.prefix
      } : null,
      assignedCounter: t.assigned_counter ? {
        _id: t.assigned_counter.id || t.assigned_counter._id,
        id: t.assigned_counter.id || t.assigned_counter._id,
        counterNumber: t.assigned_counter.counter_number || t.assigned_counter.counterNumber,
        name: t.assigned_counter.name
      } : (t.assignedCounter ? {
        _id: t.assignedCounter.id || t.assignedCounter._id,
        id: t.assignedCounter.id || t.assignedCounter._id,
        counterNumber: t.assignedCounter.counterNumber || t.assignedCounter.counter_number,
        name: t.assignedCounter.name
      } : null)
    }));

    const sanitizedCounters = (counters || []).map(c => {
      const curT = c.current_ticket || c.currentTicket;
      const isServingStatus = curT && (curT.status === 'called' || curT.status === 'serving');
      const deptId = c.department_id || (c.department ? (c.department.id || c.department._id) : null);
      return {
        _id: c.id || c._id,
        id: c.id || c._id,
        counterId: c.id || c._id,
        counterNumber: c.counterNumber || c.counter_number,
        departmentId: deptId,
        name: c.name,
        status: isServingStatus ? 'busy' : (c.status === 'busy' ? 'active' : c.status),
        department: c.department ? {
          _id: c.department.id || c.department._id,
          id: c.department.id || c.department._id,
          name: c.department.name,
          code: c.department.code
        } : null,
        currentTicket: isServingStatus ? {
          _id: curT.id || curT._id,
          id: curT.id || curT._id,
          ticketId: curT.id || curT._id,
          ticketNumber: curT.ticketNumber || curT.ticket_number,
          counterId: c.id || c._id,
          counterNumber: c.counterNumber || c.counter_number,
          departmentId: curT.department_id || curT.departmentId || deptId,
          status: curT.status,
          calledAt: curT.calledAt || curT.called_at,
          isRecall: Boolean(curT.isRecall || (curT.call_count && curT.call_count > 1) || (curT.callCount && curT.callCount > 1))
        } : null
      };
    });

    const displayData = {
      success: true,
      display: {
        ...presentDisplay(display),
        deviceLink: buildDisplayUrl(req, display)
      },
      currentTickets: sanitizedTickets,
      departmentCounts: departmentCounts || [],
      counters: sanitizedCounters,
      lastUpdated: new Date()
    };

    displayDataCache.set(cacheKey, { timestamp: now, data: displayData });

    res.json(displayData);
  } catch (error) {
    console.error('Error fetching display data:', error);
    res.json({
      success: false,
      display: { displayId: req.params.id, name: 'Waiting Area Display', type: 'waiting', enabled: true, status: 'offline' },
      currentTickets: [],
      departmentCounts: [],
      counters: [],
      lastUpdated: new Date()
    });
  }
});

module.exports = router;