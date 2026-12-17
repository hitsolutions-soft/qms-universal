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
const { backupOperationLimiter } = require('../middleware/routeRateLimits');
const {
  createAndVerifyPreResetBackup,
  verifyBackupFile,
  getBackupDirectory,
  validateCustomBackupPath,
  restorePreResetBackup,
} = require('../utils/backupHelper');
const dal = require('../config/dal');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

function safeFilename(name) {
  const base = path.basename(String(name || ''));
  if (!base || base.includes('..') || /[\\/:*?"<>|\0]/.test(base) || !/\.json$/i.test(base)) {
    const err = new Error('Invalid backup filename');
    err.status = 400;
    throw err;
  }
  return base;
}

function resolveFileInsideBackupDir(backupDir, filename) {
  const baseDir = path.resolve(backupDir);
  const safeName = safeFilename(filename);
  const fullPath = path.resolve(baseDir, safeName);
  const rel = path.relative(baseDir, fullPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    const err = new Error('Backup path escapes backup directory');
    err.status = 400;
    throw err;
  }
  return fullPath;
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

router.post('/create', backupOperationLimiter, authenticateToken, requireAdmin, async (req, res) => {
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

router.post('/verify', backupOperationLimiter, authenticateToken, requireAdmin, upload.single('file'), async (req, res) => {
  let tempUploadPath = null;
  try {
    let filePath = null;
    if (req.file && req.file.buffer) {
      const dir = await getBackupDirectory(dal);
      const uniqueName = `upload-verify-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
      filePath = resolveFileInsideBackupDir(dir, uniqueName);
      tempUploadPath = filePath;
      fs.writeFileSync(filePath, req.file.buffer);
    } else if (req.body?.filename) {
      const dir = await getBackupDirectory(dal);
      filePath = resolveFileInsideBackupDir(dir, req.body.filename);
    } else {
      return res.status(400).json({ success: false, error: 'filename or uploaded file required' });
    }
    const result = await verifyBackupFile({ filePath, clientOrPool: dal.pool });
    res.json({
      success: true,
      verified: result.verified,
      counts: result.counts,
      schemaMetadata: result.schemaMetadata,
      targetSchema: result.targetSchema,
    });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, code: err.code || 'BACKUP_VERIFY_FAILED', error: err.message });
  } finally {
    if (tempUploadPath && fs.existsSync(tempUploadPath)) {
      try { fs.unlinkSync(tempUploadPath); } catch (_) {}
    }
  }
});

router.post('/restore', backupOperationLimiter, authenticateToken, requireAdmin, upload.single('file'), async (req, res) => {
  let tempUploadPath = null;
  try {
    let filePath = null;
    if (req.file && req.file.buffer) {
      const dir = await getBackupDirectory(dal);
      const uniqueName = `upload-restore-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
      filePath = resolveFileInsideBackupDir(dir, uniqueName);
      tempUploadPath = filePath;
      fs.writeFileSync(filePath, req.file.buffer);
    } else if (req.body?.filename) {
      const dir = await getBackupDirectory(dal);
      filePath = resolveFileInsideBackupDir(dir, req.body.filename);
    } else {
      return res.status(400).json({ success: false, error: 'filename or uploaded file required' });
    }
    const result = await restorePreResetBackup({ filePath, clientOrPool: dal.pool });
    res.json({ success: true, message: 'Backup restore completed', ...result });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, code: err.code || 'BACKUP_RESTORE_FAILED', error: err.message });
  } finally {
    if (tempUploadPath && fs.existsSync(tempUploadPath)) {
      try { fs.unlinkSync(tempUploadPath); } catch (_) {}
    }
  }
});

router.get('/download/:filename', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const dir = await getBackupDirectory(dal);
    const filePath = resolveFileInsideBackupDir(dir, req.params.filename);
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
    const filePath = resolveFileInsideBackupDir(dir, req.params.filename);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    res.json({ success: true });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

router.post('/config', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const current = await dal.getSystemSettings().catch(() => null);
    const next = { ...(current?.backupSettings || {}) };
    if (body.autoBackupEnabled !== undefined) {
      next.autoBackupEnabled = Boolean(body.autoBackupEnabled);
    }
    if (body.frequency !== undefined) {
      const freq = String(body.frequency).trim().toLowerCase();
      if (!['hourly', 'daily', 'weekly', 'manual'].includes(freq)) {
        return res.status(400).json({ success: false, error: 'Invalid backup frequency.' });
      }
      next.frequency = freq;
    }
    if (body.retentionDays !== undefined) {
      const days = parseInt(body.retentionDays, 10);
      if (!Number.isFinite(days) || days < 1 || days > 3650) {
        return res.status(400).json({ success: false, error: 'retentionDays must be between 1 and 3650.' });
      }
      next.retentionDays = days;
    }
    if (body.customPath !== undefined) {
      if (body.customPath === null || String(body.customPath).trim() === '') {
        next.customPath = null;
      } else {
        next.customPath = validateCustomBackupPath(String(body.customPath));
      }
    }
    if (typeof dal.updateSystemSettings === 'function') {
      await dal.updateSystemSettings({ backupSettings: next });
    }
    res.json({ success: true, backupConfig: next });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, code: err.code || 'BACKUP_CONFIG_FAILED', error: err.message });
  }
});

module.exports = router;
