const express = require('express');
const router = express.Router();
const dal = require('../config/dal');
const { authenticateToken, requireAdmin } = require('../middleware/auth');

// Helper function to enrich department records with live ticket counts and active counters
async function enrichDepartments(departments) {
  if (!Array.isArray(departments) || departments.length === 0) return [];

  const todayStartISO = dal.getTodayStartISO ? dal.getTodayStartISO('Asia/Karachi') : new Date().toISOString();
  const todayEndISO = dal.getTodayEndISO ? dal.getTodayEndISO('Asia/Karachi') : new Date().toISOString();

  return await Promise.all(
    departments.map(async (dept) => {
      const [waitingCount, servingCount, servedToday, skippedToday, totalTicketsToday] = await Promise.all([
        dal.countTickets({
          department_id: dept.id,
          status: 'waiting'
        }),
        dal.countTickets({
          department_id: dept.id,
          status: ['called', 'serving']
        }),
        dal.countTickets({
          department_id: dept.id,
          status: 'completed',
          completed_at_gte: todayStartISO,
          completed_at_lte: todayEndISO
        }),
        dal.countTickets({
          department_id: dept.id,
          status: 'skipped',
          skipped_at_gte: todayStartISO,
          skipped_at_lte: todayEndISO
        }),
        dal.countTickets({
          department_id: dept.id,
          generated_at_gte: todayStartISO,
          generated_at_lte: todayEndISO
        })
      ]);

      const counters = dept.counters || (await dal.getCounters({ departmentId: dept.id }));
      const activeCounters = counters.filter(c => ['active', 'busy', 'serving', 'available'].includes(c.status) && c.enabled !== false).length;

      return {
        _id: dept.id,
        id: dept.id,
        name: dept.name,
        code: dept.code,
        prefix: dept.prefix,
        estimatedWaitTime: dept.estimatedWaitTime || dept.estimated_wait_time || 15,
        active: dept.active !== false,
        queueStatus: dept.queueStatus || dept.queue_status || (dept.active !== false ? 'active' : 'ended'),
        displaySettings: dept.displaySettings || dept.display_settings || {
          backgroundColor: '#0284c7',
          textColor: '#ffffff',
          showInDispenser: true
        },
        counters: counters,
        waitingCount,
        servingCount,
        servedToday,
        completedCount: servedToday,
        skippedToday,
        totalTicketsToday,
        activeCounters,
        totalCounters: counters.length,
        createdAt: dept.createdAt || dept.created_at,
        updatedAt: dept.updatedAt || dept.updated_at
      };
    })
  );
}

// GET /api/departments - Get all active departments with enhanced counts
router.get('/', async (req, res) => {
  try {
    const { active = 'true' } = req.query;
    const departments = await dal.getDepartments({ active });
    const enriched = await enrichDepartments(departments);
    res.json(enriched);
  } catch (error) {
    console.error('❌ Error fetching departments:', error);
    res.status(500).json({ error: 'Failed to fetch departments', details: error.message });
  }
});

// GET /api/departments/all - Get all departments for admin with enhanced counts
router.get('/all', async (req, res) => {
  try {
    const departments = await dal.getDepartments({ active: 'all' });
    const enriched = await enrichDepartments(departments);
    res.json(enriched);
  } catch (error) {
    console.error('❌ Error fetching all departments:', error);
    res.status(500).json({ error: 'Failed to fetch departments', details: error.message });
  }
});

