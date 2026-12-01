'use strict';

/**
 * Centralized FFmpeg / FFprobe resolver for HitzQMS media processing.
 *
 * Precedence (each tool independently):
 *  1. Explicit valid QMS_FFMPEG_PATH / QMS_FFPROBE_PATH (or FFMPEG_PATH / FFPROBE_PATH)
 *  2. Main Server runtime configuration (qms-runtime.json videoTools)
 *  3. Packaged application resources (resources/video-tools)
 *  4. Supported standard installation location (C:\QMS-VideoTools)
 *  5. Development runtime (.peshawar-dev/runtime/video-tools or QMS_RUNTIME_ROOT)
 *  6. Common Program Files installs / PATH
 *
 * Availability requires successful -version execution (exit code 0), not mere file existence.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { getQmsDataDir } = require('../config/qmsRuntimePaths');

const STANDARD_INSTALL_DIR = 'C:\\QMS-VideoTools';
const PROGRAMDATA_RUNTIME = path.join(
  getQmsDataDir(),
  'qms-runtime.json'
);
const DIAGNOSTICS_FILE = path.join(
  getQmsDataDir(),
  'video-tools-diagnostics.json'
);

/** Extensions accepted for upload; actual streams are validated by FFprobe. */
const ACCEPTED_UPLOAD_EXTENSIONS = Object.freeze([
  '.mp4', '.mov', '.mkv', '.avi', '.webm', '.wmv', '.m4v',
  '.mpg', '.mpeg', '.3gp', '.ts', '.mts', '.m2ts', '.flv', '.ogv'
]);

const MAX_VIDEO_DURATION_SECONDS = parseInt(process.env.MAX_VIDEO_DURATION_SECONDS || '3600', 10);
const MAX_VIDEO_FILE_SIZE_BYTES = parseInt(
  process.env.MAX_VIDEO_FILE_SIZE_BYTES || String(2 * 1024 * 1024 * 1024),
  10
);

const INSTALL_HINT_SERVER =
  'Main Server video processing tools are missing or unhealthy. ' +
  'Repair the Main Server installation (Universal Installer → Repair Existing Installation / Upgrade) ' +
  'so FFmpeg and FFprobe are provisioned under C:\\QMS-VideoTools, ' +
  'or set valid QMS_FFMPEG_PATH and QMS_FFPROBE_PATH on the Main Server. ' +
  'Workstation PCs do not need local FFmpeg/FFprobe.';

function runtimeVideoToolsDir() {
  return path.join(getQmsDataDir(), 'video-tools');
}

function packagedVideoToolsDirs() {
  const dirs = [];
  if (process.resourcesPath) {
    dirs.push(path.join(process.resourcesPath, 'video-tools'));
    dirs.push(path.join(process.resourcesPath, 'app', 'installer', 'video-tools'));
  }
  // Backend may run with cwd = resources/app or install root
  dirs.push(path.join(process.cwd(), '..', 'video-tools'));
  dirs.push(path.join(process.cwd(), 'resources', 'video-tools'));
  dirs.push(path.join(process.cwd(), '..', '..', 'video-tools'));
  // electron asar:false layout: <INSTDIR>/resources/app/backend → ../../video-tools
  dirs.push(path.join(__dirname, '..', '..', '..', 'video-tools'));
  dirs.push(path.join(__dirname, '..', '..', 'video-tools'));
  return [...new Set(dirs.map((d) => path.normalize(d)))];
}

function readRuntimeVideoToolsConfig() {
  try {
    if (!fs.existsSync(PROGRAMDATA_RUNTIME)) return null;
    const raw = fs.readFileSync(PROGRAMDATA_RUNTIME, 'utf8');
    const parsed = JSON.parse(raw);
    const vt = parsed && parsed.videoTools;
    if (!vt || typeof vt !== 'object') return null;
    return {
      ffmpegPath: vt.ffmpegPath || null,
      ffprobePath: vt.ffprobePath || null,
      targetDir: vt.targetDir || null
    };
  } catch (_) {
    return null;
  }
}

function isAbsoluteToolPath(candidate) {
  return path.isAbsolute(candidate) || /^[A-Za-z]:[\\/]/.test(candidate);
}

/**
 * Probe a candidate executable. Returns detailed result (never treats existence alone as ready).
 */
