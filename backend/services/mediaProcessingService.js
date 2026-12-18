'use strict';
// A single background worker prepares and fully decodes each playback copy.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const net = require('net');
const fsp = fs.promises;
const {
  getFfmpegTools,
  assertDurationAllowed,
  MAX_VIDEO_FILE_SIZE_BYTES
} = require('./ffmpegTools');
const { getQmsDataDir } = require('../config/qmsRuntimePaths');
const MAX_BYTES = MAX_VIDEO_FILE_SIZE_BYTES;
const ACTIVE = new Set(['queued', 'inspecting', 'converting', 'validating', 'publishing']);

class MediaProcessor {
  constructor(options = {}) {
    this.root = options.root || process.env.QMS_MEDIA_PROCESSING_ROOT || path.join(getQmsDataDir(), 'media-processing');
    const tools = getFfmpegTools();
    this.ffmpeg = options.ffmpeg || tools.ffmpegPath || 'C:\\QMS-VideoTools\\ffmpeg.exe';
    this.ffprobe = options.ffprobe || tools.ffprobePath || 'C:\\QMS-VideoTools\\ffprobe.exe';
    this.jobs = new Map(); this.queue = []; this.running = false;
    this.timeout = options.timeout || 4 * 60 * 60 * 1000;
    this.lockPort = options.lockPort === undefined
      ? (process.env.QMS_MEDIA_LOCK_PORT ? Number(process.env.QMS_MEDIA_LOCK_PORT) : 59995)
      : options.lockPort;
    this.child = null; this.currentJob = null; this.writeChains = new Map();
    this.ready = this.initialize();
  }

