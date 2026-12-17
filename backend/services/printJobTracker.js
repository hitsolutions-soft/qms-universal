/**
 * In-memory print job ledger with idempotency and recoverable status.
 *
 * States:
 *   queued    — accepted, waiting for device submission
 *   submitted — accepted by local spooler/bridge (NOT proof of physical paper)
 *   failed    — known rejection; retained for retry/reprint
 *   uncertain — timeout/disconnect; physical output unknown
 *
 * Duplicate prevention: same (ticketId, printRequestId) returns the existing job.
 * Reprints use a new printRequestId (or isReprint=true with distinct key).
 * Failed jobs are retained (bounded) so controlled reprints can proceed.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getQmsDataDir } = require('../config/qmsRuntimePaths');

const JOB_STATES = Object.freeze({
  QUEUED: 'queued',
  SUBMITTED: 'submitted',
  FAILED: 'failed',
  UNCERTAIN: 'uncertain',
  RECONCILED: 'reconciled'
});

const MAX_JOBS = 2000;
const RETAIN_MS = 24 * 60 * 60 * 1000; // 24h

class PrintJobTracker {
  constructor(options = {}) {
    this.jobsById = new Map();
    this.idempotencyIndex = new Map(); // key -> jobId
    this.requestIdIndex = new Map(); // printRequestId -> jobId
    this.ticketIndex = new Map(); // ticketId -> latest jobId
    this.maxJobs = options.maxJobs || MAX_JOBS;
    this.retainMs = options.retainMs || RETAIN_MS;
    this.storageFile = options.inMemory ? null : (options.storageFile !== undefined ? options.storageFile : this._resolveStorageFile());
    this._loadPersistedJobs();
  }

  _resolveStorageFile() {
    if (process.env.QMS_PRINT_JOBS_FILE) {
      return path.resolve(process.env.QMS_PRINT_JOBS_FILE);
    }
    const candidates = [
      getQmsDataDir(),
      path.join(__dirname, '..', 'data'),
      path.join(process.cwd(), 'backend', 'data')
    ];
    for (const dir of candidates) {
      try {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        if (fs.existsSync(dir)) return path.join(dir, 'print_jobs.json');
      } catch (_) {}
    }
    return path.join(__dirname, '..', 'data', 'print_jobs.json');
  }

  _appendWal(action, data) {
    if (!this.storageFile) return;
    try {
      const walFile = `${this.storageFile}.wal`;
      const dir = path.dirname(walFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const record = JSON.stringify({ action, data, ts: this._now() }) + '\n';
      const fd = fs.openSync(walFile, 'a');
      fs.writeSync(fd, record);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
    } catch (err) {
      this.lastPersistenceError = err;
      console.error('🛑 [PRINT LEDGER WAL ERROR]:', err.message);
      throw new Error(`PERSISTENCE_FAILED: WAL write failed: ${err.message}`);
    }
  }

  _loadPersistedJobs() {
    try {
      if (!this.storageFile) return;
      const backupFile = `${this.storageFile}.bak`;
      const walFile = `${this.storageFile}.wal`;
      let raw = null;

      // 1. Try reading primary storage file
      if (fs.existsSync(this.storageFile)) {
        try {
          const candidate = fs.readFileSync(this.storageFile, 'utf8');
          if (candidate && candidate.trim()) {
            JSON.parse(candidate); // Strict JSON syntax verification
            raw = candidate;
          }
        } catch (err) {
          console.warn('⚠️ Primary print-jobs ledger corrupted or truncated (interrupted write):', err.message);
        }
      }

      // 2. If primary storage file missing or corrupted, recover from .bak backup file
      if (!raw && fs.existsSync(backupFile)) {
        try {
          const bakCandidate = fs.readFileSync(backupFile, 'utf8');
          if (bakCandidate && bakCandidate.trim()) {
            JSON.parse(bakCandidate);
            raw = bakCandidate;
            console.log('🔄 Successfully recovered print jobs ledger from .bak backup file');
            try { fs.copyFileSync(backupFile, this.storageFile); } catch (_) {}
          }
        } catch (bakErr) {
          console.warn('⚠️ Backup print-jobs ledger also invalid:', bakErr.message);
        }
      }

      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            for (const job of parsed) {
              if (!job || !job.jobId) continue;
              this.jobsById.set(job.jobId, job);
              if (job.printRequestId) this.requestIdIndex.set(job.printRequestId, job.jobId);
              if (job.idempotencyKey) this.idempotencyIndex.set(job.idempotencyKey, job.jobId);
              if (job.ticketId) this.ticketIndex.set(job.ticketId, job.jobId);
            }
          }
        } catch (_) {}
      }

      // 3. Replay Write-Ahead Log (.wal) if uncheckpointed transactions exist
      if (fs.existsSync(walFile)) {
        try {
          const walLines = fs.readFileSync(walFile, 'utf8').split('\n').filter(l => l && l.trim());
          for (const line of walLines) {
            try {
              const entry = JSON.parse(line);
              if (entry && entry.data && entry.data.jobId) {
                const job = entry.data;
                this.jobsById.set(job.jobId, job);
                if (job.printRequestId) this.requestIdIndex.set(job.printRequestId, job.jobId);
                if (job.idempotencyKey) this.idempotencyIndex.set(job.idempotencyKey, job.jobId);
                if (job.ticketId) this.ticketIndex.set(job.ticketId, job.jobId);
              }
            } catch (_) {}
          }
        } catch (walErr) {
          console.warn('⚠️ Could not replay WAL:', walErr.message);
        }
      }

      // 4. Interrupted Job Recovery:
      // Any job loaded with status === 'queued' was in-flight when the backend crashed / restarted.
      // Must be transitioned to UNCERTAIN so operators verify the tray before reprinting.
      let hasInterrupted = false;
      for (const [id, job] of this.jobsById.entries()) {
        if (job && job.status === JOB_STATES.QUEUED) {
          job.status = JOB_STATES.UNCERTAIN;
          job.isUncertain = true;
          job.code = 'INTERRUPTED_ON_RESTART';
          job.statusNote = 'Interrupted during process restart / crash while print was in progress. Requires reconciliation before reprinting.';
          job.interruptedAt = this._now();
          hasInterrupted = true;
        }
      }

      if (hasInterrupted || (fs.existsSync(walFile) && fs.statSync(walFile).size > 0)) {
        this._persistJobs();
      }
    } catch (err) {
      console.warn('⚠️ Could not load persisted print jobs:', err.message);
    }
  }

  _persistJobs() {
    if (!this.storageFile) return;
    try {
      const backupFile = `${this.storageFile}.bak`;
      const walFile = `${this.storageFile}.wal`;
      const jobsArray = Array.from(this.jobsById.values());
      const serialized = JSON.stringify(jobsArray);

      const dir = path.dirname(this.storageFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

      const tempFile = `${this.storageFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;

      // 1. Write to temp file and flush descriptor to disk (fsyncSync)
      const fd = fs.openSync(tempFile, 'w');
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);

      // 2. Safe atomic replacement with backoff retries for Windows locks (NO unsafe unlink!)
      let replaced = false;
      let lastErr = null;
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          fs.renameSync(tempFile, this.storageFile);
          replaced = true;
          break;
        } catch (renameErr) {
          lastErr = renameErr;
          const delay = Math.min(200, 15 * Math.pow(1.5, attempt));
          const start = Date.now();
          while (Date.now() - start < delay) {}
        }
      }

      if (!replaced) {
        // Resilient Windows fallback: if renameSync failed due to EPERM/EACCES/EBUSY,
        // copy temporary snapshot directly over storage file to preserve durable persistence
        try {
          fs.copyFileSync(tempFile, this.storageFile);
          replaced = true;
          try { if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile); } catch (_) {}
        } catch (copyErr) {
          try { if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile); } catch (_) {}
          throw new Error(`PERSISTENCE_FAILED: Failed to replace or copy ${this.storageFile}: rename error: ${lastErr?.message}, copy error: ${copyErr?.message}`);
        }
      }

      // 3. Keep verified backup and truncate WAL now that snapshot is committed
      try { fs.copyFileSync(this.storageFile, backupFile); } catch (_) {}
      if (fs.existsSync(walFile)) {
        try { fs.truncateSync(walFile, 0); } catch (_) {}
      }
      this.lastPersistenceError = null;

    } catch (err) {
      this.lastPersistenceError = err;
      console.error('🛑 [PRINT LEDGER PERSISTENCE ERROR]:', err.message);
      throw err; // Fail closed — DO NOT swallow!
    }
  }

  _now() {
    return Date.now();
  }

  _makeIdempotencyKey(ticketId, printRequestId) {
    const tid = String(ticketId || '').trim();
    const rid = String(printRequestId || '').trim();
    if (tid && rid) {
      return `req:${tid}:${rid}`;
    }
    if (rid) {
      return `rid:${rid}`;
    }
    if (tid) {
      return `orig:${tid}`;
    }
    return null;
  }

  _prune() {
    let pruned = false;
    const cutoff = this._now() - this.retainMs;
    for (const [id, job] of this.jobsById) {
      const ts = job.updatedAt || job.createdAt || 0;
      if (ts < cutoff) {
        pruned = true;
        this.jobsById.delete(id);
        if (job.idempotencyKey) this.idempotencyIndex.delete(job.idempotencyKey);
        if (job.printRequestId) this.requestIdIndex.delete(job.printRequestId);
        if (job.ticketId && this.ticketIndex.get(job.ticketId) === id) {
          this.ticketIndex.delete(job.ticketId);
        }
      }
    }
    // Hard cap: drop oldest successful submitted jobs first
    if (this.jobsById.size > this.maxJobs) {
      const sorted = Array.from(this.jobsById.values())
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      for (const job of sorted) {
        if (this.jobsById.size <= this.maxJobs) break;
        if (job.status === JOB_STATES.SUBMITTED) {
          pruned = true;
          this.jobsById.delete(job.jobId);
          if (job.idempotencyKey) this.idempotencyIndex.delete(job.idempotencyKey);
          if (job.printRequestId) this.requestIdIndex.delete(job.printRequestId);
          if (job.ticketId && this.ticketIndex.get(job.ticketId) === job.jobId) {
            this.ticketIndex.delete(job.ticketId);
          }
        }
      }
    }
    if (pruned) {
      this._persistJobs();
    }
  }

  /**
   * Begin or resume a print job. Returns { job, duplicate }.
   *
   * Idempotency contract:
   * 1. A repeated printRequestId must ALWAYS return the original job (duplicate: true).
   * 2. An intentional reprint requires a new request ID; isReprint: true alone must not bypass duplicate protection.
   */
  beginJob({
    ticketId,
    ticketNumber,
    printRequestId,
    isReprint = false,
    printMode,
    printerName,
    dispenserId
  } = {}) {
    this._prune();

    const tid = String(ticketId || '').trim();
    const rid = String(printRequestId || '').trim();
    const idempotencyKey = this._makeIdempotencyKey(tid, rid);

    // 1. Repeated printRequestId: ALWAYS returns the original job (true idempotency).
    // An intentional reprint requires a new request ID; isReprint: true alone must NEVER bypass duplicate protection.
    if (rid && this.requestIdIndex.has(rid)) {
      const existingId = this.requestIdIndex.get(rid);
      const existing = this.jobsById.get(existingId);
      if (existing) {
        return { job: existing, duplicate: true };
      }
    }

    if (idempotencyKey && this.idempotencyIndex.has(idempotencyKey)) {
      const existingId = this.idempotencyIndex.get(idempotencyKey);
      const existing = this.jobsById.get(existingId);
      if (existing) {
        return { job: existing, duplicate: true };
      }
    }

    // 2. Unkeyed attempts without a printRequestId:
    // If an existing job already exists for this ticket, isReprint: true alone cannot bypass duplicate protection.
    // An intentional reprint requires a new client request ID.
    if (!rid && tid && this.ticketIndex.has(tid)) {
      const priorId = this.ticketIndex.get(tid);
      const priorJob = this.jobsById.get(priorId);
      if (priorJob) {
        return { job: priorJob, duplicate: true };
      }
    }

    // 3. Create fresh tracked job
    const jobId = crypto.randomBytes(8).toString('hex');
    const now = this._now();
    const job = {
      jobId,
      ticketId: tid || null,
      ticketNumber: ticketNumber || null,
      printRequestId: rid || null,
      isReprint: Boolean(isReprint),
      printMode: printMode || null,
      printerName: printerName || null,
      dispenserId: dispenserId || null,
      status: JOB_STATES.QUEUED,
      idempotencyKey,
      physicalOutputConfirmed: false,
      statusNote: 'Queued for device submission. Spooler acceptance is not physical paper proof.',
      error: null,
      code: null,
      createdAt: now,
      updatedAt: now,
      attempts: 1
    };

    this.jobsById.set(jobId, job);
    if (rid) {
      this.requestIdIndex.set(rid, jobId);
    }
    if (idempotencyKey) {
      this.idempotencyIndex.set(idempotencyKey, jobId);
    }
    if (tid) {
      this.ticketIndex.set(tid, jobId);
    }

    this._appendWal('begin', job);
    this._persistJobs();
    return { job, duplicate: false };
  }

  updateJob(jobId, patch = {}) {
    const job = this.jobsById.get(jobId);
    if (!job) return null;
    const allowedStatus = Object.values(JOB_STATES);
    if (patch.status && !allowedStatus.includes(patch.status)) {
      throw new Error(`Invalid print job status: ${patch.status}`);
    }
    Object.assign(job, patch, { updatedAt: this._now() });
    // Never claim physical output from spooler alone
    if (patch.physicalOutputConfirmed === true && patch.status === JOB_STATES.SUBMITTED) {
      job.physicalOutputConfirmed = false;
      job.statusNote = patch.statusNote
        || 'Submitted to printer spooler. Confirmed physical paper delivery requires hardware sensors.';
    }
    this._appendWal('update', job);
    this._persistJobs();
    return job;
  }

  markSubmitted(jobId, extra = {}) {
    return this.updateJob(jobId, {
      status: JOB_STATES.SUBMITTED,
      physicalOutputConfirmed: false,
      statusNote: extra.statusNote
        || 'Submitted to printer spooler / local bridge. Physical paper output is NOT confirmed.',
      ...extra,
      physicalOutputConfirmed: false
    });
  }

  markFailed(jobId, error, code = 'PRINT_FAILED') {
    return this.updateJob(jobId, {
      status: JOB_STATES.FAILED,
      error: error || 'Print failed',
      code,
      physicalOutputConfirmed: false
    });
  }

  markUncertain(jobId, error, code = 'PRINT_UNCERTAIN') {
    return this.updateJob(jobId, {
      status: JOB_STATES.UNCERTAIN,
      error: error || 'Print status uncertain',
      code,
      physicalOutputConfirmed: false,
      statusNote: 'Timeout or disconnect after submit attempt. Physical output is unknown — use controlled reprint if needed.'
    });
  }

  /**
   * Reconciles an uncertain job based on explicit evidence or an explicit operator decision.
   */
  reconcileJob(jobId, resolution = {}) {
    const job = this.jobsById.get(jobId);
    if (!job) return null;
    const resObj = typeof resolution === 'string' ? { statusNote: resolution } : (resolution || {});

    if (resObj.operatorDecision) {
      job.operatorDecision = String(resObj.operatorDecision);
    }
    if (resObj.operatorNotes) {
      job.operatorNotes = String(resObj.operatorNotes);
    }
    if (resObj.operatorActor || resObj.reconciledBy || resObj.actor) {
      job.reconciledBy = resObj.operatorActor || resObj.reconciledBy || resObj.actor;
    }
    if (resObj.spoolerEvidence) {
      job.spoolerEvidence = resObj.spoolerEvidence;
    }

    job.status = (resObj.status && Object.values(JOB_STATES).includes(resObj.status))
      ? resObj.status
      : JOB_STATES.RECONCILED;
    if (resObj.error !== undefined) job.error = resObj.error;
    if (resObj.code !== undefined) job.code = resObj.code;
    if (resObj.statusNote !== undefined) job.statusNote = resObj.statusNote;
    else if (resObj.operatorDecision) job.statusNote = `Reconciled via operator decision: ${resObj.operatorDecision}`;
    else if (typeof resolution === 'string') job.statusNote = `Reconciled: ${resolution}`;
    job.reconciledAt = this._now();
    job.updatedAt = this._now();
    this._appendWal('reconcile', job);
    this._persistJobs();
    return job;
  }

  getJob(jobId) {
    return this.jobsById.get(jobId) || null;
  }

  getJobsForTicket(ticketId) {
    const tid = String(ticketId || '').trim();
    if (!tid) return [];
    return Array.from(this.jobsById.values())
      .filter((j) => String(j.ticketId) === tid)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  getStatusSummary() {
    const counts = {
      queued: 0,
      submitted: 0,
      failed: 0,
      uncertain: 0,
      total: this.jobsById.size
    };
    for (const job of this.jobsById.values()) {
      if (counts[job.status] !== undefined) counts[job.status]++;
    }
    return counts;
  }

  /** Test helper: clear all jobs and remove storage file */
  reset() {
    this.jobsById.clear();
    this.idempotencyIndex.clear();
    this.requestIdIndex.clear();
    this.ticketIndex.clear();
    try {
      if (this.storageFile) {
        if (fs.existsSync(this.storageFile)) fs.unlinkSync(this.storageFile);
        const bak = `${this.storageFile}.bak`;
        if (fs.existsSync(bak)) fs.unlinkSync(bak);
        const wal = `${this.storageFile}.wal`;
        if (fs.existsSync(wal)) fs.unlinkSync(wal);
      }
    } catch (_) {}
  }
}

const sharedPrintJobTracker = new PrintJobTracker();

module.exports = {
  PrintJobTracker,
  printJobTracker: sharedPrintJobTracker,
  JOB_STATES
};
