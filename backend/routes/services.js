'use strict';

/**
 * Optional Department-Linked Services Catalog API (/api/services)
 * Supports hospitals (e.g., Cardiology -> Consultation, ECG) and general organizations
 * (e.g., Attestation -> Urgent, Regular) without impacting department-only branches.
 */

const express = require('express');
const router = express.Router();
const dal = require('../config/dal');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const { UUID_REGEX, normalizeLocaleMap } = require('../services/feedbackValidator');

// GET /api/services?departmentId=...&active=true|all
router.get('/', async (req, res) => {
  try {
    const { departmentId, active = 'true' } = req.query;
    const where = ['s.is_deleted = FALSE'];
    const params = [];

    if (departmentId && departmentId !== 'all') {
      if (!UUID_REGEX.test(String(departmentId))) {
        return res.status(400).json({ success: false, error: 'Invalid departmentId.' });
      }
      params.push(departmentId);
      where.push(`s.department_id = $${params.length}`);
    }
    if (active === 'true') {
      where.push('s.active = TRUE');
    } else if (active === 'false') {
      where.push('s.active = FALSE');
    }

    const { rows } = await dal.pool.query(
      `SELECT s.*, d.name AS department_name, d.code AS department_code
       FROM services s
       LEFT JOIN departments d ON d.id = s.department_id
       WHERE ${where.join(' AND ')}
       ORDER BY s.display_order ASC, s.name ASC`,
      params
    );

    res.json({
      success: true,
      services: rows.map((r) => ({
        id: r.id,
        departmentId: r.department_id,
        departmentName: r.department_name || '',
        departmentCode: r.department_code || '',
        name: r.name,
        code: r.code,
        labels: r.labels || {},
        active: Boolean(r.active),
        displayOrder: r.display_order,
        createdAt: r.created_at,
        updatedAt: r.updated_at
      }))
    });
  } catch (err) {
    console.error('❌ Error listing services:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/services
router.post('/', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { departmentId, name, code, labels, active = true, displayOrder = 0 } = req.body || {};
    if (!departmentId || !UUID_REGEX.test(String(departmentId))) {
      return res.status(400).json({ success: false, error: 'Valid departmentId is required.' });
    }
    const cleanName = typeof name === 'string' ? name.trim().slice(0, 120) : '';
    const cleanCode = typeof code === 'string'
      ? code.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '_').slice(0, 30)
      : cleanName.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 30);

    if (!cleanName || !cleanCode) {
      return res.status(400).json({ success: false, error: 'Service name and code are required.' });
    }

    const normLabels = normalizeLocaleMap(labels, 160);
    if (!normLabels.en) normLabels.en = cleanName;

    const { rows } = await dal.pool.query(
      `INSERT INTO services (department_id, name, code, labels, active, display_order)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6)
       RETURNING *`,
      [departmentId, cleanName, cleanCode, JSON.stringify(normLabels), Boolean(active), parseInt(displayOrder, 10) || 0]
    );

    res.status(201).json({
      success: true,
      service: {
        id: rows[0].id,
        departmentId: rows[0].department_id,
        name: rows[0].name,
        code: rows[0].code,
        labels: rows[0].labels || {},
        active: Boolean(rows[0].active),
        displayOrder: rows[0].display_order
      }
    });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ success: false, error: 'A service with this code already exists in the selected department.' });
    }
    if (err.code === '23503') {
      return res.status(404).json({ success: false, error: 'Department not found.' });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/services/:id
router.put('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_REGEX.test(String(id))) {
      return res.status(400).json({ success: false, error: 'Invalid service ID.' });
    }
    const { name, code, labels, active, displayOrder } = req.body || {};
    const fields = [];
    const values = [];

    if (name !== undefined) {
      const cleanName = String(name).trim().slice(0, 120);
      if (!cleanName) return res.status(400).json({ success: false, error: 'Service name cannot be blank.' });
      values.push(cleanName);
      fields.push(`name = $${values.length}`);
    }
    if (code !== undefined) {
      const cleanCode = String(code).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '_').slice(0, 30);
      if (!cleanCode) return res.status(400).json({ success: false, error: 'Service code cannot be blank.' });
      values.push(cleanCode);
      fields.push(`code = $${values.length}`);
    }
    if (labels !== undefined) {
      values.push(JSON.stringify(normalizeLocaleMap(labels, 160)));
      fields.push(`labels = $${values.length}::jsonb`);
    }
    if (active !== undefined) {
      values.push(Boolean(active));
      fields.push(`active = $${values.length}`);
    }
    if (displayOrder !== undefined) {
      values.push(parseInt(displayOrder, 10) || 0);
      fields.push(`display_order = $${values.length}`);
    }

    if (fields.length === 0) {
      return res.status(400).json({ success: false, error: 'No fields provided to update.' });
    }

    values.push(id);
    const { rows } = await dal.pool.query(
      `UPDATE services SET ${fields.join(', ')}, updated_at = NOW()
       WHERE id = $${values.length} AND is_deleted = FALSE
       RETURNING *`,
      values
    );
    if (!rows[0]) {
      return res.status(404).json({ success: false, error: 'Service not found.' });
    }

    res.json({
      success: true,
      service: {
        id: rows[0].id,
        departmentId: rows[0].department_id,
        name: rows[0].name,
        code: rows[0].code,
        labels: rows[0].labels || {},
        active: Boolean(rows[0].active),
        displayOrder: rows[0].display_order
      }
    });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ success: false, error: 'A service with this code already exists in this department.' });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE /api/services/:id (soft-delete to preserve historical feedback links)
router.delete('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_REGEX.test(String(id))) {
      return res.status(400).json({ success: false, error: 'Invalid service ID.' });
    }
    const { rows } = await dal.pool.query(
      `UPDATE services SET is_deleted = TRUE, active = FALSE, updated_at = NOW()
       WHERE id = $1 AND is_deleted = FALSE
       RETURNING id`,
      [id]
    );
    if (!rows[0]) {
      return res.status(404).json({ success: false, error: 'Service not found.' });
    }
    res.json({ success: true, deleted: true, id: rows[0].id });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
