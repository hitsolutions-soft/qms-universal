const express = require('express');
const { mediaStreamLimiter } = require('../middleware/routeRateLimits');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const dal = require('../config/dal');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const {
  validateVideoFile,
  MAX_VIDEO_FILE_SIZE_BYTES,
  MAX_VIDEO_DURATION_SECONDS
} = require('../services/mediaValidationService');
const {
  isAcceptedUploadExtension,
  ACCEPTED_UPLOAD_EXTENSIONS,
  getFfmpegTools
} = require('../services/ffmpegTools');

const isElectron = Boolean(process.versions && process.versions.electron);

/**
 * Resolves persistent uploads directory outside disposable packaging directories.
 */
const getUploadDir = (sub = '') => {
  let base;
  if (process.env.UPLOADS_DIR) {
    base = path.isAbsolute(process.env.UPLOADS_DIR)
      ? process.env.UPLOADS_DIR
      : path.join(process.cwd(), process.env.UPLOADS_DIR);
  } else if (isElectron && process.env.APPDATA) {
    base = path.join(process.env.APPDATA, 'Hospital Queue Management System', 'uploads');
  } else {
    const cwdUploads = path.join(process.cwd(), 'uploads');
    const backendUploads = path.join(__dirname, '..', 'uploads');
    base = fs.existsSync(backendUploads) ? backendUploads : cwdUploads;
  }
  const full = sub ? path.join(base, sub) : base;
  if (!fs.existsSync(full)) {
    fs.mkdirSync(full, { recursive: true });
  }
  return full;
};

// Multer disk storage streaming directly to temporary files (never buffers large videos in RAM)
const tempStorage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, getUploadDir('temp'));
  },
  filename: function (req, file, cb) {
    const tempName = `tmp-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.tmp`;
    req._inFlightTempPath = path.join(getUploadDir('temp'), tempName);
    cb(null, tempName);
  }
});

const uploadVideo = multer({
  storage: tempStorage,
  limits: {
    fileSize: MAX_VIDEO_FILE_SIZE_BYTES
  },
  fileFilter: function (req, file, cb) {
    if (!isAcceptedUploadExtension(file.originalname)) {
      return cb(new Error(
        `Unsupported video format. Accepted containers: ${ACCEPTED_UPLOAD_EXTENSIONS.join(', ')}`
      ));
    }
    cb(null, true);
  }
}).single('video');

const { MediaProcessor } = require('../services/mediaProcessingService');
const processor = new MediaProcessor();
processor.ready.catch(err => console.error('[media-processing] Initialization:', err.message));

// Bounded in-memory stream metadata cache so HTTP 206 byte-range chunks do not query PostgreSQL on every chunk
const MEDIA_STREAM_CACHE_TTL_MS = 60000;
const MEDIA_STREAM_CACHE_MAX = 64;
const mediaStreamMetaCache = new Map(); // id -> { at, filePath, mimeType, filename }

function invalidateMediaStreamCache(id) {
  if (id) {
    mediaStreamMetaCache.delete(String(id));
  } else {
    mediaStreamMetaCache.clear();
  }
}

function getCachedMediaStreamMeta(id) {
  const entry = mediaStreamMetaCache.get(String(id));
  if (!entry) return null;
  if (Date.now() - entry.at > MEDIA_STREAM_CACHE_TTL_MS) {
    mediaStreamMetaCache.delete(String(id));
    return null;
  }
  return entry;
}

function setCachedMediaStreamMeta(id, meta) {
  if (mediaStreamMetaCache.size >= MEDIA_STREAM_CACHE_MAX) {
    const oldest = mediaStreamMetaCache.keys().next().value;
    mediaStreamMetaCache.delete(oldest);
  }
  mediaStreamMetaCache.set(String(id), { ...meta, at: Date.now() });
}

function presentMedia(record) {
  if (!record) return record;
  const version = record.id || record.filename || Date.now();
  return {
    ...record,
    streamUrl: `/api/media/${record.id}/stream?v=${encodeURIComponent(version)}`,
    publicUrl: `/uploads/videos/${record.filename}?v=${encodeURIComponent(version)}`
  };
}

function presentDisplay(display) {
  if (!display || typeof display !== 'object') return display;
  return {
    ...display,
    settings: { ...(display.settings || {}), videoSound: false }
  };
}