// POST /api/departments - Create department
router.post('/', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { name, code, prefix, estimatedWaitTime = 15, displaySettings } = req.body;

    const trimmedName = (typeof name === 'string' ? name : '').trim();
    const trimmedCode = (typeof code === 'string' ? code : '').trim().toUpperCase();
    const trimmedPrefix = (typeof prefix === 'string' ? prefix : '').trim().toUpperCase();

    if (!trimmedName || !trimmedCode || !trimmedPrefix) {
      return res.status(400).json({ error: 'Department Name, Code, and Prefix are required and cannot be blank' });
    }

    if (!/^[A-Z0-9]{1,4}$/.test(trimmedPrefix)) {
      return res.status(400).json({ error: 'Ticket Prefix must be 1 to 4 alphanumeric characters (e.g. C, OPD, R1)' });
    }

    if (!/^[A-Z0-9_-]{2,10}$/.test(trimmedCode)) {
      return res.status(400).json({ error: 'Department Code must be 2 to 10 alphanumeric characters (e.g. CARD, OPD, RAD)' });
    }

    const existingName = await dal.getDepartmentByName(trimmedName);
    if (existingName) {
      return res.status(400).json({ error: `Department name "${trimmedName}" already exists` });
    }

    const existingCode = await dal.getDepartmentByCode(trimmedCode);
    if (existingCode) {
      return res.status(400).json({ error: `Department code "${trimmedCode}" already exists` });
    }

    const existingPrefix = await dal.getDepartmentByPrefix(trimmedPrefix);
    if (existingPrefix) {
      return res.status(400).json({ error: `Ticket prefix "${trimmedPrefix}" is already in use by department "${existingPrefix.name}"` });
    }

    const parsedWaitTime = Math.max(1, Math.min(240, parseInt(estimatedWaitTime) || 15));

    const created = await dal.createDepartment({
      name: trimmedName,
      code: trimmedCode,
      prefix: trimmedPrefix,
      estimatedWaitTime: parsedWaitTime,
      displaySettings: displaySettings || {
        backgroundColor: '#0284c7',
        textColor: '#ffffff',
        showInDispenser: true
      }
    });

    try {
      await dal.pool.query(
        `INSERT INTO activities (action, department_id, user_id, details)
         VALUES ($1, $2, $3, $4)`,
        ['create_department', created.id, req.user?.id || req.user?._id || null, `Department ${trimmedName} (${trimmedCode}) created`]
      );
    } catch (e) {
      console.warn('Failed to record activity log for department creation:', e.message);
    }

    const io = req.app.get('io');
    if (io) {
      io.emit('department-created', created);
      io.emit('departments-updated');
    }

    console.log(`✅ Department created: ${trimmedName} (${trimmedCode})`);

    res.status(201).json({
      success: true,
      department: created,
      message: `Department "${trimmedName}" created successfully`
    });
  } catch (error) {
    if (error.code === '23505') {
      let field = 'attribute';
      let msg = 'A department with this value already exists (concurrent conflict).';
      const detail = (error.detail || '') + ' ' + (error.message || '') + ' ' + (error.constraint || '');
      if (detail.includes('code') || detail.includes('uq_departments_code_lower')) {
        field = 'code';
        msg = 'Department code already exists (concurrent conflict)';
      } else if (detail.includes('prefix') || detail.includes('uq_departments_prefix_upper')) {
        field = 'prefix';
        msg = 'Ticket prefix already exists (concurrent conflict)';
      } else if (detail.includes('name') || detail.includes('uq_departments_name_lower')) {
        field = 'name';
        msg = 'Department name already exists (concurrent conflict)';
      }
      return res.status(400).json({ error: msg, field, conflict: true });
    }
    console.error('❌ Error creating department:', error);
    res.status(500).json({ error: 'Failed to create department', details: error.message });
  }
});

