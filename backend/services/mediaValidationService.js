'use strict';

/**
 * Upload gate for Universal WAT videos.
 * Extension allow-list is a first filter only — FFprobe validates real streams
 * during processing (see mediaProcessingService / ffmpegTools).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const {
  ACCEPTED_UPLOAD_EXTENSIONS,
  MAX_VIDEO_DURATION_SECONDS,
  MAX_VIDEO_FILE_SIZE_BYTES,
  getFfmpegTools,
  isAcceptedUploadExtension,
  assertDurationAllowed
} = require('./ffmpegTools');

const ALLOWED_EXTENSIONS = new Set(ACCEPTED_UPLOAD_EXTENSIONS);

const ALLOWED_MIME_TYPES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
  'video/x-msvideo',
  'video/avi',
  'video/x-ms-wmv',
  'video/mpeg',
  'video/3gpp',
  'video/mp2t',
  'video/x-flv',
  'video/ogg',
  'application/octet-stream'
]);

/**
 * Best-effort FFprobe inspect used before enqueue when tools are available.
 * Does not replace the processor's full inspect + transcode validation.
 */
function probeWithFfprobe(filePath) {
  const tools = getFfmpegTools();
  if (!tools.ready || !tools.ffprobePath) return null;
  const result = spawnSync(
    tools.ffprobePath,
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', filePath],
    { windowsHide: true, encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024 }
  );
  if (result.error || result.status !== 0) {
    const errText = String(result.stderr || result.error && result.error.message || '').trim();
    throw new Error(
      errText
        ? `Uploaded media could not be decoded: ${errText.split(/\r?\n/)[0]}`
        : 'Uploaded media could not be decoded. The file may be corrupted or use an unsupported codec.'
    );
  }
  let data;
  try {
    data = JSON.parse(result.stdout);
  } catch (_) {
    throw new Error('Uploaded file could not be inspected as valid media.');
  }
  const video = (data.streams || []).find(
    (s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic)
  );
  const audio = (data.streams || []).find((s) => s.codec_type === 'audio');
  if (!video) {
    throw new Error('Uploaded file does not contain a usable video stream.');
  }
  const durationSeconds = assertDurationAllowed(Number(data.format && data.format.duration));
  return {
    format: (data.format && data.format.format_name) || 'unknown',
    mimeType: 'application/octet-stream',
    durationSeconds,
    videoCodecs: video.codec_name ? [video.codec_name] : [],
    audioCodecs: audio && audio.codec_name ? [audio.codec_name] : [],
    width: Number(video.width) || null,
    height: Number(video.height) || null,
    hasAudio: Boolean(audio)
  };
}

/**
 * Validates a video file path before enqueue:
 * - existence / non-empty / size limit
 * - accepted extension (not trusted alone)
 * - FFprobe stream + duration check when tools are installed
 */
async function validateVideoFile(filePath, originalFilename = '') {
  if (!fs.existsSync(filePath)) {
    throw new Error('Video file does not exist on disk.');
  }

  const stats = fs.statSync(filePath);
  if (stats.size === 0) {
    throw new Error('Uploaded file is empty (0 bytes).');
  }

  if (stats.size > MAX_VIDEO_FILE_SIZE_BYTES) {
    const sizeMB = (stats.size / (1024 * 1024)).toFixed(1);
    const limitMB = (MAX_VIDEO_FILE_SIZE_BYTES / (1024 * 1024)).toFixed(0);
    throw new Error(`Video file size (${sizeMB} MB) exceeds maximum allowed size of ${limitMB} MB.`);
  }

  const ext = path.extname(originalFilename || filePath).toLowerCase();
  if (originalFilename && !isAcceptedUploadExtension(originalFilename)) {
    throw new Error(
      `Unsupported video format "${ext}". Accepted containers include MP4, MOV, MKV, AVI, WebM, WMV, M4V, MPG/MPEG, 3GP, TS and other FFmpeg-decodable formats.`
    );
  }

  const tools = getFfmpegTools();
  if (!tools.ready) {
    throw new Error(
      'Main Server video tools are missing. Repair the Main Server installation so FFmpeg and FFprobe are available under C:\\QMS-VideoTools, or set QMS_FFMPEG_PATH / QMS_FFPROBE_PATH. Workstation PCs do not need local FFmpeg.'
    );
  }

  const probe = probeWithFfprobe(filePath);
  return {
    valid: true,
    format: probe.format,
    mimeType: probe.mimeType,
    fileSize: stats.size,
    durationSeconds: parseFloat(Number(probe.durationSeconds).toFixed(2)),
    videoCodecs: probe.videoCodecs || [],
    audioCodecs: probe.audioCodecs || [],
    width: probe.width,
    height: probe.height,
    hasAudio: probe.hasAudio
  };
}

/**
 * Generates a collision-resistant, path-traversal-proof filename.
 */
function generateSafeMediaFilename(originalFilename) {
  const ext = path.extname(originalFilename || '.mp4').toLowerCase().replace(/[^a-z0-9.]/g, '') || '.mp4';
  const safeExt = ALLOWED_EXTENSIONS.has(ext) ? ext : '.mp4';
  const timestamp = Date.now();
  const randomHex = crypto.randomBytes(8).toString('hex');
  return `media-${timestamp}-${randomHex}${safeExt}`;
}

module.exports = {
  MAX_VIDEO_DURATION_SECONDS,
  MAX_VIDEO_FILE_SIZE_BYTES,
  ALLOWED_MIME_TYPES,
  ALLOWED_EXTENSIONS,
  ACCEPTED_UPLOAD_EXTENSIONS,
  validateVideoFile,
  probeWithFfprobe,
  generateSafeMediaFilename
};
