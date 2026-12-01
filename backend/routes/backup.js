'use strict';

/**
 * Backup API routes.
 * Present in production packages but was missing from this Branch 2 source zip;
 * reimplemented against frontend backupService + isolated Peshawar runtime paths.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const router = express.Router();
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const {
  createAndVerifyPreResetBackup,
  getBackupDirectory,
  restorePreResetBackup,
} = require('../utils/backupHelper');
const dal = require('../config/dal');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 } });

function safeFilename(name) {
  const base = path.basename(String(name || ''));
  if (!base || base.includes('..') || !/\.json$/i.test(base)) {
    const err = new Error('Invalid backup filename');
    err.status = 400;
    throw err;
  }
  return base;
}

async function listBackupFiles(dalRef) {
  const dir = await getBackupDirectory(dalRef);
  if (!fs.existsSync(dir)) return { dir, files: [] };
  const files = fs.readdirSync(dir)
    .filter((f) => /\.json$/i.test(f))
    .map((f) => {
      const full = path.join(dir, f);
      const st = fs.statSync(full);
      return {
        filename: f,
        filePath: full,
        size: st.size,
        date: st.mtime.toISOString(),
        createdAt: st.mtime.toISOString(),
      };
    })
    .sort((a, b) => new Date(b.date) - new Date(a.date));
  return { dir, files };
}

router.get('/status', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { files } = await listBackupFiles(dal);
    const last = files[0] || null;
    const settings = await dal.getSystemSettings().catch(() => null);
    res.json({
      success: true,
      lastBackup: last ? { filename: last.filename, date: last.date, size: last.size } : null,
      backupCount: files.length,
      backupConfig: {
        autoBackupEnabled: Boolean(settings?.backupSettings?.autoBackupEnabled),
        frequency: settings?.backupSettings?.frequency || 'daily',
        customPath: settings?.backupSettings?.customPath || null,
      },
      isolated: process.env.QMS_PESHAWAR_DEV === '1',
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/history', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { files } = await listBackupFiles(dal);
    res.json({ success: true, backups: files, history: files });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/create', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const result = await createAndVerifyPreResetBackup({
      dal,
      adminUser: { id: req.user?.id, username: req.user?.username || 'admin' },
    });
    res.json({
      success: true,
      message: req.body?.label
        ? `Backup created (${req.body.label})`
        : 'Database backup snapshot created successfully',
      backup: result,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/restore', authenticateToken, requireAdmin, upload.single('file'), async (req, res) => {
  try {
    let filePath = null;
    if (req.file && req.file.buffer) {
      const dir = await getBackupDirectory(dal);
      const name = safeFilename(req.file.originalname || `upload-restore-${Date.now()}.json`);
      filePath = path.join(dir, name);
      fs.writeFileSync(filePath, req.file.buffer);
    } else if (req.body?.filename) {
      const dir = await getBackupDirectory(dal);
      filePath = path.join(dir, safeFilename(req.body.filename));
    } else {
      return res.status(400).json({ success: false, error: 'filename or uploaded file required' });
    }
    const result = await restorePreResetBackup({ filePath, clientOrPool: dal.pool });
    res.json({ success: true, message: 'Backup restore completed', ...result });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

router.get('/download/:filename', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const dir = await getBackupDirectory(dal);
    const filePath = path.join(dir, safeFilename(req.params.filename));
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ success: false, error: 'Backup not found' });
    }
    res.download(filePath);
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

router.delete('/:filename', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const dir = await getBackupDirectory(dal);
    const filePath = path.join(dir, safeFilename(req.params.filename));
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    res.json({ success: true });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

router.post('/config', authenticateToken, requireAdmin, async (req, res) => {
  try {
    // Persist lightweight backup preferences into system settings when available
    const current = await dal.getSystemSettings().catch(() => null);
    const next = {
      ...(current?.backupSettings || {}),
      ...(req.body || {}),
    };
    if (typeof dal.updateSystemSettings === 'function') {
      await dal.updateSystemSettings({ backupSettings: next });
    }
    res.json({ success: true, backupConfig: next });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