function probeExecutableDetailed(candidate) {
  if (!candidate) {
    return { ok: false, path: null, versionLine: null, error: 'empty_candidate', source: null };
  }
  const abs = isAbsoluteToolPath(candidate);
  if (abs && !fs.existsSync(candidate)) {
    return { ok: false, path: candidate, versionLine: null, error: 'file_missing', source: null };
  }
  const result = spawnSync(candidate, ['-version'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 8000,
    shell: false,
    cwd: abs ? path.dirname(candidate) : undefined
  });
  if (result.error) {
    return {
      ok: false,
      path: candidate,
      versionLine: null,
      error: result.error.code || result.error.message || 'spawn_error',
      source: null
    };
  }
  if (result.status !== 0) {
    return {
      ok: false,
      path: candidate,
      versionLine: String(result.stdout || '').split(/\r?\n/)[0] || null,
      error: `exit_${result.status}`,
      source: null
    };
  }
  return {
    ok: true,
    path: candidate,
    versionLine: String(result.stdout || '').split(/\r?\n/)[0] || 'ok',
    error: null,
    source: null
  };
}

function probeExecutable(candidate) {
  const detailed = probeExecutableDetailed(candidate);
  if (!detailed.ok) return null;
  return { path: detailed.path, versionLine: detailed.versionLine };
}

function buildCandidateList(toolName, envKeys) {
  const runtimeCfg = readRuntimeVideoToolsConfig();
  const packaged = packagedVideoToolsDirs();
  const runtimeDev = runtimeVideoToolsDir();
  const list = [];

  for (const key of envKeys) {
    if (process.env[key]) list.push({ path: process.env[key], source: `env:${key}` });
  }

  if (runtimeCfg) {
    const cfgPath = toolName === 'ffmpeg' ? runtimeCfg.ffmpegPath : runtimeCfg.ffprobePath;
    if (cfgPath) list.push({ path: cfgPath, source: 'runtime_config' });
    if (runtimeCfg.targetDir) {
      list.push({
        path: path.join(runtimeCfg.targetDir, `${toolName}.exe`),
        source: 'runtime_config_dir'
      });
    }
  }

  for (const dir of packaged) {
    list.push({ path: path.join(dir, `${toolName}.exe`), source: 'packaged_resources' });
  }

  list.push({
    path: path.join(STANDARD_INSTALL_DIR, `${toolName}.exe`),
    source: 'standard_install'
  });

  list.push({ path: path.join(runtimeDev, `${toolName}.exe`), source: 'dev_runtime' });
  list.push({ path: path.join(runtimeDev, 'bin', `${toolName}.exe`), source: 'dev_runtime_bin' });

  list.push({
    path: path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ffmpeg', 'bin', `${toolName}.exe`),
    source: 'program_files'
  });
  list.push({
    path: path.join(
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
      'ffmpeg',
      'bin',
      `${toolName}.exe`
    ),
    source: 'program_files_x86'
  });

  list.push({ path: toolName, source: 'path' });

  // Deduplicate by normalized path string while preserving order
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item.path) continue;
    const key = String(item.path).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function resolveToolWithSource(toolName, envKeys) {
  const candidates = buildCandidateList(toolName, envKeys);
  const attempts = [];
  for (const candidate of candidates) {
    const probed = probeExecutableDetailed(candidate.path);
    attempts.push({
      path: candidate.path,
      source: candidate.source,
      ok: probed.ok,
      error: probed.error
    });
    if (probed.ok) {
      return {
        ok: true,
        path: probed.path,
        versionLine: probed.versionLine,
        error: null,
        source: candidate.source,
        attempts
      };
    }
  }
  return {
    ok: false,
    path: null,
    versionLine: null,
    error: attempts.length ? attempts[attempts.length - 1].error || 'not_found' : 'no_candidates',
    source: null,
    attempts
  };
}

function resolveTool(candidates) {
  for (const candidate of candidates) {
    const found = probeExecutable(candidate);
    if (found) return found;
  }
  return null;
}

