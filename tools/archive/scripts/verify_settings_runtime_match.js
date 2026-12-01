/**
 * Read-only runtime confirmation for Settings & Maintenance deploy.
 * No resets, restores, credential changes, or installer rebuild.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { Pool } = require('../backend/node_modules/pg');
const { getTestDbConfig } = require('../backend/tests/testDbConfig');

const SRC = path.join(__dirname, '..');
const DST = 'C:\\Program Files\\Hospital-QMS\\resources\\app';
const OUT = path.join(SRC, 'SETTINGS_RUNTIME_CONFIRM_REPORT.json');

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function httpGet(urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: 5000,
      path: urlPath,
      method: 'GET',
      timeout: 8000
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch (_) { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.end();
  });
}

function listMainAssets(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^main\.[a-f0-9]+\.(js|css)(\.map|\.LICENSE\.txt)?$/i.test(f));
}

async function main() {
  const report = {
    generatedAt: new Date().toISOString(),
    installerRebuilt: false,
    destructiveOps: false,
    backendFiles: [],
    frontend: {},
    orphans: { js: [], css: [] },
    migration029: {},
    health: {},
    production: {},
    verdict: {}
  };

  const backendRels = [
    'backend/config/localDAL.js',
    'backend/config/localQueryBuilder.js',
    'backend/config/supabaseDAL.js',
    'backend/services/syncService.js',
    'backend/services/printingService.js',
    'backend/routes/settings.js',
    'backend/routes/backup.js',
    'backend/routes/counters.js',
    'backend/utils/backupHelper.js',
    'backend/server.js',
    'backend/prepare-dist.js',
    'backend/db/migrations/029_settings_persistence_fields.sql'
  ];

  for (const rel of backendRels) {
    const src = path.join(SRC, rel);
    const dst = path.join(DST, rel);
    const row = { rel, srcExists: fs.existsSync(src), dstExists: fs.existsSync(dst), match: false };
    if (row.srcExists && row.dstExists) {
      row.srcHash = sha256(src);
      row.dstHash = sha256(dst);
      row.match = row.srcHash === row.dstHash;
      row.srcLen = fs.statSync(src).size;
      row.dstLen = fs.statSync(dst).size;
    }
    report.backendFiles.push(row);
  }

  const idxSrc = path.join(SRC, 'frontend/build/index.html');
  const idxDst = path.join(DST, 'frontend/build/index.html');
  const idxSrcText = fs.existsSync(idxSrc) ? fs.readFileSync(idxSrc, 'utf8') : '';
  const idxDstText = fs.existsSync(idxDst) ? fs.readFileSync(idxDst, 'utf8') : '';
  const refSrc = (idxSrcText.match(/main\.[a-f0-9]+\.js/) || [])[0] || null;
  const refDst = (idxDstText.match(/main\.[a-f0-9]+\.js/) || [])[0] || null;
  const cssSrc = (idxSrcText.match(/main\.[a-f0-9]+\.css/) || [])[0] || null;
  const cssDst = (idxDstText.match(/main\.[a-f0-9]+\.css/) || [])[0] || null;

  const activeJsSrc = refSrc ? path.join(SRC, 'frontend/build/static/js', refSrc) : null;
  const activeJsDst = refDst ? path.join(DST, 'frontend/build/static/js', refDst) : null;
  const activeCssSrc = cssSrc ? path.join(SRC, 'frontend/build/static/css', cssSrc) : null;
  const activeCssDst = cssDst ? path.join(DST, 'frontend/build/static/css', cssDst) : null;

  report.frontend = {
    indexMatch: idxSrcText === idxDstText,
    referencedJsSrc: refSrc,
    referencedJsDst: refDst,
    referencedCssSrc: cssSrc,
    referencedCssDst: cssDst,
    activeJsMatch: activeJsSrc && activeJsDst && fs.existsSync(activeJsSrc) && fs.existsSync(activeJsDst)
      ? sha256(activeJsSrc) === sha256(activeJsDst)
      : false,
    activeCssMatch: activeCssSrc && activeCssDst && fs.existsSync(activeCssSrc) && fs.existsSync(activeCssDst)
      ? sha256(activeCssSrc) === sha256(activeCssDst)
      : false,
    staffPreviewMarker: activeJsDst && fs.existsSync(activeJsDst)
      ? fs.readFileSync(activeJsDst, 'utf8').includes('data-staff-media-preview')
      : false,
    timezoneMarker: activeJsDst && fs.existsSync(activeJsDst)
      ? fs.readFileSync(activeJsDst, 'utf8').includes('hospital-timezone-select')
      : false
  };

  const jsDir = path.join(DST, 'frontend/build/static/js');
  const cssDir = path.join(DST, 'frontend/build/static/css');
  for (const f of listMainAssets(jsDir)) {
    const base = f.replace(/\.(LICENSE\.txt|map)$/i, '');
    if (refDst && !base.startsWith(refDst.replace(/\.js$/i, '')) && !f.startsWith(refDst)) {
      // orphan if not the referenced main hash family
      const hash = (refDst.match(/main\.([a-f0-9]+)\.js/) || [])[1];
      if (hash && !f.includes(hash)) report.orphans.js.push(f);
    }
  }
  for (const f of listMainAssets(cssDir)) {
    const hash = (cssDst.match(/main\.([a-f0-9]+)\.css/) || [])[1];
    if (hash && !f.includes(hash)) report.orphans.css.push(f);
  }

  // Health
  try {
    const health = await httpGet('/api/health');
    report.health = {
      statusCode: health.status,
      databaseStatus: health.body?.databaseStatus || health.body?.db?.state || null,
      database: health.body?.database || null,
      dbConnected: Boolean(health.body?.db?.connected || String(health.body?.databaseStatus || '').toUpperCase() === 'CONNECTED'),
      mode: health.body?.mode || null,
      raw: {
        databaseStatus: health.body?.databaseStatus,
        database: health.body?.database,
        db: health.body?.db
      }
    };
  } catch (e) {
    report.health = { error: e.message };
  }

  // Settings name (public GET — no auth on many installs)
  try {
    const settings = await httpGet('/api/settings');
    report.production = {
      hospitalName: settings.body?.hospitalName || settings.body?.hospital_name || null,
      isSetupComplete: settings.body?.isSetupComplete ?? settings.body?.is_setup_complete ?? null
    };
  } catch (e) {
    report.production = { error: e.message };
  }

  // Migration 029 — read-only
  const pool = new Pool({ ...getTestDbConfig('hospital_qms'), database: 'hospital_qms' });
  try {
    const tables = await pool.query(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema='public' AND table_name IN ('schema_migrations','migrations','_migrations')
    `);
    report.migration029.trackingTables = tables.rows.map((r) => r.table_name);

    let migRows = [];
    if (tables.rows.some((r) => r.table_name === 'schema_migrations')) {
      const cols = await pool.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_name='schema_migrations'
      `);
      const colNames = cols.rows.map((c) => c.column_name);
      report.migration029.schemaMigrationsColumns = colNames;
      const nameCol = colNames.includes('filename') ? 'filename'
        : colNames.includes('name') ? 'name'
          : colNames.includes('migration') ? 'migration' : null;
      if (nameCol) {
        migRows = (await pool.query(
          `SELECT * FROM schema_migrations WHERE ${nameCol}::text ILIKE '%029%' ORDER BY 1`
        )).rows;
      } else {
        migRows = (await pool.query(`SELECT * FROM schema_migrations ORDER BY 1 DESC LIMIT 40`)).rows
          .filter((r) => JSON.stringify(r).includes('029'));
      }
    }

    report.migration029.rows = migRows;
    report.migration029.applied = migRows.length > 0 || false;

    const cols = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema='public' AND table_name='system_settings'
        AND column_name IN (
          'timezone','hospital_tagline','display_announcements','counter_screen',
          'auto_call','sound_notifications','waiting_screen','dispenser_settings','backup_settings'
        )
      ORDER BY column_name
    `);
    report.migration029.systemSettingsColumns = cols.rows.map((r) => r.column_name);
    // 029 adds timezone/hospital_tagline/display_announcements persistence fields among others
    const required = ['timezone', 'hospital_tagline', 'display_announcements'];
    report.migration029.columnsPresent = required.every((c) =>
      report.migration029.systemSettingsColumns.includes(c)
    );
    if (!report.migration029.applied && report.migration029.columnsPresent) {
      report.migration029.applied = true;
      report.migration029.appliedEvidence = 'columns_present';
    }

    const row = await pool.query(
      `SELECT hospital_name, is_setup_complete FROM system_settings ORDER BY updated_at DESC NULLS LAST LIMIT 1`
    );
    report.production.dbHospitalName = row.rows[0]?.hospital_name || null;
    report.production.dbSetupComplete = row.rows[0]?.is_setup_complete ?? null;
  } finally {
    await pool.end().catch(() => {});
  }

  const backendAllMatch = report.backendFiles.every((f) => f.match);
  const frontendActiveMatch =
    report.frontend.indexMatch &&
    report.frontend.activeJsMatch &&
    report.frontend.activeCssMatch &&
    report.frontend.referencedJsSrc === report.frontend.referencedJsDst &&
    report.frontend.staffPreviewMarker;

  report.verdict = {
    backendMatchesTestedBuild: backendAllMatch,
    frontendActiveMatchesTestedBuild: frontendActiveMatch,
    migration029Applied: Boolean(report.migration029.applied && report.migration029.columnsPresent),
    healthDatabaseConnected: Boolean(report.health.dbConnected),
    orphanFrontendBundlesRemain: (report.orphans.js.length + report.orphans.css.length) > 0,
    productionNamePreserved: (report.production.hospitalName || report.production.dbHospitalName) === 'Razi',
    overall: null
  };

  const v = report.verdict;
  v.overall =
    v.backendMatchesTestedBuild &&
    v.frontendActiveMatchesTestedBuild &&
    v.migration029Applied &&
    v.healthDatabaseConnected &&
    v.productionNamePreserved
      ? (v.orphanFrontendBundlesRemain ? 'PASS_WITH_ORPHAN_ASSETS' : 'PASS')
      : 'FAIL';

  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({
    overall: v.overall,
    backendMatchesTestedBuild: v.backendMatchesTestedBuild,
    frontendActiveMatchesTestedBuild: v.frontendActiveMatchesTestedBuild,
    migration029Applied: v.migration029Applied,
    healthDatabaseConnected: v.healthDatabaseConnected,
    orphanJs: report.orphans.js.length,
    orphanCss: report.orphans.css.length,
    hospitalName: report.production.hospitalName || report.production.dbHospitalName,
    activeJs: report.frontend.referencedJsDst,
    staffPreviewMarker: report.frontend.staffPreviewMarker,
    report: OUT
  }, null, 2));
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