  toolsStatus() {
    const tools = getFfmpegTools();
    if (tools.ffmpegPath) this.ffmpeg = tools.ffmpegPath;
    if (tools.ffprobePath) this.ffprobe = tools.ffprobePath;
    return tools;
  }
  async initialize() {
    await fsp.mkdir(this.root, { recursive: true });
    const entries = await fsp.readdir(this.root);
    for (const name of entries.filter(n => /^[a-f0-9]{32}\.json$/.test(n))) {
      try {
        const job = JSON.parse(await fsp.readFile(path.join(this.root, name), 'utf8'));
        if (!/^[a-f0-9]{32}$/.test(job.id)) continue;
        this.jobs.set(job.id, job);
      } catch (err) { console.error('[media-processing] Cannot recover job record:', name, err.message); }
    }
  }
  async ensureOwner() {
    await this.ready;
    if (this.owner) return;
    if (!this.ownershipPromise) {
      this.ownershipPromise = (async () => {
        const lock = net.createServer(socket => socket.destroy());
        await new Promise((resolve, reject) => {
          lock.once('error', () => reject(new Error('Another video worker owns port 59995. No job records were changed. Close duplicate QMS server instances.')));
          lock.listen({ host: '127.0.0.1', port: this.lockPort, exclusive: true }, resolve);
        });
        this.lock = lock; lock.unref();
        this.jobs.clear(); await this.initialize();
        // Only the backend handling a request and holding the exclusive lock may
        // recover jobs. Importing this module in a second process is read-only.
        for (const job of this.jobs.values()) if (ACTIVE.has(job.status)) {
          job.status = 'failed'; job.error = 'Previous worker was interrupted. Original retained. Upload again if the video is not in the media list.';
          await this.save(job);
        }
        this.owner = true;
      })().catch(err => { if (this.lock) { this.lock.close(); this.lock = null; } this.ownershipPromise = null; throw err; });
    }
    await this.ownershipPromise;
  }
  async save(job) {
    const file = path.join(this.root, job.id + '.json');
    job.updatedAt = new Date().toISOString();
    job.workerPid = process.pid;
    const snapshot = JSON.stringify(job);
    const write = (this.writeChains.get(job.id) || Promise.resolve()).catch(() => {}).then(async () => {
      await fsp.writeFile(file + '.tmp', snapshot, 'utf8');
      await fsp.rename(file + '.tmp', file);
    });
    this.writeChains.set(job.id, write);
    return write;
  }
  async list() {
    await this.ensureOwner();
    return [...this.jobs.values()].sort((a,b) => (b.createdAt || '').localeCompare(a.createdAt || '')).slice(0, 50).map(j => this.publicJob(j));
  }
  async cancel(id) {
    await this.ensureOwner();
    const job = this.jobs.get(id);
    if (!job) throw new Error('Video job not found.');
    if (!ACTIVE.has(job.status)) return this.publicJob(job);
    if (job.status === 'publishing') throw new Error('Video is being saved. Wait for publication to finish.');
    job.cancelRequested = true;
    if (job.status === 'queued') {
      this.queue = this.queue.filter(item => item.job.id !== id);
      job.status = 'cancelled'; job.error = 'Cancelled by administrator. Original retained.';
      await this.save(job);
    } else if (this.currentJob === job && this.child) {
      this.child.kill();
    }
    return this.publicJob(job);
  }
  checkCancelled(job) { if (job && job.cancelRequested) throw new Error('Cancelled by administrator. Original retained.'); }
  publicJob(job) {
    return { id: job.id, status: job.status, progress: job.progress || 0,
      workerPid: job.workerPid, updatedAt: job.updatedAt, cancelRequested: Boolean(job.cancelRequested), originalFilename: job.originalFilename, error: job.error || null, result: job.result || null };
  }
  async get(id) { await this.ensureOwner(); const job = this.jobs.get(id); return job ? this.publicJob(job) : null; }
  async checkCapacity() {
    await this.ensureOwner();
    const tools = this.toolsStatus();
    if (!tools.ready) {
      throw new Error(
        tools.installHint ||
          'Main Server video tools are missing or unhealthy. Repair the Main Server installation so FFmpeg and FFprobe are available under C:\\QMS-VideoTools, or set QMS_FFMPEG_PATH and QMS_FFPROBE_PATH. Workstation PCs do not need local FFmpeg.'
      );
    }
    this.ffmpeg = tools.ffmpegPath;
    this.ffprobe = tools.ffprobePath;
    if ([...this.jobs.values()].filter(j => ACTIVE.has(j.status)).length >= 3) {
      throw new Error('Three videos are already processing or queued. Wait for one to finish before uploading another.');
    }
    // Best-effort free-space check (need roughly 2x source size available during convert).
    try {
      if (typeof fsp.statfs === 'function') {
        const disk = await fsp.statfs(this.root);
        const free = Number(disk.bavail || disk.bfree || 0) * Number(disk.bsize || 0);
        if (free > 0 && free < 256 * 1024 * 1024) {
          throw new Error('Insufficient disk space for video processing. Free at least 256 MB and try again.');
        }
      }
    } catch (err) {
      if (err && /Insufficient disk space/.test(err.message)) throw err;
    }
  }
  async enqueue(input, publish) {
    await this.checkCapacity();
    // Recheck after the await so concurrent requests cannot overbook the queue.
    if ([...this.jobs.values()].filter(j => ACTIVE.has(j.status)).length >= 3) throw new Error('Video processing queue is full. Wait for a job to finish.');
    const id = crypto.randomBytes(16).toString('hex');
    const job = { id, status: 'queued', stage: 'queued', progress: 0, originalFilename: path.basename(input.originalFilename), createdAt: new Date().toISOString() };
    // Reserve capacity before asynchronous disk operations.
    this.jobs.set(id, job);
    const dir = path.join(this.root, id);
    try {
      await fsp.mkdir(dir);
      const source = path.join(dir, 'original' + path.extname(job.originalFilename).toLowerCase());
      await fsp.copyFile(input.tempPath, source, fs.constants.COPYFILE_EXCL);
      job.source = source;
      await this.save(job);
      await fsp.unlink(input.tempPath);
      this.queue.push({ job, publish, finalDir: input.finalDir });
      setImmediate(() => this.drain());
      return this.publicJob(job);
    } catch (err) {
      job.status = 'failed'; job.error = 'Could not queue video: ' + err.message;
      try { await this.save(job); } catch (_) {}
      throw err;
    }
  }
  run(executable, args, options = {}) {
    return new Promise((resolve, reject) => {
      try { this.checkCancelled(this.currentJob); } catch (err) { reject(err); return; }
      const child = spawn(executable, args, { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      this.child = child;
      // Lower background transcoding priority so video processing never starves ticket generation or printing
      if (child.pid && os.constants && os.constants.priority) {
        try {
          os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
        } catch (_) {}
      }
      let stdout = '', stderr = '', forced = null;
      const timer = setTimeout(() => { forced = new Error('Video processing exceeded four hours. Try a shorter video.'); child.kill(); }, this.timeout);
      const sizeTimer = options.output ? setInterval(() => {
        try { if (fs.statSync(options.output).size > MAX_BYTES) { forced = new Error('Converted video exceeds 2 GB. Use a smaller video.'); child.kill(); } } catch (_) {}
      }, 2000) : null;
      child.stdout.on('data', data => {
        if (options.progress) options.progress(data.toString());
        else if (stdout.length < 1024 * 1024) stdout += data.toString();
      });
      child.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-32768); });
      child.on('error', err => { forced = err; });
      child.on('close', code => {
        if (this.child === child) this.child = null;
        clearTimeout(timer); if (sizeTimer) clearInterval(sizeTimer);
        if (this.currentJob && this.currentJob.cancelRequested) return reject(new Error('Cancelled by administrator. Original retained.'));
        if (forced) return reject(forced);
        if (code !== 0 || (options.strict && stderr.trim())) return reject(new Error('Video check failed: ' + (stderr.trim() || 'process exit ' + code)));
        resolve({ stdout, stderr });
      });
    });
  }
  async inspect(file, strict = true) {
    const result = await this.run(this.ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { strict });
    let data;
    try {
      data = JSON.parse(result.stdout);
    } catch (_) {
      throw new Error('Uploaded file could not be inspected as valid media. The file may be corrupted or unsupported.');
    }
    const video = (data.streams || []).find(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
    const audio = (data.streams || []).find(s => s.codec_type === 'audio');
    if (!video) {
      throw new Error('Uploaded file does not contain a usable video stream.');
    }
    const duration = assertDurationAllowed(Number(data.format && data.format.duration));
    const size = (await fsp.stat(file)).size;
    if (!size || size > MAX_BYTES) throw new Error('Video must be between 1 byte and 2 GB.');
    return { video, audio, duration, size };
  }
  async stage(job, status, progress) { this.checkCancelled(job); job.status = status; job.stage = status; job.progress = progress; await this.save(job); }
  async process(item) {
    const { job, publish, finalDir } = item;
    this.currentJob = job;
    const dir = path.dirname(job.source);
    const output = path.join(dir, 'playback.mp4');
    let finalPath = null, incoming = null, published = false;
    try {
      await this.stage(job, 'inspecting', 0);
      const original = await this.inspect(job.source, false);
      await this.stage(job, 'converting', 1);
      let pending = '', lastPersist = 0;
      // Normalize to browser-compatible H.264/AAC MP4. Preserve aspect ratio; even dimensions for yuv420p.
      // FFmpeg applies input rotation metadata by default unless -noautorotate is set.
      const convertArgs = [
        '-hide_banner', '-v', 'warning', '-nostdin', '-y', '-threads', '2',
        '-i', job.source,
        '-map', '0:' + original.video.index,
        ...(original.audio ? ['-map', '0:' + original.audio.index] : []),
        '-vf', "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p', '-threads', '2',
        ...(original.audio ? ['-c:a', 'aac', '-b:a', '128k'] : ['-an']),
        '-movflags', '+faststart',
        '-progress', 'pipe:1', '-nostats',
        output
      ];
      const conversion = await this.run(this.ffmpeg, convertArgs, {
        output, progress: chunk => {
          pending += chunk;
          const lines = pending.split(/\r?\n/); pending = lines.pop();
          for (const line of lines) if (line.startsWith('out_time_us=')) {
            const seconds = Number(line.slice(12)) / 1e6;
            if (Number.isFinite(seconds)) {
              job.progress = Math.min(89, Math.max(1, Math.floor(seconds / original.duration * 89)));
              if (Date.now() - lastPersist > 5000) {
                lastPersist = Date.now();
                this.save(job).catch(err => console.error('[media-processing] Progress log:', err.message));
              }
            }
          }
        }
      });
      await fsp.writeFile(path.join(dir, 'conversion.log'), conversion.stderr, 'utf8');
      await this.stage(job, 'validating', 90);
      const prepared = await this.inspect(output);
      if (prepared.video.codec_name !== 'h264' || prepared.video.pix_fmt !== 'yuv420p' ||
          Boolean(original.audio) !== Boolean(prepared.audio) || (prepared.audio && prepared.audio.codec_name !== 'aac') ||
          Math.abs(prepared.duration - original.duration) > 2) {
        throw new Error('Converted output failed the format or duration check. Original retained for review.');
      }
      // Full decode validation — ensures the entire duration is playable, not truncated.
      await this.run(this.ffmpeg, ['-hide_banner', '-v', 'error', '-xerror', '-nostdin', '-threads', '2', '-i', output,
        '-map', '0:v:0', ...(prepared.audio ? ['-map', '0:a:0'] : []), '-f', 'null', '-'], { strict: true });
      await this.stage(job, 'publishing', 99);
      await fsp.mkdir(finalDir, { recursive: true });
      const filename = 'media-prepared-' + job.id + '.mp4';
      finalPath = path.join(finalDir, filename); incoming = finalPath + '.pending';
      // Publish atomically: never expose a partial file as the active playback asset.
      await fsp.copyFile(output, incoming, fs.constants.COPYFILE_EXCL);
      await fsp.rename(incoming, finalPath); incoming = null;
      const width = Number(prepared.video.width) || null;
      const height = Number(prepared.video.height) || null;
      const result = await publish({
        filename,
        originalFilename: job.originalFilename,
        fileSize: prepared.size,
        durationSeconds: prepared.duration,
        mimeType: 'video/mp4',
        width,
        height,
        recovered: Boolean(conversion.stderr.trim())
      });
      published = true;
      job.result = result; job.status = 'ready'; job.stage = 'ready'; job.progress = 100;
      await this.save(job);
      await fsp.unlink(output).catch(() => {});
    } catch (err) {
      if (!published && finalPath) await fsp.unlink(finalPath).catch(() => {});
      if (incoming) await fsp.unlink(incoming).catch(() => {});
      await fsp.unlink(output).catch(() => {});
      job.status = published ? 'ready' : job.cancelRequested ? 'cancelled' : 'failed';
      job.error = published ? null : err.message;
      try { await this.save(job); } catch (saveError) { console.error('[media-processing] Job log could not be saved:', saveError.message); }
      console.error('[media-processing]', job.id, err.message);
    } finally { this.currentJob = null; }
  }
  async drain() {
    if (this.running) return;
    this.running = true;
    try { while (this.queue.length) await this.process(this.queue.shift()); }
    finally { this.running = false; }
  }
}
module.exports = { MediaProcessor };