// PUT /api/departments/:id - Update department
router.put('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const existing = await dal.getDepartmentById(req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Department not found' });
    }

    const updates = { ...req.body };

    // Validate and trim Name if provided
    if (updates.name !== undefined) {
      const trimmedName = (typeof updates.name === 'string' ? updates.name : '').trim();
      if (!trimmedName) {
        return res.status(400).json({ error: 'Department Name cannot be blank' });
      }
      const existingName = await dal.getDepartmentByName(trimmedName);
      if (existingName && String(existingName.id) !== String(req.params.id)) {
        return res.status(400).json({ error: `Department name "${trimmedName}" is already in use by another department` });
      }
      updates.name = trimmedName;
    }

    // Validate and trim Code if provided
    if (updates.code !== undefined) {
      const trimmedCode = (typeof updates.code === 'string' ? updates.code : '').trim().toUpperCase();
      if (!trimmedCode) {
        return res.status(400).json({ error: 'Department Code cannot be blank' });
      }
      if (!/^[A-Z0-9_-]{2,10}$/.test(trimmedCode)) {
        return res.status(400).json({ error: 'Department Code must be 2 to 10 alphanumeric characters' });
      }
      const existingCode = await dal.getDepartmentByCode(trimmedCode);
      if (existingCode && String(existingCode.id) !== String(req.params.id)) {
        return res.status(400).json({ error: `Department code "${trimmedCode}" is already in use by another department` });
      }
      updates.code = trimmedCode;
    }

    // Validate and trim Prefix if provided
    if (updates.prefix !== undefined) {
      const trimmedPrefix = (typeof updates.prefix === 'string' ? updates.prefix : '').trim().toUpperCase();
      if (!trimmedPrefix) {
        return res.status(400).json({ error: 'Ticket Prefix cannot be blank' });
      }
      if (!/^[A-Z0-9]{1,4}$/.test(trimmedPrefix)) {
        return res.status(400).json({ error: 'Ticket Prefix must be 1 to 4 alphanumeric characters' });
      }
      const existingPrefix = await dal.getDepartmentByPrefix(trimmedPrefix);
      if (existingPrefix && String(existingPrefix.id) !== String(req.params.id)) {
        return res.status(400).json({ error: `Ticket prefix "${trimmedPrefix}" is already in use by department "${existingPrefix.name}"` });
      }

      // If prefix is changing, verify no active tickets exist in this department
      if (trimmedPrefix !== existing.prefix) {
        const activeTicketsCount = await dal.countTickets({
          department_id: req.params.id,
          status: ['waiting', 'called', 'serving', 'hold']
        });
        if (activeTicketsCount > 0) {
          return res.status(400).json({
            error: `Cannot change ticket prefix from "${existing.prefix}" to "${trimmedPrefix}" while active tickets (${activeTicketsCount}) exist in this department. Please complete or cancel active tickets first.`
          });
        }
      }
      updates.prefix = trimmedPrefix;
    }

    if (updates.estimatedWaitTime !== undefined) {
      updates.estimatedWaitTime = Math.max(1, Math.min(240, parseInt(updates.estimatedWaitTime) || 15));
    }

    const updated = await dal.updateDepartment(req.params.id, updates);

    try {
      await dal.pool.query(
        `INSERT INTO activities (action, department_id, user_id, details)
         VALUES ($1, $2, $3, $4)`,
        ['update_department', updated.id, req.user?.id || req.user?._id || null, `Department ${updated.name} updated`]
      );
    } catch (e) {
      console.warn('Failed to record activity log for department update:', e.message);
    }

    const io = req.app.get('io');
    if (io) {
      io.emit('department-updated', updated);
      io.emit('departments-updated');
    }

    res.json({
      success: true,
      department: updated,
      message: 'Department updated successfully'
    });
  } catch (error) {
    if (error.code === '23505') {
      let field = 'attribute';
      let msg = 'A department with this value already exists (concurrent conflict).';
      const detail = (error.detail || '') + ' ' + (error.message || '') + ' ' + (error.constraint || '');
      if (detail.includes('code') || detail.includes('uq_departments_code_lower')) {
        field = 'code';
        msg = 'Department code already exists (concurrent conflict)';
      } else if (detail.includes('prefix') || detail.includes('uq_departments_prefix_upper')) {
        field = 'prefix';
        msg = 'Ticket prefix already exists (concurrent conflict)';
      } else if (detail.includes('name') || detail.includes('uq_departments_name_lower')) {
        field = 'name';
        msg = 'Department name already exists (concurrent conflict)';
      }
      return res.status(400).json({ error: msg, field, conflict: true });
    }
    if (error.message && error.message.includes('Cannot change ticket prefix')) {
      return res.status(400).json({ error: error.message });
    }
    console.error('❌ Error updating department:', error);
    res.status(500).json({ error: 'Failed to update department', details: error.message });
  }
});

// DELETE /api/departments/:id - Delete department with transactional integrity and row locking
router.delete('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const result = await dal.deleteDepartment(req.params.id, {
      userId: req.user?.id || req.user?._id || null
    });

    if (result && result.notFound) {
      return res.status(404).json({ error: 'Department not found' });
    }

    const deptName = result?.department?.name || 'Department';
    console.log(`✅ Department deleted: ${deptName}`);

    const io = req.app.get('io');
    if (io) {
      io.emit('department-deleted', req.params.id);
      io.emit('departments-updated');
    }

    res.json({
      success: true,
      message: `Department "${deptName}" deleted successfully`
    });
  } catch (error) {
    if (error.statusCode === 400 || (error.message && (
      error.message.includes('Cannot delete department') ||
      error.message.includes('ticket record') ||
      error.message.includes('historical activity') ||
      error.message.includes('assigned counter') ||
      error.message.includes('dedicated display') ||
      error.message.includes('multi-department display') ||
      error.message.includes('kiosk dispenser') ||
      error.message.includes('active user')
    ))) {
      return res.status(400).json({ error: error.message });
    }
    console.error('❌ Error deleting department:', error);
    res.status(500).json({ error: 'Failed to delete department', details: error.message });
  }
});