/**
 * After a new video is ready, optionally assign it to a Universal WAT display
 * (and/or replace the previous media assignment on all displays using it).
 * Active Video A keeps playing until this succeeds and emits display-updated.
 */
async function applyPreparedMediaToDisplays(io, record, options = {}) {
  const applyDisplayId = options.applyDisplayId || null;
  const previousMediaId = options.previousMediaId || null;
  const streamUrl = presentMedia(record).streamUrl;
  const targets = new Map();

  if (applyDisplayId) {
    const display = await dal.getDisplayById(applyDisplayId);
    if (display) targets.set(String(display.id), display);
  }

  if (previousMediaId) {
    const using = await dal.getDisplaysUsingMedia(previousMediaId, '');
    for (const d of using || []) targets.set(String(d.id), d);
  }

  const updatedDisplays = [];
  for (const display of targets.values()) {
    const nextSettings = {
      ...(display.settings || {}),
      mediaId: record.id,
      videoUrl: streamUrl,
      mediaVersion: record.id,
      videoSound: false
    };
    const updated = await dal.updateDisplay(display.id, { settings: nextSettings });
    updatedDisplays.push(presentDisplay(updated));
    if (io) {
      try {
        io.emit('display-updated', { type: 'update', display: presentDisplay(updated) });
        io.emit('display-status-updated', {
          displayId: updated.displayId,
          enabled: updated.enabled,
          status: updated.status
        });
      } catch (e) {
        console.error('Display media-assign notification:', e.message);
      }
    }
  }
  return updatedDisplays;
}

async function handleProcessedUpload(req, res) {
  try { await processor.checkCapacity(); }
  catch (err) { return res.status(503).json({ success: false, error: err.message }); }
  let aborted = false;
  const cleanup = () => {
    const file = req._inFlightTempPath || (req.file && req.file.path);
    if (file) fs.promises.unlink(file).catch(() => {});
  };
  req.once('aborted', () => { aborted = true; cleanup(); });
  uploadVideo(req, res, async err => {
    if (aborted || err || !req.file) {
      cleanup();
      if (!aborted) return res.status(400).json({ success: false, error: err ? err.message : 'No video file uploaded.' });
      return;
    }
    if (!req.body || req.body.qmsProcessingVersion !== '1') {
      cleanup();
      return res.status(409).json({ success: false, error: 'Reload this admin page with Ctrl+F5 to enable automatic video processing, then upload again.' });
    }
    if (!isAcceptedUploadExtension(req.file.originalname)) {
      cleanup();
      return res.status(400).json({
        success: false,
        error: `Unsupported video format. Accepted containers: ${ACCEPTED_UPLOAD_EXTENSIONS.join(', ')}`
      });
    }

    const applyDisplayId = String(req.body.applyDisplayId || req.body.replaceDisplayId || '').trim() || null;
    const previousMediaId = String(req.body.previousMediaId || '').trim() || null;

    try {
      // Early FFprobe validation (duration, video stream). Failures keep Video A active.
      await validateVideoFile(req.file.path, req.file.originalname);

      const io = req.app.get('io');
      const job = await processor.enqueue({
        tempPath: req.file.path,
        originalFilename: req.file.originalname,
        finalDir: getUploadDir('videos')
      }, async prepared => {
        const record = await dal.createMediaFile({
          filename: prepared.filename,
          originalFilename: prepared.originalFilename,
          storagePath: `videos/${prepared.filename}`,
          mimeType: 'video/mp4',
          fileSize: prepared.fileSize,
          duration: prepared.durationSeconds,
          status: 'ready'
        });
        const media = presentMedia(record);
        let appliedDisplays = [];
        try {
          appliedDisplays = await applyPreparedMediaToDisplays(io, record, {
            applyDisplayId,
            previousMediaId
          });
        } catch (assignErr) {
          console.error('Media assign after processing:', assignErr.message);
        }
        try {
          if (io) {
            io.emit('media-updated', {
              type: 'create',
              media,
              appliedDisplayIds: appliedDisplays.map(d => d.displayId || d.id),
              mediaVersion: record.id
            });
          }
        } catch (e) {
          console.error('Media notification:', e.message);
        }
        return {
          success: true,
          message: appliedDisplays.length
            ? 'Video prepared and assigned. Connected Universal WAT displays will switch to the new video.'
            : 'Video prepared and fully checked. Preview before assigning to displays.',
          videoUrl: media.publicUrl,
          filename: prepared.filename,
          media,
          appliedDisplays,
          durationSeconds: prepared.durationSeconds,
          width: prepared.width || null,
          height: prepared.height || null
        };
      });
      if (!res.destroyed) return res.status(202).json({ success: true, processing: true, jobId: job.id });
    } catch (e) {
      cleanup();
      if (!res.destroyed) return res.status(400).json({ success: false, error: e.message });
    }
  });
}
router.post('/upload', authenticateToken, requireAdmin, handleProcessedUpload);