function writeLocalDiagnostics(report) {
  try {
    const dir = path.dirname(DIAGNOSTICS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const safe = {
      recordedAt: new Date().toISOString(),
      ready: report.ready,
      ffmpegReady: report.ffmpegReady,
      ffprobeReady: report.ffprobeReady,
      ffmpegPath: report.ffmpegPath,
      ffprobePath: report.ffprobePath,
      ffmpegVersion: report.ffmpegVersion,
      ffprobeVersion: report.ffprobeVersion,
      ffmpegSource: report.ffmpegSource,
      ffprobeSource: report.ffprobeSource,
      ffmpegError: report.ffmpegError,
      ffprobeError: report.ffprobeError
    };
    fs.writeFileSync(DIAGNOSTICS_FILE, JSON.stringify(safe, null, 2), 'utf8');
  } catch (_) {
    // Diagnostics must never break media processing.
  }
}

/**
 * Resolve and validate both tools. Always executes -version probes.
 */
function getFfmpegTools(options = {}) {
  const persistDiagnostics = options.persistDiagnostics !== false;

  const ffmpeg = resolveToolWithSource('ffmpeg', ['QMS_FFMPEG_PATH', 'FFMPEG_PATH']);
  const ffprobe = resolveToolWithSource('ffprobe', ['QMS_FFPROBE_PATH', 'FFPROBE_PATH']);

  const report = {
    ready: Boolean(ffmpeg.ok && ffprobe.ok),
    ffmpegReady: Boolean(ffmpeg.ok),
    ffprobeReady: Boolean(ffprobe.ok),
    ffmpegPath: ffmpeg.ok ? ffmpeg.path : null,
    ffprobePath: ffprobe.ok ? ffprobe.path : null,
    ffmpegVersion: ffmpeg.ok ? ffmpeg.versionLine : null,
    ffprobeVersion: ffprobe.ok ? ffprobe.versionLine : null,
    ffmpegSource: ffmpeg.source,
    ffprobeSource: ffprobe.source,
    ffmpegError: ffmpeg.ok ? null : (ffmpeg.error || 'not_found'),
    ffprobeError: ffprobe.ok ? null : (ffprobe.error || 'not_found'),
    processingLocation: 'main_server',
    installHint: INSTALL_HINT_SERVER,
    maxDurationSeconds: MAX_VIDEO_DURATION_SECONDS,
    maxFileSizeBytes: MAX_VIDEO_FILE_SIZE_BYTES,
    acceptedExtensions: ACCEPTED_UPLOAD_EXTENSIONS
  };

  if (persistDiagnostics) {
    writeLocalDiagnostics(report);
  }

  return report;
}

/** Public API shape for /api/media/tools-status (no filesystem paths). */
function toPublicToolsStatus(tools) {
  const t = tools || getFfmpegTools();
  return {
    ready: Boolean(t.ready),
    ffmpegReady: Boolean(t.ffmpegReady),
    ffprobeReady: Boolean(t.ffprobeReady),
    ffmpegConfigured: Boolean(t.ffmpegPath),
    ffprobeConfigured: Boolean(t.ffprobePath),
    ffmpegVersion: t.ffmpegVersion || null,
    ffprobeVersion: t.ffprobeVersion || null,
    ffmpegError: t.ffmpegReady ? null : (t.ffmpegError || 'not_found'),
    ffprobeError: t.ffprobeReady ? null : (t.ffprobeError || 'not_found'),
    processingLocation: 'main_server',
    installHint: t.installHint || INSTALL_HINT_SERVER,
    maxDurationSeconds: t.maxDurationSeconds || MAX_VIDEO_DURATION_SECONDS,
    maxFileSizeBytes: t.maxFileSizeBytes || MAX_VIDEO_FILE_SIZE_BYTES,
    acceptedExtensions: t.acceptedExtensions || ACCEPTED_UPLOAD_EXTENSIONS
  };
}

function isAcceptedUploadExtension(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  return ACCEPTED_UPLOAD_EXTENSIONS.includes(ext);
}

function assertDurationAllowed(durationSeconds) {
  const duration = Number(durationSeconds);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('Could not determine a valid video duration from the uploaded file.');
  }
  // Accept exactly 3600 seconds; reject only when strictly greater.
  if (duration > MAX_VIDEO_DURATION_SECONDS) {
    const durMins = (duration / 60).toFixed(1);
    const maxMins = (MAX_VIDEO_DURATION_SECONDS / 60).toFixed(0);
    throw new Error(
      `Video duration (${durMins} minutes) exceeds the maximum allowed limit of ${maxMins} minutes (${MAX_VIDEO_DURATION_SECONDS} seconds).`
    );
  }
  return duration;
}

module.exports = {
  ACCEPTED_UPLOAD_EXTENSIONS,
  MAX_VIDEO_DURATION_SECONDS,
  MAX_VIDEO_FILE_SIZE_BYTES,
  STANDARD_INSTALL_DIR,
  getFfmpegTools,
  toPublicToolsStatus,
  resolveTool,
  resolveToolWithSource,
  probeExecutableDetailed,
  isAcceptedUploadExtension,
  assertDurationAllowed
};
