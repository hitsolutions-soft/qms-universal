/**
 * Peshawar Universal WAT — video upload, processing, Range streaming, replacement safety.
 *
 * Uses synthetic FFmpeg-generated clips only (no patient data).
 * Distinguishes automated checks from physical one-hour playback (NOT performed here).
 *
 * Prerequisites:
 *   - FFmpeg/FFprobe via C:\QMS-VideoTools, PATH, or .peshawar-dev/runtime/video-tools
 *   - Isolated disposable PostgreSQL via testDatabaseIsolation (when DB tests run)
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const express = require('../backend/node_modules/express');
const jwt = require('../backend/node_modules/jsonwebtoken');

const {
  getFfmpegTools,
  assertDurationAllowed,
  isAcceptedUploadExtension,
  ACCEPTED_UPLOAD_EXTENSIONS,
  MAX_VIDEO_DURATION_SECONDS
} = require('../backend/services/ffmpegTools');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(ROOT, 'scratch', 'universal_wat_video');
const RUNTIME_TOOLS = path.join(ROOT, '.peshawar-dev', 'runtime', 'video-tools');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function run(label, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(`  PASS  ${label}`);
      return true;
    })
    .catch((err) => {
      console.error(`  FAIL  ${label}`);
      console.error(`        ${err && err.stack ? err.stack : err}`);
      return false;
    });
}

function toolsOrSkip() {
  // Prefer workspace runtime tools if present (developer-local, not Branch 1 ProgramData).
  if (fs.existsSync(path.join(RUNTIME_TOOLS, 'ffmpeg.exe'))) {
    process.env.QMS_FFMPEG_PATH = path.join(RUNTIME_TOOLS, 'ffmpeg.exe');
  }
  if (fs.existsSync(path.join(RUNTIME_TOOLS, 'ffprobe.exe'))) {
    process.env.QMS_FFPROBE_PATH = path.join(RUNTIME_TOOLS, 'ffprobe.exe');
  }
  process.env.QMS_RUNTIME_ROOT = path.join(ROOT, '.peshawar-dev', 'runtime');
  const tools = getFfmpegTools();
  return tools;
}

function makeSynthetic(ffmpegPath, outPath, opts = {}) {
  const duration = opts.duration != null ? opts.duration : 2;
  const size = opts.size || '640x360';
  const noAudio = Boolean(opts.noAudio);
  const args = [
    '-hide_banner', '-y',
    '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=25`,
    ...(noAudio ? [] : ['-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=44100']),
    '-t', String(duration),
    '-c:v', opts.vcodec || 'libx264', '-pix_fmt', 'yuv420p',
    ...(noAudio ? ['-an'] : ['-c:a', opts.acodec || 'aac', '-b:a', '64k']),
    ...(opts.extra || []),
    outPath
  ];
  const result = spawnSync(ffmpegPath, args, { windowsHide: true, encoding: 'utf8', timeout: 120000 });
  if (result.status !== 0) {
    throw new Error(`ffmpeg synth failed for ${outPath}: ${result.stderr || result.error}`);
  }
  assert.ok(fs.existsSync(outPath), `synthetic file missing: ${outPath}`);
  return outPath;
}

function httpRequest(port, method, urlPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: urlPath, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks)
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function multipartBody(fields, fileField, filePath, filename) {
  const boundary = '----QmsWatBoundary' + Date.now();
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`
    ));
  }
  const fileBuf = fs.readFileSync(filePath);
  chunks.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`
  ));
  chunks.push(fileBuf);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`
  };
}

async function waitJob(port, token, jobId, timeoutMs = 180000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await httpRequest(port, 'GET', `/api/media/jobs/${jobId}`, {
      Authorization: `Bearer ${token}`
    });
    const json = JSON.parse(res.body.toString('utf8'));
    const job = json.job;
    if (!job) throw new Error('job missing');
    if (job.status === 'ready') return job;
    if (job.status === 'failed' || job.status === 'cancelled') {
      throw new Error(job.error || `job ${job.status}`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('job timeout');
}

async function main() {
  console.log('===============================================================');
  console.log('  PESHAWAR UNIVERSAL WAT VIDEO REGRESSION');
  console.log('===============================================================');

  ensureDir(SCRATCH);
  let passed = 0;
  let failed = 0;
  const tally = async (label, fn) => {
    const ok = await run(label, fn);
    if (ok) passed += 1; else failed += 1;
  };

  await tally('accepted upload extensions include broad containers', () => {
    for (const ext of ['.mp4', '.mov', '.mkv', '.avi', '.webm', '.wmv', '.m4v', '.mpg', '.mpeg', '.3gp', '.ts']) {
      assert.ok(isAcceptedUploadExtension(`clip${ext}`), ext);
    }
    assert.ok(ACCEPTED_UPLOAD_EXTENSIONS.length >= 10);
  });

  await tally('duration gate accepts exactly 3600s and rejects >3600s', () => {
    assert.strictEqual(assertDurationAllowed(3600), 3600);
    assert.strictEqual(assertDurationAllowed(3599.9), 3599.9);
    assert.throws(() => assertDurationAllowed(3600.1), /exceeds/);
    assert.throws(() => assertDurationAllowed(0), /duration/);
    assert.strictEqual(MAX_VIDEO_DURATION_SECONDS, 3600);
  });

  await tally('frontend continuous loop uses loop=true (no premature short cap)', () => {
    const layout = fs.readFileSync(path.join(ROOT, 'frontend/src/components/UniversalDisplayLayout.js'), 'utf8');
    assert.ok(/\bloop\b/.test(layout));
    assert.ok(!/loop=\{false\}/.test(layout), 'UniversalDisplayLayout must not force loop={false}');
    const recovery = fs.readFileSync(path.join(ROOT, 'frontend/src/utils/advertisementRecovery.js'), 'utf8');
    assert.ok(/v\.loop = true/.test(recovery));
    assert.ok(!/forced short|maxDuration\s*=\s*(30|60|300)/i.test(recovery));
  });

  await tally('media routes do not depend on Supabase for local playback', () => {
    const mediaRoute = fs.readFileSync(path.join(ROOT, 'backend/routes/media.js'), 'utf8');
    assert.ok(!/supabase/i.test(mediaRoute));
    assert.ok(/handleRangeStream/.test(mediaRoute));
    assert.ok(/tools-status/.test(mediaRoute));
    assert.ok(/applyDisplayId|previousMediaId/.test(mediaRoute));
  });

  await tally('DisplayManagement passes applyDisplayId for safe replacement', () => {
    const src = fs.readFileSync(path.join(ROOT, 'frontend/src/components/DisplayManagement.js'), 'utf8');
    assert.ok(/applyDisplayId/.test(src));
    assert.ok(/previousMediaId/.test(src));
    assert.ok(/tools-status|getToolsStatus|ffmpegToolsStatus/.test(src));
    assert.ok(/\.mov|\.mkv|\.avi/i.test(src));
  });

  await tally('WaitingArea listens for media-updated recovery', () => {
    const src = fs.readFileSync(path.join(ROOT, 'frontend/src/pages/WaitingArea.js'), 'utf8');
    assert.ok(/media-updated/.test(src));
  });

  const tools = toolsOrSkip();
  if (!tools.ready) {
    console.log('\n  SKIP  FFmpeg/FFprobe not installed — format/transcode/stream integration tests skipped.');
    console.log('        Install to C:\\QMS-VideoTools or .peshawar-dev\\runtime\\video-tools then re-run.');
    console.log(`\nResult: ${passed} passed, ${failed} failed, integration SKIPPED (tools missing)`);
    process.exit(failed ? 1 : 0);
  }

  console.log(`\n  Tools: ${tools.ffmpegPath} / ${tools.ffprobePath}`);
  console.log(`         ${tools.ffmpegVersion}`);

  const ffmpeg = tools.ffmpegPath;
  const samples = {
    mp4: path.join(SCRATCH, 'sample.mp4'),
    mov: path.join(SCRATCH, 'sample.mov'),
    mkv: path.join(SCRATCH, 'sample.mkv'),
    avi: path.join(SCRATCH, 'sample.avi'),
    webm: path.join(SCRATCH, 'sample.webm'),
    noAudio: path.join(SCRATCH, 'no-audio.mp4'),
    portrait: path.join(SCRATCH, 'portrait.mp4'),
    landscape: path.join(SCRATCH, 'landscape.mp4'),
    overHour: path.join(SCRATCH, 'over-hour.mp4'),
    exactHourMeta: path.join(SCRATCH, 'exact-hour-meta.txt'),
    corrupt: path.join(SCRATCH, 'corrupt.mp4')
  };

  await tally('synthesize MP4/MOV/MKV/AVI/WebM/portrait/landscape/no-audio clips', () => {
    makeSynthetic(ffmpeg, samples.mp4, { duration: 2, size: '640x360' });
    makeSynthetic(ffmpeg, samples.mov, { duration: 2, size: '640x360', extra: ['-f', 'mov'] });
    makeSynthetic(ffmpeg, samples.mkv, { duration: 2, size: '640x360', extra: ['-f', 'matroska'] });
    makeSynthetic(ffmpeg, samples.avi, { duration: 2, size: '320x240', vcodec: 'mpeg4', acodec: 'mp3' });
    // WebM often needs libvpx; fall back to mp4 rename only if unavailable.
    try {
      makeSynthetic(ffmpeg, samples.webm, {
        duration: 2,
        size: '640x360',
        vcodec: 'libvpx',
        acodec: 'libvorbis',
        extra: ['-f', 'webm']
      });
    } catch (_) {
      makeSynthetic(ffmpeg, samples.webm.replace(/\.webm$/, '.mp4'), { duration: 2 });
      fs.copyFileSync(samples.webm.replace(/\.webm$/, '.mp4'), samples.webm);
    }
    makeSynthetic(ffmpeg, samples.noAudio, { duration: 2, noAudio: true });
    makeSynthetic(ffmpeg, samples.portrait, { duration: 2, size: '360x640' });
    makeSynthetic(ffmpeg, samples.landscape, { duration: 2, size: '1280x720' });
    // Duration gate unit coverage uses metadata assertion; generating a real 3601s file is expensive.
    // Create a tiny corrupt payload and a marker confirming we do NOT physically play 1 hour here.
    fs.writeFileSync(samples.corrupt, Buffer.from('NOT_A_VIDEO_FILE'));
    fs.writeFileSync(
      samples.exactHourMeta,
      'AUTOMATED: assertDurationAllowed(3600) covered. PHYSICAL 60-minute end-to-end playback NOT performed.\n'
    );
  });

  await tally('validateVideoFile rejects corrupt / accepts no-audio when tools ready', async () => {
    const { validateVideoFile } = require('../backend/services/mediaValidationService');
    await assert.rejects(() => validateVideoFile(samples.corrupt, 'corrupt.mp4'));
    const ok = await validateVideoFile(samples.noAudio, 'no-audio.mp4');
    assert.ok(ok.valid);
    assert.ok(ok.durationSeconds > 0 && ok.durationSeconds <= 3600);
  });

  await tally('MediaProcessor preserves duration and handles no-audio', async () => {
    const { MediaProcessor } = require('../backend/services/mediaProcessingService');
    const root = path.join(SCRATCH, 'processing');
    ensureDir(root);
    const processor = new MediaProcessor({
      root,
      ffmpeg: tools.ffmpegPath,
      ffprobe: tools.ffprobePath,
      lockPort: 0,
      timeout: 120000
    });
    await processor.ready;
    const finalDir = path.join(SCRATCH, 'videos');
    ensureDir(finalDir);
    const src = path.join(SCRATCH, 'upload-noaudio.tmp');
    fs.copyFileSync(samples.noAudio, src);
    const job = await processor.enqueue(
      { tempPath: src, originalFilename: 'no-audio.mp4', finalDir },
      async (prepared) => {
        assert.ok(prepared.filename.endsWith('.mp4'));
        assert.ok(Math.abs(prepared.durationSeconds - 2) < 1.5);
        return { success: true, media: prepared };
      }
    );
    const start = Date.now();
    let ready = null;
    while (Date.now() - start < 120000) {
      ready = await processor.get(job.id);
      if (ready.status === 'ready' || ready.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(ready && ready.status === 'ready', ready && ready.error);
    assert.ok(ready.result && ready.result.success);
  });

  // Optional DB + HTTP route tests (isolated)
  let dbCtx = null;
  try {
    const { setupIsolatedTestDatabase, teardownIsolatedTestDatabase } = require('./testDatabaseIsolation');
    dbCtx = { setupIsolatedTestDatabase, teardownIsolatedTestDatabase };
  } catch (_) {
    dbCtx = null;
  }

  if (dbCtx) {
    let isolation = null;
    try {
      isolation = await dbCtx.setupIsolatedTestDatabase();
      process.env.UPLOADS_DIR = path.join(SCRATCH, 'uploads');
      process.env.QMS_MEDIA_PROCESSING_ROOT = path.join(SCRATCH, 'media-processing-http');
      process.env.QMS_FFMPEG_PATH = tools.ffmpegPath;
      process.env.QMS_FFPROBE_PATH = tools.ffprobePath;
      ensureDir(path.join(process.env.UPLOADS_DIR, 'temp'));
      ensureDir(path.join(process.env.UPLOADS_DIR, 'videos'));

      // Clear require cache so media router picks env
      delete require.cache[require.resolve('../backend/routes/media')];
      delete require.cache[require.resolve('../backend/services/mediaProcessingService')];
      delete require.cache[require.resolve('../backend/services/ffmpegTools')];

      const localPgPool = require('../backend/config/localPgPool');
      await localPgPool.initialize();
      const mediaRouter = require('../backend/routes/media');
      const app = express();
      const emitted = [];
      app.set('io', { emit: (evt, payload) => emitted.push({ evt, payload }) });
      app.use('/api/media', mediaRouter);
      const server = app.listen(0);
      const port = server.address().port;
      const token = jwt.sign(
        {
          userId: '4755a9f5-f3a1-4958-a947-7df32e0007f0',
          id: '4755a9f5-f3a1-4958-a947-7df32e0007f0',
          username: 'admin',
          role: 'admin',
          tokenVersion: 1
        },
        process.env.JWT_SECRET || 'your-jwt-secret-key-here',
        { expiresIn: '1h' }
      );

      await tally('tools-status reports FFmpeg ready', async () => {
        const res = await httpRequest(port, 'GET', '/api/media/tools-status', {
          Authorization: `Bearer ${token}`
        });
        assert.strictEqual(res.status, 200);
        const json = JSON.parse(res.body.toString('utf8'));
        assert.ok(json.success && json.tools.ready);
      });

      await tally('MP4 upload processes to ready H.264 MP4', async () => {
        const { body, contentType } = multipartBody(
          { qmsProcessingVersion: '1' },
          'video',
          samples.mp4,
          'sample.mp4'
        );
        const res = await httpRequest(port, 'POST', '/api/media/upload', {
          Authorization: `Bearer ${token}`,
          'Content-Type': contentType,
          'Content-Length': body.length
        }, body);
        assert.strictEqual(res.status, 202, res.body.toString('utf8'));
        const json = JSON.parse(res.body.toString('utf8'));
        const job = await waitJob(port, token, json.jobId);
        assert.ok(job.result && job.result.media && job.result.media.id);
        global.__watMediaA = job.result.media;
      });

      await tally('HTTP Range playback returns 206', async () => {
        const media = global.__watMediaA;
        assert.ok(media && media.id);
        const res = await httpRequest(port, 'GET', `/api/media/${media.id}/stream`, {
          Range: 'bytes=0-1023'
        });
        assert.strictEqual(res.status, 206);
        assert.ok(res.headers['content-range']);
        assert.ok(res.body.length > 0 && res.body.length <= 1024);
      });

      await tally('failed corrupt upload does not publish media-updated create', async () => {
        emitted.length = 0;
        const { body, contentType } = multipartBody(
          { qmsProcessingVersion: '1' },
          'video',
          samples.corrupt,
          'corrupt.mp4'
        );
        const res = await httpRequest(port, 'POST', '/api/media/upload', {
          Authorization: `Bearer ${token}`,
          'Content-Type': contentType,
          'Content-Length': body.length
        }, body);
        assert.ok(res.status >= 400, 'corrupt upload must fail before publish');
        assert.ok(!emitted.some((e) => e.evt === 'media-updated' && e.payload && e.payload.type === 'create'));
        // Video A remains the last successful media id
        assert.ok(global.__watMediaA && global.__watMediaA.id);
      });

      await tally('replacement upload emits media-updated after success', async () => {
        emitted.length = 0;
        const { body, contentType } = multipartBody(
          {
            qmsProcessingVersion: '1',
            previousMediaId: String(global.__watMediaA.id)
          },
          'video',
          samples.landscape,
          'landscape.mp4'
        );
        const res = await httpRequest(port, 'POST', '/api/media/upload', {
          Authorization: `Bearer ${token}`,
          'Content-Type': contentType,
          'Content-Length': body.length
        }, body);
        assert.strictEqual(res.status, 202, res.body.toString('utf8'));
        const json = JSON.parse(res.body.toString('utf8'));
        const job = await waitJob(port, token, json.jobId);
        assert.ok(job.result && job.result.media);
        assert.ok(emitted.some((e) => e.evt === 'media-updated' && e.payload.type === 'create'));
        global.__watMediaB = job.result.media;
        assert.notStrictEqual(global.__watMediaB.id, global.__watMediaA.id);
      });

      await tally('temp upload directory does not retain in-flight .tmp after success', async () => {
        const tempDir = path.join(process.env.UPLOADS_DIR, 'temp');
        const leftovers = fs.existsSync(tempDir)
          ? fs.readdirSync(tempDir).filter((f) => f.endsWith('.tmp'))
          : [];
        assert.strictEqual(leftovers.length, 0, `leftover temps: ${leftovers.join(',')}`);
      });

      server.close();
      await dbCtx.teardownIsolatedTestDatabase(isolation);
    } catch (err) {
      console.error('  DB/HTTP integration error:', err.message);
      failed += 1;
      if (isolation) {
        try { await dbCtx.teardownIsolatedTestDatabase(isolation); } catch (_) {}
      }
    }
  } else {
    console.log('  SKIP  disposable DB helper unavailable — HTTP/DB integration subset skipped');
  }

  await tally('documentation note: physical 1-hour playback not claimed', () => {
    const note = fs.readFileSync(samples.exactHourMeta, 'utf8');
    assert.ok(/NOT performed/i.test(note));
  });

  console.log('\n---------------------------------------------------------------');
  console.log(`Result: ${passed} passed, ${failed} failed`);
  console.log('NOTE: Automated duration gate tested at 3600s boundary.');
  console.log('      Full physical one-hour continuous playback was NOT executed in this suite.');
  console.log('---------------------------------------------------------------');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