router.get('/tools-status', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { toPublicToolsStatus } = require('../services/ffmpegTools');
    const raw = typeof processor.toolsStatus === 'function' ? processor.toolsStatus() : getFfmpegTools();
    // Public status only — never expose filesystem paths, credentials, or host internals.
    const tools = toPublicToolsStatus(raw);
    res.set('Cache-Control', 'no-store').json({
      success: true,
      tools
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/jobs', authenticateToken, requireAdmin, async (req, res) => {
  try { res.set('Cache-Control', 'no-store').json({ success: true, jobs: await processor.list() }); }
  catch (err) { res.status(503).json({ success: false, error: err.message }); }
});
router.post('/jobs/:id/cancel', authenticateToken, requireAdmin, async (req, res) => {
  try { res.json({ success: true, job: await processor.cancel(req.params.id) }); }
  catch (err) { res.status(409).json({ success: false, error: err.message }); }
});
router.get('/jobs/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const job = await processor.get(req.params.id);
    if (!job) return res.status(404).json({ success: false, error: 'Processing job not found. Check the media list.' });
    res.set('Cache-Control', 'no-store').json({ success: true, job });
  } catch (err) { res.status(503).json({ success: false, error: err.message }); }
});
router.handleProcessedUpload = handleProcessedUpload;

/**
 * GET /api/media
 * Lists all ready media items.
 */
