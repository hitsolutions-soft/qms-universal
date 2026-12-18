'use strict';

/**
 * Online (non-transactional) migration steps.
 *
 * Some migrations cannot safely run as one long transaction on large installations
 * (full-table backfills, CREATE INDEX CONCURRENTLY, NOT NULL promotion). Those migrations
 * ship a light, idempotent SQL file (applied atomically by `migrator.js` or by the
 * installer's `psql`) plus an online step registered here. The runner executes the step
 * after the SQL file, and ALSO on every later boot until `isComplete()` is true, which makes
 * every phase resumable after a crash, kill, or reboot.
 *
 * The step runs on the migrator's dedicated session (advisory lock held, no inherited
 * 30 s application statement timeout) and never wraps a phase in a long transaction.
 */

const MIGRATION_ADVISORY_LOCK_KEY = 74821901;
const SYNC_OUTBOX_SEQUENCE_MIGRATION = '054_sync_outbox_aggregate_sequence.sql';

class MigrationStepError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'MigrationStepError';
    this.code = code || 'MIGRATION_STEP_FAILED';
    this.details = details;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TRANSIENT_PG_CODES = new Set(['55P03', '40P01', '40001']); // lock timeout, deadlock, serialization

async function retryTransient(fn, { attempts = 8, baseDelayMs = 500, log = () => {} } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!TRANSIENT_PG_CODES.has(err && err.code) || attempt === attempts) {
        throw err;
      }
      const delay = Math.min(10000, baseDelayMs * attempt);
      log(`    ⏳ transient database condition (${err.code}); retry ${attempt}/${attempts - 1} in ${delay}ms`);
      await sleep(delay);
    }
  }
  throw lastErr;
}

async function setSessionTimeout(client, name, ms) {
  await client.query('SELECT set_config($1, $2, false)', [name, String(Math.max(0, Math.trunc(Number(ms) || 0)))]);
}

async function getIndexState(client, indexName) {
  const { rows } = await client.query(
    `SELECT i.indisvalid AS valid, i.indisready AS ready, i.indisunique AS "unique"
       FROM pg_index i
       JOIN pg_class ic ON ic.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = ic.relnamespace
      WHERE n.nspname = 'public' AND ic.relname = $1`,
    [indexName]
  );
  if (!rows[0]) return { exists: false, valid: false };
  return { exists: true, valid: Boolean(rows[0].valid && rows[0].ready), unique: Boolean(rows[0].unique) };
}

/**
 * Build an index with CREATE INDEX CONCURRENTLY outside any transaction.
 * A crash or cancel leaves an INVALID index (which still enforces uniqueness on writes!),
 * so every attempt first drops a leftover invalid index and every failure drops its own.
 */