// GET /api/departments/:id/queue - Get department waiting queue
router.get('/:id/queue', async (req, res) => {
  try {
    const tickets = await dal.getWaitingQueue(req.params.id);
    res.json(tickets);
  } catch (error) {
    console.error('❌ Error fetching department queue:', error);
    res.status(500).json({ error: 'Failed to fetch department queue', details: error.message });
  }
});

// GET /api/departments/:id/held - Get department held tickets (scoped to authorized operators)
router.get('/:id/held', authenticateToken, async (req, res) => {
  try {
    const deptId = req.params.id;
    const department = await dal.getDepartmentById(deptId);
    if (!department) {
      return res.status(404).json({ error: 'Department not found' });
    }

    // Role and Scope Authorization:
    // Admin has access to all departments.
    // Non-admin: verify department association via counter or user profile.
    if (req.user && req.user.role !== 'admin') {
      let authorized = false;

      const userDeptId = req.user.department_id || req.user.departmentId || req.user.department?.id || req.user.department?._id;
      if (userDeptId && String(userDeptId) === String(deptId)) {
        authorized = true;
      }

      const userCounterId = req.user.counter_id || 
                            req.user.counterId || 
                            req.user.counter?.id || 
                            req.user.counter?._id || 
                            (typeof req.user.counter === 'string' ? req.user.counter : null);

      if (!authorized && userCounterId) {
        const counter = await dal.getCounterById(userCounterId);
        if (counter) {
          const counterDeptId = counter.departmentId || counter.department_id || counter.department?.id || counter.department?._id;
          if (counter.type === 'all' || (counterDeptId && String(counterDeptId) === String(deptId))) {
            authorized = true;
          }
        }
      }

      if (!authorized) {
        return res.status(403).json({
          error: `Access denied: You are not authorized to view held tickets for department ${department.name || deptId}`
        });
      }
    }

    const tickets = await dal.getTickets({
      departmentId: deptId,
      status: 'hold'
    }, {
      orderBy: 'hold_at',
      ascending: false
    });

    res.json(tickets);
  } catch (error) {
    console.error('❌ Error fetching department held tickets:', error);
    res.status(500).json({ error: 'Failed to fetch department held tickets', details: error.message });
  }
});

// GET /api/departments/:id/stats - Get department statistics
router.get('/:id/stats', async (req, res) => {
  try {
    const department = await dal.getDepartmentById(req.params.id);
    if (!department) {
      return res.status(404).json({ error: 'Department not found' });
    }

    const todayStartISO = dal.getTodayStartISO ? dal.getTodayStartISO('Asia/Karachi') : new Date().toISOString();
    const todayEndISO = dal.getTodayEndISO ? dal.getTodayEndISO('Asia/Karachi') : new Date().toISOString();

    const [waitingCount, servedToday, totalServed, completedTickets, counters] = await Promise.all([
      dal.countTickets({ department_id: department.id, status: 'waiting' }),
      dal.countTickets({ department_id: department.id, status: 'completed', completed_at_gte: todayStartISO, completed_at_lte: todayEndISO }),
      dal.countTickets({ department_id: department.id, status: 'completed' }),
      dal.getTickets({ departmentId: department.id, status: 'completed', completed_at_gte: todayStartISO, completed_at_lte: todayEndISO }, { limit: 100 }),
      dal.getCounters({ departmentId: department.id })
    ]);

    let totalWaitTime = 0;
    let count = 0;
    for (const t of completedTickets) {
      if (t.servedAt && t.calledAt) {
        totalWaitTime += (new Date(t.servedAt) - new Date(t.calledAt)) / (1000 * 60);
        count++;
      }
    }
    const avgWaitTime = count > 0 ? totalWaitTime / count : 0;

    res.json({
      departmentId: department.id,
      departmentName: department.name,
      waitingCount,
      servedToday,
      totalServed,
      avgWaitTime,
      estimatedWaitTime: department.estimatedWaitTime,
      activeCounters: counters.length
    });
  } catch (error) {
    console.error('❌ Error fetching department stats:', error);
    res.status(500).json({ error: 'Failed to fetch department statistics', details: error.message });
  }
});