router.get('/', async (req, res) => {
  try {
    const mediaList = await dal.getMediaFiles();
    const enriched = mediaList.map(presentMedia);
    return res.json({ success: true, media: enriched });
  } catch (err) {
    console.error('Error fetching media files:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/media/:id
 * Retrieves metadata for a specific media item.
 */
router.get('/:id', async (req, res) => {
  try {
    // Reserved static segments already handled above (tools-status, jobs, stream)
    const item = await dal.getMediaFileById(req.params.id);
    if (!item) {
      return res.status(404).json({ success: false, error: 'Media file not found.' });
    }
    return res.json({
      success: true,
      media: presentMedia(item)
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Stream helper for HTTP 206 Byte-Range streaming (non-blocking fs.promises.stat + ETag 304 + immutable versioned caching).
 */
async function handleRangeStream(req, res, filePath, mimeType, options = {}) {
  let stat;
  try { stat = await fs.promises.stat(filePath); } catch (_) {
    return res.status(404).json({ success: false, error: 'Video file not found on disk.' });
  }
  if (!stat.isFile()) return res.status(404).end();
  const size = stat.size;
  const etag = `"${stat.size}-${Number(stat.mtimeMs) || 0}"`;
  const isVersioned = Boolean(options.isVersioned || (req.query && req.query.v));
  const cacheControl = isVersioned
    ? 'public, max-age=86400, immutable'
    : 'public, max-age=120, must-revalidate';

  let start = 0, end = size - 1, partial = false;
  const range = req.headers.range;
  const match = typeof range === 'string' && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (match && (match[1] || match[2])) {
    partial = true;
    if (!match[1]) {
      const suffix = Number(match[2]);
      if (!Number.isSafeInteger(suffix) || suffix <= 0 || !size) return res.status(416).set({ 'Content-Range': `bytes */${size}` }).end();
      start = Math.max(0, size - suffix);
    } else {
      start = Number(match[1]);
      end = match[2] ? Number(match[2]) : size - 1;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) return res.status(416).set({ 'Content-Range': `bytes */${size}` }).end();
      end = Math.min(end, size - 1);
    }
  }

  // Serve 304 Not Modified for non-range revalidation requests matching ETag
  const ifNoneMatch = req.headers['if-none-match'];
  if (!partial && ifNoneMatch && String(ifNoneMatch).trim() === etag) {
    res.writeHead(304, {
      'ETag': etag,
      'Cache-Control': cacheControl,
      'Accept-Ranges': 'bytes'
    });
    return res.end();
  }

  const headers = {
    'Accept-Ranges': 'bytes',
    'Content-Length': Math.max(0, end - start + 1),
    'Content-Type': mimeType || 'video/mp4',
    'Cache-Control': cacheControl,
    'ETag': etag
  };
  if (partial) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  if (req.method === 'HEAD' || !size) { res.writeHead(partial ? 206 : 200, headers); return res.end(); }
  const stream = fs.createReadStream(filePath, { start, end, highWaterMark: 128 * 1024 });
  const cleanup = () => stream.destroy();
  res.once('close', cleanup);
  stream.once('error', err => {
    console.error('Video stream read failed:', err.code || 'READ_ERROR');
    if (!res.headersSent) res.status(500).end(); else res.destroy();
  });
  stream.once('open', () => { if (!res.destroyed) { res.writeHead(partial ? 206 : 200, headers); stream.pipe(res); } else cleanup(); });
}


const resolveVideoFilePath = (filename) => {
  const safeFilename = path.basename(filename);
  const primary = path.join(getUploadDir('videos'), safeFilename);
  if (fs.existsSync(primary)) return primary;
  const fallback1 = path.join(process.cwd(), 'uploads', 'videos', safeFilename);
  if (fs.existsSync(fallback1)) return fallback1;
  const fallback2 = path.join(__dirname, '..', 'uploads', 'videos', safeFilename);
  if (fs.existsSync(fallback2)) return fallback2;
  return primary;
};

/**
 * GET /api/media/:id/stream
 * HTTP Byte-Range video streaming endpoint by media ID.
 */
router.get('/:id/stream', mediaStreamLimiter, async (req, res) => {
  try {
    const mediaId = req.params.id;
    let cached = getCachedMediaStreamMeta(mediaId);
    if (!cached) {
      const item = await dal.getMediaFileById(mediaId);
      if (!item) {
        return res.status(404).json({ success: false, error: 'Media file metadata not found.' });
      }
      const filePath = resolveVideoFilePath(item.filename);
      cached = { filePath, mimeType: item.mimeType || 'video/mp4', filename: item.filename };
      setCachedMediaStreamMeta(mediaId, cached);
    }

    return await handleRangeStream(req, res, cached.filePath, cached.mimeType, {
      isVersioned: Boolean(req.query && req.query.v)
    });
  } catch (err) {
    console.error('Error streaming media:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/media/stream/:filename
 * HTTP Byte-Range video streaming endpoint by filename directly.
 */
router.get('/stream/:filename', mediaStreamLimiter, async (req, res) => {
  try {
    const filePath = resolveVideoFilePath(req.params.filename);

    const ext = path.extname(filePath).toLowerCase();
    const mimeType = ext === '.webm' ? 'video/webm' : 'video/mp4';

    return await handleRangeStream(req, res, filePath, mimeType, {
      isVersioned: Boolean(req.query && req.query.v)
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/media/:id
 * Safely removes a video file if not currently assigned to any active display.
 */
router.delete('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const item = await dal.getMediaFileById(req.params.id);
    if (!item) {
      return res.status(404).json({ success: false, error: 'Media item not found.' });
    }

    const usingDisplays = await dal.getDisplaysUsingMedia(item.id, item.filename);
    if (usingDisplays && usingDisplays.length > 0) {
      const names = usingDisplays.map(d => `${d.name || d.displayId} (${d.displayId})`).join(', ');
      return res.status(400).json({
        success: false,
        error: `Cannot delete video: it is currently assigned to display(s): ${names}. Reassign those displays before deleting.`
      });
    }

    await dal.deleteMediaFile(item.id);
    invalidateMediaStreamCache(item.id);

    const filePath = resolveVideoFilePath(item.filename);
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
        console.log(`🗑️ Removed physical media file: ${filePath}`);
      } catch (fileErr) {
        console.warn(`⚠️ Could not remove file on disk (${filePath}):`, fileErr.message);
      }
    }

    const io = req.app.get('io');
    if (io) {
      io.emit('media-updated', { type: 'delete', mediaId: item.id });
    }

    return res.json({
      success: true,
      message: `Video "${item.originalFilename || item.filename}" deleted successfully.`
    });
  } catch (err) {
    console.error('Error deleting media file:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