async function ensureIndexConcurrently(ctx, indexName, createSql) {
  const { client, log, options } = ctx;
  let state = await getIndexState(client, indexName);
  if (state.exists && !state.valid) {
    log(`    ♻️  dropping INVALID leftover index ${indexName} from an interrupted build`);
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${indexName}`);
    state = { exists: false, valid: false };
  }
  if (state.exists && state.valid) return { built: false };

  await setSessionTimeout(client, 'statement_timeout', options.indexStatementTimeoutMs);
  try {
    await client.query(createSql);
  } catch (err) {
    try {
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${indexName}`);
    } catch (_) { /* best effort */ }
    throw err;
  }
  state = await getIndexState(client, indexName);
  if (!state.valid) {
    try { await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${indexName}`); } catch (_) { /* best effort */ }
    throw new MigrationStepError(`Index ${indexName} is not valid after CREATE INDEX CONCURRENTLY`, 'INDEX_BUILD_INVALID');
  }
  return { built: true };
}

const syncOutboxSequenceStep = {
  file: SYNC_OUTBOX_SEQUENCE_MIGRATION,
  description: 'Resumable sync_outbox.aggregate_sequence backfill, concurrent unique index and NOT NULL promotion',

  async getState(client) {
    const { rows: reg } = await client.query(`SELECT to_regclass('public.sync_outbox_sequence_backfill_state') AS r`);
    if (!reg[0] || !reg[0].r) return null;
    const { rows } = await client.query(
      `SELECT status, legacy_rows_total::bigint AS total, legacy_rows_done::bigint AS done, backfill_cursor_id::bigint AS cursor
         FROM public.sync_outbox_sequence_backfill_state WHERE id = 1`
    );
    return rows[0] || null;
  },

  async _isLegacyRevision1Complete(client) {
    const { rows } = await client.query(`
      SELECT
        (to_regclass('public.sync_aggregate_sequences') IS NOT NULL) AS has_seq_table,
        EXISTS (
          SELECT 1 FROM pg_attribute a
           WHERE a.attrelid = 'public.sync_outbox'::regclass
             AND a.attname = 'aggregate_sequence'
             AND NOT a.attisdropped
             AND a.attnotnull
        ) AS col_not_null,
        EXISTS (
          SELECT 1
            FROM pg_index i
            JOIN pg_class ic ON ic.oid = i.indexrelid
            JOIN pg_namespace n ON n.oid = ic.relnamespace
           WHERE n.nspname = 'public'
             AND ic.relname = 'uq_sync_outbox_aggregate_sequence'
             AND i.indisvalid AND i.indisready AND i.indisunique
        ) AS unique_valid,
        EXISTS (
          SELECT 1 FROM pg_trigger t
           WHERE t.tgrelid = 'public.sync_outbox'::regclass
             AND t.tgname = 'trg_sync_outbox_assign_aggregate_sequence'
             AND NOT t.tgisinternal
        ) AS has_trigger,
        EXISTS (
          SELECT 1 FROM pg_constraint c
           WHERE c.conname = 'chk_sync_outbox_aggregate_sequence_positive'
             AND c.conrelid = 'public.sync_outbox'::regclass
             AND c.convalidated
        ) AS check_valid
    `);
    const r = rows[0];
    return Boolean(r && r.has_seq_table && r.col_not_null && r.unique_valid && r.has_trigger && r.check_valid);
  },

  async isComplete(client) {
    const state = await this.getState(client);
    if (state) return state.status === 'complete';
    return this._isLegacyRevision1Complete(client);
  },

  async run(ctx) {
    const { client, log, options } = ctx;
    const report = { file: SYNC_OUTBOX_SEQUENCE_MIGRATION, phases: [], batches: 0, rowsBackfilled: 0 };
    const progress = (phase, extra = {}) => {
      report.phases.push(phase);
      ctx.onProgress({ file: SYNC_OUTBOX_SEQUENCE_MIGRATION, phase, ...extra });
    };

    let state = await this.getState(client);
    if (!state) {
      if (await this._isLegacyRevision1Complete(client)) {
        return { ...report, skipped: true, legacyRevision1: true };
      }
      throw new MigrationStepError(
        'Migration 054 is recorded as applied but sync_outbox_sequence_backfill_state is missing and finalization objects are incomplete. ' +
          'Roll back with rollback_054_sync_outbox_aggregate_sequence.sql and re-run the migrator.',
        'MIGRATION_STATE_MISSING'
      );
    }
    if (state.status === 'complete') return { ...report, skipped: true };

    log('  🔧 Migration 054 online step: finishing sync_outbox aggregate sequencing (resumable, bounded batches)');

    // ---- Phase 1+2: fence + lock-free plan + millisecond activation lock ----
    if (state.status === 'pending' || state.status === 'planned') {
      progress('planning');
      // Capture a race-free upper ID bound with a millisecond SHARE ROW EXCLUSIVE fence
      // (guarantees every writer with id <= safeMax has already committed before plan scans).
      await setSessionTimeout(client, 'lock_timeout', options.ddlLockTimeoutMs);
      await setSessionTimeout(client, 'statement_timeout', options.batchStatementTimeoutMs);
      const safeMax = await retryTransient(async () => {
        await client.query('BEGIN');
        try {
          await client.query('LOCK TABLE public.sync_outbox IN SHARE ROW EXCLUSIVE MODE');
          const { rows } = await client.query('SELECT COALESCE(MAX(id), 0)::bigint AS safe_max FROM public.sync_outbox');
          await client.query('COMMIT');
          return String(rows[0].safe_max);
        } catch (err) {
          try { await client.query('ROLLBACK'); } catch (_) {}
          throw err;
        }
      }, { log });

      await setSessionTimeout(client, 'statement_timeout', options.planStatementTimeoutMs);
      const planRes = await retryTransient(
        () => client.query('SELECT public.fn_sync_outbox_seq_plan($1::bigint) AS res', [safeMax]),
        { log }
      );
      const plan = planRes.rows[0].res;
      log(`    📋 plan: ${plan.legacy_rows} legacy row(s) across ${plan.aggregates} aggregate(s) (safe_max=${safeMax})`);
      ctx.failpoint('afterPlan');

      progress('activating');
      await setSessionTimeout(client, 'statement_timeout', options.batchStatementTimeoutMs);
      await retryTransient(() => client.query('SELECT public.fn_sync_outbox_seq_activate() AS res'), { log });
      ctx.failpoint('afterActivate');
      state = await this.getState(client);
    }

    // ---- Phase 3: bounded, resumable batches ----
    if (state.status === 'backfilling') {
      await setSessionTimeout(client, 'statement_timeout', options.batchStatementTimeoutMs);
      let size = options.batchSize;
      const target = options.batchTargetMs;
      for (;;) {
        const started = Date.now();
        const res = (await retryTransient(
          () => client.query('SELECT public.fn_sync_outbox_seq_backfill_batch($1) AS res', [size]),
          { log }
        )).rows[0].res;
        const elapsed = Date.now() - started;
        report.batches += 1;
        report.rowsBackfilled += Number(res.updated || 0);
        const current = await this.getState(client);
        progress('backfilling', {
          done: Number(current.done),
          total: Number(current.total),
          batchRows: Number(res.updated || 0),
          batchMs: elapsed
        });
        ctx.failpoint('afterBatches', report.batches);
        if (res.done) break;
        // Keep every transaction short: shrink on slow batches, grow on fast ones.
        if (elapsed > target * 2) size = Math.max(options.minBatchSize, Math.floor(size / 2));
        else if (elapsed < target / 2) size = Math.min(options.maxBatchSize, size * 2);
        if (options.batchPauseMs > 0) await sleep(options.batchPauseMs);
      }
      state = await this.getState(client);
    }

    // ---- Phase 4: concurrent index build + constraint promotion (no table-wide write lock) ----
    if (state.status === 'backfilled') {
      progress('indexing');
      ctx.failpoint('beforeIndex');
      await setSessionTimeout(client, 'lock_timeout', options.ddlLockTimeoutMs);

      await ensureIndexConcurrently(
        ctx,
        'uq_sync_outbox_aggregate_sequence',
        `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_sync_outbox_aggregate_sequence
           ON public.sync_outbox (public.fn_canonical_outbox_aggregate_type(entity_type, operation), entity_id, aggregate_sequence)`
      );
      ctx.failpoint('afterUniqueIndex');
      await ensureIndexConcurrently(
        ctx,
        'idx_sync_outbox_entity_agg_seq',
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sync_outbox_entity_agg_seq
           ON public.sync_outbox (entity_id, aggregate_sequence, id)`
      );

      progress('constraints');
      await setSessionTimeout(client, 'statement_timeout', options.indexStatementTimeoutMs);

      const { rows: [chk] } = await client.query(
        `SELECT convalidated FROM pg_constraint
          WHERE conname = 'chk_sync_outbox_aggregate_sequence_positive' AND conrelid = 'public.sync_outbox'::regclass`
      );
      if (chk && !chk.convalidated) {
        // SHARE UPDATE EXCLUSIVE: scans without blocking writers.
        await client.query('ALTER TABLE public.sync_outbox VALIDATE CONSTRAINT chk_sync_outbox_aggregate_sequence_positive');
      }

      const { rows: [col] } = await client.query(
        `SELECT attnotnull FROM pg_attribute
          WHERE attrelid = 'public.sync_outbox'::regclass AND attname = 'aggregate_sequence' AND NOT attisdropped`
      );
      if (col && !col.attnotnull) {
        const { rows: [nn] } = await client.query(
          `SELECT 1 AS present FROM pg_constraint
            WHERE conname = 'chk_sync_outbox_aggregate_sequence_not_null' AND conrelid = 'public.sync_outbox'::regclass`
        );
        if (!nn) {
          await retryTransient(
            () => client.query(
              `ALTER TABLE public.sync_outbox
                 ADD CONSTRAINT chk_sync_outbox_aggregate_sequence_not_null CHECK (aggregate_sequence IS NOT NULL) NOT VALID`
            ),
            { log }
          );
        }
        // Validation scans under SHARE UPDATE EXCLUSIVE (writers continue); fails loudly if any row is still NULL.
        await client.query('ALTER TABLE public.sync_outbox VALIDATE CONSTRAINT chk_sync_outbox_aggregate_sequence_not_null');
        // With a validated CHECK, SET NOT NULL skips the table scan (PostgreSQL 12+): millisecond lock.
        await retryTransient(
          () => client.query('ALTER TABLE public.sync_outbox ALTER COLUMN aggregate_sequence SET NOT NULL'),
          { log }
        );
        await client.query('ALTER TABLE public.sync_outbox DROP CONSTRAINT IF EXISTS chk_sync_outbox_aggregate_sequence_not_null');
      }

      ctx.failpoint('beforeComplete');
      await client.query('SELECT public.fn_sync_outbox_seq_mark_complete() AS res');
      progress('complete');
    }

    return report;
  }
};