// PATCH /api/departments/:id/toggle-active - Toggle department active
router.patch('/:id/toggle-active', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const department = await dal.getDepartmentById(req.params.id);
    if (!department) {
      return res.status(404).json({ error: 'Department not found' });
    }

    const newActive = !department.active;
    const newQueueStatus = newActive ? 'active' : 'ended';

    const updated = await dal.updateDepartment(req.params.id, {
      active: newActive,
      queueStatus: newQueueStatus
    });

    const io = req.app.get('io');
    if (io) {
      io.emit('department-updated', updated);
      io.emit('queue-updated', { departmentId: updated.id, queueStatus: updated.queueStatus });
      io.emit('departments-updated');
    }

    res.json({
      success: true,
      department: updated,
      message: `Department ${updated.active ? 'activated' : 'deactivated'} successfully`
    });
  } catch (error) {
    console.error('❌ Error toggling department status:', error);
    res.status(500).json({ error: 'Failed to toggle department status', details: error.message });
  }
});

// POST /api/departments/:id/start-queue
router.post('/:id/start-queue', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const department = await dal.getDepartmentById(req.params.id);
    if (!department) return res.status(404).json({ error: 'Department not found' });

    const updated = await dal.updateDepartment(req.params.id, { active: true, queueStatus: 'active' });

    const io = req.app.get('io');
    if (io) {
      io.emit('department-updated', updated);
      io.emit('queue-updated', { departmentId: updated.id, queueStatus: 'active' });
      io.emit('departments-updated');
    }

    res.json({ success: true, department: updated, message: `Queue started for ${department.name}` });
  } catch (error) {
    console.error('❌ Error starting queue:', error);
    res.status(500).json({ error: 'Failed to start queue', details: error.message });
  }
});

// POST /api/departments/:id/pause-queue
router.post('/:id/pause-queue', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const department = await dal.getDepartmentById(req.params.id);
    if (!department) return res.status(404).json({ error: 'Department not found' });

    const updated = await dal.updateDepartment(req.params.id, { queueStatus: 'paused' });

    const io = req.app.get('io');
    if (io) {
      io.emit('department-updated', updated);
      io.emit('queue-updated', { departmentId: updated.id, queueStatus: 'paused' });
      io.emit('departments-updated');
    }

    res.json({ success: true, department: updated, message: `Queue paused for ${department.name}` });
  } catch (error) {
    console.error('❌ Error pausing queue:', error);
    res.status(500).json({ error: 'Failed to pause queue', details: error.message });
  }
});

// POST /api/departments/:id/resume-queue
router.post('/:id/resume-queue', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const department = await dal.getDepartmentById(req.params.id);
    if (!department) return res.status(404).json({ error: 'Department not found' });

    const updated = await dal.updateDepartment(req.params.id, { active: true, queueStatus: 'active' });

    const io = req.app.get('io');
    if (io) {
      io.emit('department-updated', updated);
      io.emit('queue-updated', { departmentId: updated.id, queueStatus: 'active' });
      io.emit('departments-updated');
    }

    res.json({ success: true, department: updated, message: `Queue resumed for ${department.name}` });
  } catch (error) {
    console.error('❌ Error resuming queue:', error);
    res.status(500).json({ error: 'Failed to resume queue', details: error.message });
  }
});

// POST /api/departments/:id/end-queue
router.post('/:id/end-queue', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const department = await dal.getDepartmentById(req.params.id);
    if (!department) return res.status(404).json({ error: 'Department not found' });

    const updated = await dal.updateDepartment(req.params.id, { queueStatus: 'ended' });

    const io = req.app.get('io');
    if (io) {
      io.emit('department-updated', updated);
      io.emit('queue-updated', { departmentId: updated.id, queueStatus: 'ended' });
      io.emit('departments-updated');
    }

    res.json({ success: true, department: updated, message: `Queue ended for ${department.name}` });
  } catch (error) {
    console.error('❌ Error ending queue:', error);
    res.status(500).json({ error: 'Failed to end queue', details: error.message });
  }
});

module.exports = router;