/** Registry: migration filename -> online step. */
const ONLINE_STEPS = Object.freeze({
  [SYNC_OUTBOX_SEQUENCE_MIGRATION]: syncOutboxSequenceStep
});

/**
 * Objects each migration must be able to ALTER / REPLACE under the connecting role.
 * Verified by the migrator BEFORE any DDL runs so a wrong role fails fast with a precise,
 * actionable message instead of a half-applied upgrade.
 */
const MIGRATION_REQUIREMENTS = Object.freeze({
  '054_sync_outbox_aggregate_sequence.sql': {
    ownedTables: ['sync_outbox'],
    ownedFunctions: ['fn_capture_sync_outbox'],
    schemaCreate: true
  },
  '055_sync_watermark_reconciliation.sql': {
    ownedTables: ['head_office_sync_progress'],
    ownedFunctions: [],
    schemaCreate: true
  }
});

function getOnlineStep(filename) {
  return ONLINE_STEPS[filename] || null;
}

function getRequirements(filename) {
  return MIGRATION_REQUIREMENTS[filename] || null;
}

const DEFAULT_ONLINE_OPTIONS = Object.freeze({
  batchSize: 5000,
  minBatchSize: 250,
  maxBatchSize: 20000,
  batchTargetMs: 400,
  batchPauseMs: 10,
  planStatementTimeoutMs: 0, // read-mostly plan scan: no statement cap (never the 30 s app timeout)
  batchStatementTimeoutMs: 60000,
  indexStatementTimeoutMs: 3600000,
  ddlLockTimeoutMs: 5000
});

module.exports = {
  MIGRATION_ADVISORY_LOCK_KEY,
  SYNC_OUTBOX_SEQUENCE_MIGRATION,
  DEFAULT_ONLINE_OPTIONS,
  MigrationStepError,
  getOnlineStep,
  getRequirements,
  retryTransient,
  ONLINE_STEPS,
  MIGRATION_REQUIREMENTS
};
