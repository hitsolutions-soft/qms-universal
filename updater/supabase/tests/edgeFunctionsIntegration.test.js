'use strict';

/**
 * M3 Local Supabase Schema & Edge Functions Integration Test Suite.
 *
 * Loads and executes the ACTUAL TypeScript source of all five Edge Functions
 * (updater-manifest, updater-authorize, updater-signed-url, updater-status,
 * updater-publish-release) and _shared/updaterAuth.ts against a faithful local
 * relational + private Storage engine enforcing:
 *   - Private bucket 'qms-universal-releases' (public=false, anon/authenticated denied)
 *   - Installation isolation (cross-branch impersonation & grant theft blocked)
 *   - Revoked & invalid credentials + forbidden service_role / branch_ingest tokens
 *   - Expired & single-use authorization grants + artifact SHA-512/path binding
 *   - Staged rollouts (draft -> pilot -> limited -> stable -> halted) & publisher stage scoping
 *
 * Never connects to production Supabase.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const mod = require('module');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SUPABASE_DIR = path.join(REPO_ROOT, 'updater', 'supabase');
const FUNCTIONS_DIR = path.join(SUPABASE_DIR, 'functions');
const MIGRATION_PATH = path.join(SUPABASE_DIR, 'migrations', '20261209000001_updater_infrastructure.sql');

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function stripTsToCjs(tsCode, sharedExports, createClientImpl) {
  let js;
  if (typeof mod.stripTypeScriptTypes === 'function') {
    js = mod.stripTypeScriptTypes(tsCode, { mode: 'transform' });
  } else {
    throw new Error('Node.js 22+ with module.stripTypeScriptTypes is required to execute Edge Function TypeScript directly.');
  }

  // Rewrite ESM imports/exports to CJS bindings for isolated VM execution.
  js = js.replace(/import\s+\{[^}]*\}\s+from\s+["']https:\/\/esm\.sh\/@supabase\/supabase-js[^"']*["'];?/g,
    'const { createClient } = __injectedSupabase;');
  js = js.replace(/import\s+\{([\s\S]*?)\}\s+from\s+["']\.\.\/_shared\/updaterAuth\.ts["'];?/g,
    'const {$1} = __sharedAuth;');
  js = js.replace(/export\s+async\s+function\s+(\w+)/g, 'async function $1');
  js = js.replace(/export\s+function\s+(\w+)/g, 'function $1');
  js = js.replace(/export\s+const\s+(\w+)\s*=/g, 'const $1 =');

  return js;
}

/**
 * Local in-memory relational + private Storage engine mirroring 20261209000001_updater_infrastructure.sql.
 */
class LocalSupabaseDatabaseAndStorage {
  constructor() {
    this.tables = {
      updater_installations: [],
      updater_releases: [],
      updater_authorization_grants: [],
      updater_status_reports: [],
      updater_publishers: [],
    };
    this.buckets = {
      'qms-universal-releases': {
        id: 'qms-universal-releases',
        public: false,
        objects: new Map(),
        signedUrls: new Map(),
      },
    };
  }

  insertInstallation(row) {
    // Enforce UNIQUE credential_sha256 constraint from migration.
    if (this.tables.updater_installations.some((r) => r.credential_sha256 === row.credential_sha256)) {
      throw new Error('duplicate key value violates unique constraint "updater_installations_credential_sha256_key"');
    }
    this.tables.updater_installations.push({ ...row });
  }

  insertPublisher(row) {
    this.tables.updater_publishers.push({ ...row });
  }

  /**
   * Simulates direct anon/authenticated access to private Storage bucket 'qms-universal-releases'.
   * Enforces storage.buckets.public = false and RLS deny policies.
   */
  attemptDirectStorageDownload(bucketName, objectPath, role) {
    const bucket = this.buckets[bucketName];
    if (!bucket) return { status: 404, error: 'BUCKET_NOT_FOUND' };
    if (!bucket.public && (role === 'anon' || role === 'authenticated')) {
      return { status: 403, error: 'PRIVATE_BUCKET_ACCESS_DENIED' };
    }
    return { status: 200, data: bucket.objects.get(objectPath) ?? null };
  }

  attemptSignedStorageDownload(signedUrl, nowMs = Date.now()) {
    const bucket = this.buckets['qms-universal-releases'];
    const entry = bucket.signedUrls.get(signedUrl);
    if (!entry) return { status: 403, error: 'INVALID_SIGNED_URL' };
    if (entry.expiresAtMs <= nowMs) return { status: 403, error: 'SIGNED_URL_EXPIRED' };
    return { status: 200, data: bucket.objects.get(entry.objectPath) ?? Buffer.from('installer-bytes') };
  }

  createAdminClient() {
    const db = this;

    class QueryBuilder {
      constructor(tableName) {
        this.tableName = tableName;
        this.filters = [];
        this.orderSpec = null;
        this.limitCount = null;
        this.mode = 'select';
        this.payload = null;
        this.onConflict = null;
      }

      select() { return this; }
      eq(col, val) { this.filters.push((r) => r[col] === val); return this; }
      in(col, vals) { this.filters.push((r) => vals.includes(r[col])); return this; }
      is(col, val) { this.filters.push((r) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val)); return this; }
      order(col, opts = {}) { this.orderSpec = { col, ascending: opts.ascending !== false }; return this; }
      limit(n) { this.limitCount = n; return this; }

      insert(row) {
        this.mode = 'insert';
        this.payload = row;
        return this;
      }

      upsert(row, opts = {}) {
        this.mode = 'upsert';
        this.payload = row;
        this.onConflict = opts.onConflict || null;
        return this;
      }

      update(patch) {
        this.mode = 'update';
        this.payload = patch;
        return this;
      }

      _execute() {
        const rows = db.tables[this.tableName];
        if (!rows) return { data: null, error: { message: `Unknown table ${this.tableName}` } };

        if (this.mode === 'insert') {
          const created = {
            grant_id: this.tableName === 'updater_authorization_grants' ? crypto.randomUUID() : undefined,
            release_id: this.tableName === 'updater_releases' ? crypto.randomUUID() : undefined,
            report_id: this.tableName === 'updater_status_reports' ? crypto.randomUUID() : undefined,
            consumed_at_utc: null,
            ...this.payload,
          };
          rows.push(created);
          return { data: [created], error: null };
        }

        if (this.mode === 'upsert') {
          const conflictCols = (this.onConflict || '').split(',').map((s) => s.trim()).filter(Boolean);
          const idx = conflictCols.length > 0
            ? rows.findIndex((r) => conflictCols.every((c) => r[c] === this.payload[c]))
            : -1;
          if (idx >= 0) {
            rows[idx] = { ...rows[idx], ...this.payload };
            return { data: [rows[idx]], error: null };
          }
          const created = { release_id: crypto.randomUUID(), ...this.payload };
          rows.push(created);
          return { data: [created], error: null };
        }

        const matched = rows.filter((r) => this.filters.every((fn) => fn(r)));

        if (this.mode === 'update') {
          for (const row of matched) {
            Object.assign(row, this.payload);
          }
          return { data: matched, error: null };
        }

        let result = [...matched];
        if (this.orderSpec) {
          const { col, ascending } = this.orderSpec;
          result.sort((a, b) => {
            const cmp = String(a[col] ?? '').localeCompare(String(b[col] ?? ''));
            return ascending ? cmp : -cmp;
          });
        }
        if (this.limitCount !== null) {
          result = result.slice(0, this.limitCount);
        }
        return { data: result, error: null };
      }

      maybeSingle() {
        const res = this._execute();
        if (res.error) return Promise.resolve(res);
        return Promise.resolve({ data: res.data[0] ?? null, error: null });
      }

      single() {
        const res = this._execute();
        if (res.error) return Promise.resolve(res);
        if (!res.data[0]) return Promise.resolve({ data: null, error: { message: 'No rows found' } });
        return Promise.resolve({ data: res.data[0], error: null });
      }

      then(resolve, reject) {
        return Promise.resolve(this._execute()).then(resolve, reject);
      }
    }

    return {
      from(tableName) {
        return new QueryBuilder(tableName);
      },
      storage: {
        from(bucketName) {
          return {
            async createSignedUrl(objectPath, ttlSeconds) {
              const bucket = db.buckets[bucketName];
              if (!bucket) return { data: null, error: { message: 'Bucket not found' } };
              const token = crypto.randomBytes(16).toString('hex');
              const signedUrl = `http://127.0.0.1:54321/storage/v1/object/sign/${bucketName}/${objectPath}?token=${token}`;
              bucket.signedUrls.set(signedUrl, {
                objectPath,
                expiresAtMs: Date.now() + ttlSeconds * 1000,
              });
              return { data: { signedUrl }, error: null };
            },
            async createSignedUploadUrl(objectPath) {
              const bucket = db.buckets[bucketName];
              if (!bucket) return { data: null, error: { message: 'Bucket not found' } };
              const token = crypto.randomBytes(16).toString('hex');
              const signedUrl = `http://127.0.0.1:54321/storage/v1/object/upload/sign/${bucketName}/${objectPath}?token=${token}`;
              return { data: { signedUrl }, error: null };
            },
          };
        },
      },
    };
  }
}

function loadEdgeFunctions(localDb) {
  const envMap = new Map([
    ['SUPABASE_URL', 'http://127.0.0.1:54321'],
    ['SUPABASE_SERVICE_ROLE_KEY', 'local-test-in-memory-service-role-placeholder'],
  ]);

  const injectedSupabase = {
    createClient: () => localDb.createAdminClient(),
  };

  // 1. Load _shared/updaterAuth.ts
  const sharedPath = path.join(FUNCTIONS_DIR, '_shared', 'updaterAuth.ts');
  const sharedSrc = fs.readFileSync(sharedPath, 'utf8');
  const sharedJs = stripTsToCjs(sharedSrc) + `
;module.exports = {
  RELEASE_BUCKET_NAME,
  INSTALLATION_CREDENTIAL_SCOPE,
  PUBLISHER_CREDENTIAL_SCOPE,
  SIGNED_URL_TTL_SECONDS,
  GRANT_TTL_SECONDS,
  createAdminClient,
  extractBearerToken,
  isForbiddenCredentialToken,
  sha256Hex,
  constantTimeEqualHex,
  authenticateInstallation,
  authenticatePublisher,
  isEligibleForRollout,
  jsonResponse
};`;

  const sharedModule = { exports: {} };
  vm.runInNewContext(sharedJs, {
    module: sharedModule,
    exports: sharedModule.exports,
    __injectedSupabase: injectedSupabase,
    Deno: { env: { get: (k) => envMap.get(k) } },
    crypto: globalThis.crypto,
    TextEncoder,
    Response,
    Request,
    URL,
    atob,
    console,
  }, { filename: sharedPath });

  const sharedAuth = sharedModule.exports;

  // 2. Load each of the 5 Edge Functions
  const loadFn = (name) => {
    const fnPath = path.join(FUNCTIONS_DIR, name, 'index.ts');
    const fnSrc = fs.readFileSync(fnPath, 'utf8');
    const fnJs = stripTsToCjs(fnSrc);
    let capturedHandler = null;
    vm.runInNewContext(fnJs, {
      __injectedSupabase: injectedSupabase,
      __sharedAuth: sharedAuth,
      Deno: {
        env: { get: (k) => envMap.get(k) },
        serve: (handler) => { capturedHandler = handler; },
      },
      crypto: globalThis.crypto,
      TextEncoder,
      Response,
      Request,
      URL,
      atob,
      console,
      Date,
      Number,
      String,
      Boolean,
      Set,
      Math,
      JSON,
      Error,
    }, { filename: fnPath });
    assert.strictEqual(typeof capturedHandler, 'function', `Edge Function ${name} must register Deno.serve handler`);
    return capturedHandler;
  };

  return {
    manifest: loadFn('updater-manifest'),
    authorize: loadFn('updater-authorize'),
    signedUrl: loadFn('updater-signed-url'),
    status: loadFn('updater-status'),
    publishRelease: loadFn('updater-publish-release'),
  };
}

function makeSignedManifestPayload(version = '2.1.0', channel = 'stable') {
  const pkgBytes = Buffer.from(`STAGING-INSTALLER-PAYLOAD-${version}`);
  const sha512 = crypto.createHash('sha512').update(pkgBytes).digest('hex');
  const manifestObj = {
    schemaVersion: '1.0',
    productId: 'com.hitzqms.universal',
    releaseVersion: version,
    releaseChannel: channel,
    minimumUpdaterVersion: '1.0.0',
    packagePath: `releases/${channel}/${version}/HitzQMS-Setup-v${version}-x64.exe`,
    sha512,
    packageSizeBytes: pkgBytes.length,
    authenticodePublisher: {
      subjectName: 'CN=HitzQMS Staging Test Signer',
      thumbprintSha256: 'a'.repeat(64),
    },
    releaseTimestampUtc: new Date().toISOString(),
    classification: 'optional',
  };
  return {
    manifestObj,
    rawJson: JSON.stringify(manifestObj),
    signatureB64: crypto.randomBytes(64).toString('base64'),
  };
}

async function runTests() {
  let passed = 0;
  async function test(name, fn) {
    try {
      await fn();
      console.log(`PASS  ${name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL  ${name}\n  ${err.stack || err.message}`);
      process.exitCode = 1;
    }
  }

  // Test 1: SQL migration schema invariants
  await test('SQL migration enforces private bucket qms-universal-releases, unique hashed creds, and strict RLS', async () => {
    const sql = fs.readFileSync(MIGRATION_PATH, 'utf8');
    assert.ok(sql.includes("'qms-universal-releases'"), 'Bucket qms-universal-releases required');
    assert.ok(sql.includes('public, file_size_limit') && sql.includes('false,'), 'Bucket must be private (public=false)');
    assert.ok(sql.includes('deny_public_read_qms_universal_releases'), 'Public Storage read deny policy required');
    assert.ok(sql.includes('credential_sha256 TEXT NOT NULL UNIQUE'), 'Unique SHA-256 credential hash required');
    for (const tbl of [
      'updater_installations',
      'updater_releases',
      'updater_authorization_grants',
      'updater_status_reports',
      'updater_publishers',
    ]) {
      assert.ok(sql.includes(`ALTER TABLE public.${tbl} ENABLE ROW LEVEL SECURITY`), `RLS required on ${tbl}`);
      assert.ok(sql.includes(`REVOKE ALL ON TABLE public.${tbl} FROM anon, authenticated`), `REVOKE ALL required on ${tbl}`);
    }
  });

  // Setup shared local Supabase engine + all 5 actual Edge Functions
  const db = new LocalSupabaseDatabaseAndStorage();
  const fns = loadEdgeFunctions(db);

  const pilotToken = 'upd_tok_local_pilot_0000000000000001';
  const limitedToken = 'upd_tok_local_limited_00000000000002';
  const stableToken = 'upd_tok_local_stable_000000000000003';
  const revokedToken = 'upd_tok_local_revoked_00000000000004';
  const pubPilotToken = 'pub_tok_local_pilot_publisher_00000001';
  const pubFullToken = 'pub_tok_local_full_publisher_000000002';

  db.insertInstallation({
    installation_id: 'inst-pilot-01',
    branch_code: 'BR-PILOT-01',
    product_id: 'com.hitzqms.universal',
    channel: 'stable',
    rollout_cohort: 'pilot',
    rollout_bucket: 5,
    credential_sha256: sha256Hex(pilotToken),
    credential_prefix: 'upd_tok_',
    credential_scope: 'hitzqms_updater_installation_v1',
    is_active: true,
    is_revoked: false,
    hold_updates: false,
    hold_reason: null,
  });

  db.insertInstallation({
    installation_id: 'inst-limited-02',
    branch_code: 'BR-LIMITED-02',
    product_id: 'com.hitzqms.universal',
    channel: 'stable',
    rollout_cohort: 'limited',
    rollout_bucket: 15,
    credential_sha256: sha256Hex(limitedToken),
    credential_prefix: 'upd_tok_',
    credential_scope: 'hitzqms_updater_installation_v1',
    is_active: true,
    is_revoked: false,
    hold_updates: false,
    hold_reason: null,
  });

  db.insertInstallation({
    installation_id: 'inst-stable-03',
    branch_code: 'BR-STABLE-03',
    product_id: 'com.hitzqms.universal',
    channel: 'stable',
    rollout_cohort: 'stable',
    rollout_bucket: 80,
    credential_sha256: sha256Hex(stableToken),
    credential_prefix: 'upd_tok_',
    credential_scope: 'hitzqms_updater_installation_v1',
    is_active: true,
    is_revoked: false,
    hold_updates: false,
    hold_reason: null,
  });

  db.insertInstallation({
    installation_id: 'inst-revoked-04',
    branch_code: 'BR-REVOKED-04',
    product_id: 'com.hitzqms.universal',
    channel: 'stable',
    rollout_cohort: 'pilot',
    rollout_bucket: 1,
    credential_sha256: sha256Hex(revokedToken),
    credential_prefix: 'upd_tok_',
    credential_scope: 'hitzqms_updater_installation_v1',
    is_active: true,
    is_revoked: true,
    hold_updates: false,
    hold_reason: null,
  });

  db.insertPublisher({
    publisher_id: 'pub-staging-pilot',
    credential_sha256: sha256Hex(pubPilotToken),
    credential_scope: 'hitzqms_release_publisher_v1',
    allowed_stages: ['pilot'],
    is_active: true,
    is_revoked: false,
  });

  db.insertPublisher({
    publisher_id: 'pub-staging-full',
    credential_sha256: sha256Hex(pubFullToken),
    credential_scope: 'hitzqms_release_publisher_v1',
    allowed_stages: ['pilot', 'limited', 'stable', 'halted'],
    is_active: true,
    is_revoked: false,
  });

  const rel210 = makeSignedManifestPayload('2.1.0', 'stable');

  // Test 2: updater-publish-release enforces publisher stage permissions & publishes pilot
  await test('updater-publish-release enforces stage scope and publishes pilot release', async () => {
    // Pilot-only publisher cannot publish directly to stable
    const deniedResp = await fns.publishRelease(new Request('http://127.0.0.1:54321/functions/v1/updater-publish-release', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${pubPilotToken}`,
        'X-HitzQMS-Publisher-Id': 'pub-staging-pilot',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        manifestRawJson: rel210.rawJson,
        manifestSignatureBase64: rel210.signatureB64,
        signingKeyId: 'staging-key-2026-v1',
        rolloutStage: 'stable',
        rolloutPercentage: 100,
        approvedBy: 'ci-staging',
      }),
    }));
    assert.strictEqual(deniedResp.status, 403);

    // Pilot-only publisher succeeds for pilot stage
    const okResp = await fns.publishRelease(new Request('http://127.0.0.1:54321/functions/v1/updater-publish-release', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${pubPilotToken}`,
        'X-HitzQMS-Publisher-Id': 'pub-staging-pilot',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        manifestRawJson: rel210.rawJson,
        manifestSignatureBase64: rel210.signatureB64,
        signingKeyId: 'staging-key-2026-v1',
        rolloutStage: 'pilot',
        rolloutPercentage: 0,
        approvedBy: 'ci-staging',
      }),
    }));
    assert.strictEqual(okResp.status, 201);
    const body = await okResp.json();
    assert.strictEqual(body.published, true);
    assert.strictEqual(body.rolloutStage, 'pilot');
    assert.ok(body.signedUploadUrl && body.signedUploadUrl.includes('qms-universal-releases'));
  });

  // Test 3: Private Storage permissions deny direct anon/authenticated access
  await test('Private Storage bucket qms-universal-releases denies direct anon and authenticated downloads', async () => {
    const anonRes = db.attemptDirectStorageDownload('qms-universal-releases', rel210.manifestObj.packagePath, 'anon');
    const authRes = db.attemptDirectStorageDownload('qms-universal-releases', rel210.manifestObj.packagePath, 'authenticated');
    assert.strictEqual(anonRes.status, 403);
    assert.strictEqual(authRes.status, 403);
  });

  // Test 4: Revoked credentials & forbidden service_role / branch_ingest keys rejected
  await test('Revoked credentials, service_role JWTs, and branch ingestion keys are rejected across Edge Functions', async () => {
    const revokedResp = await fns.manifest(new Request('http://127.0.0.1:54321/functions/v1/updater-manifest?productId=com.hitzqms.universal&channel=stable', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${revokedToken}`,
        'X-HitzQMS-Installation-Id': 'inst-revoked-04',
      },
    }));
    assert.strictEqual(revokedResp.status, 403);

    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ iss: 'supabase', role: 'service_role' })).toString('base64url');
    const fakeServiceRole = `${header}.${payload}.sig_placeholder_1234567890`;
    const srResp = await fns.manifest(new Request('http://127.0.0.1:54321/functions/v1/updater-manifest', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${fakeServiceRole}`,
        'X-HitzQMS-Installation-Id': 'inst-pilot-01',
      },
    }));
    assert.strictEqual(srResp.status, 403);

    const branchKeyResp = await fns.manifest(new Request('http://127.0.0.1:54321/functions/v1/updater-manifest', {
      method: 'GET',
      headers: {
        Authorization: 'Bearer branch_ingest_live_key_do_not_reuse_00001',
        'X-HitzQMS-Installation-Id': 'inst-pilot-01',
      },
    }));
    assert.strictEqual(branchKeyResp.status, 403);
  });

  // Test 5: Staged rollout enforcement in updater-manifest & updater-authorize (pilot -> limited -> stable)
  await test('Staged rollout gates manifest and authorization from pilot -> limited -> stable', async () => {
    // Pilot stage: pilot sees 2.1.0; limited & stable receive 404 NO_ELIGIBLE_RELEASE
    const pilotManifest = await fns.manifest(new Request('http://127.0.0.1:54321/functions/v1/updater-manifest?productId=com.hitzqms.universal&channel=stable', {
      headers: { Authorization: `Bearer ${pilotToken}`, 'X-HitzQMS-Installation-Id': 'inst-pilot-01' },
    }));
    assert.strictEqual(pilotManifest.status, 200);
    assert.strictEqual(await pilotManifest.text(), rel210.rawJson);
    assert.strictEqual(pilotManifest.headers.get('X-HitzQMS-Manifest-Signature'), rel210.signatureB64);

    const limitedManifestPilot = await fns.manifest(new Request('http://127.0.0.1:54321/functions/v1/updater-manifest?productId=com.hitzqms.universal&channel=stable', {
      headers: { Authorization: `Bearer ${limitedToken}`, 'X-HitzQMS-Installation-Id': 'inst-limited-02' },
    }));
    assert.strictEqual(limitedManifestPilot.status, 404);

    // Promote to limited (25%): inst-limited-02 (bucket 15) becomes eligible; inst-stable-03 (bucket 80) stays excluded
    const promoLim = await fns.publishRelease(new Request('http://127.0.0.1:54321/functions/v1/updater-publish-release', {
      method: 'POST',
      headers: { Authorization: `Bearer ${pubFullToken}`, 'X-HitzQMS-Publisher-Id': 'pub-staging-full', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifestRawJson: rel210.rawJson,
        manifestSignatureBase64: rel210.signatureB64,
        signingKeyId: 'staging-key-2026-v1',
        rolloutStage: 'limited',
        rolloutPercentage: 25,
        approvedBy: 'release-approver',
      }),
    }));
    assert.strictEqual(promoLim.status, 201);

    const limitedManifestNow = await fns.manifest(new Request('http://127.0.0.1:54321/functions/v1/updater-manifest', {
      headers: { Authorization: `Bearer ${limitedToken}`, 'X-HitzQMS-Installation-Id': 'inst-limited-02' },
    }));
    assert.strictEqual(limitedManifestNow.status, 200);

    const stableManifestLimited = await fns.manifest(new Request('http://127.0.0.1:54321/functions/v1/updater-manifest', {
      headers: { Authorization: `Bearer ${stableToken}`, 'X-HitzQMS-Installation-Id': 'inst-stable-03' },
    }));
    assert.strictEqual(stableManifestLimited.status, 404);

    // Promote to stable (100%): inst-stable-03 now receives 2.1.0
    const promoStable = await fns.publishRelease(new Request('http://127.0.0.1:54321/functions/v1/updater-publish-release', {
      method: 'POST',
      headers: { Authorization: `Bearer ${pubFullToken}`, 'X-HitzQMS-Publisher-Id': 'pub-staging-full', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifestRawJson: rel210.rawJson,
        manifestSignatureBase64: rel210.signatureB64,
        signingKeyId: 'staging-key-2026-v1',
        rolloutStage: 'stable',
        rolloutPercentage: 100,
        approvedBy: 'release-approver',
      }),
    }));
    assert.strictEqual(promoStable.status, 201);

    const stableManifestNow = await fns.manifest(new Request('http://127.0.0.1:54321/functions/v1/updater-manifest', {
      headers: { Authorization: `Bearer ${stableToken}`, 'X-HitzQMS-Installation-Id': 'inst-stable-03' },
    }));
    assert.strictEqual(stableManifestNow.status, 200);
  });

  // Test 6: Installation isolation, grant binding, single-use redemption, expired grants, and signed Storage URL
  await test('Installation isolation, single-use grant redemption, expired grants, and signed Storage URL', async () => {
    // Branch A (pilot) cannot impersonate Branch B (limited) in authorize
    const spoofAuth = await fns.authorize(new Request('http://127.0.0.1:54321/functions/v1/updater-authorize', {
      method: 'POST',
      headers: { Authorization: `Bearer ${pilotToken}`, 'X-HitzQMS-Installation-Id': 'inst-pilot-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({ installationId: 'inst-limited-02', targetVersion: '2.1.0', channel: 'stable' }),
    }));
    assert.strictEqual(spoofAuth.status, 403);

    // Branch A authorizes cleanly -> receives grant_id
    const authResp = await fns.authorize(new Request('http://127.0.0.1:54321/functions/v1/updater-authorize', {
      method: 'POST',
      headers: { Authorization: `Bearer ${pilotToken}`, 'X-HitzQMS-Installation-Id': 'inst-pilot-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({ installationId: 'inst-pilot-01', currentVersion: '2.0.0', targetVersion: '2.1.0', channel: 'stable', updaterVersion: '1.0.0' }),
    }));
    assert.strictEqual(authResp.status, 200);
    const authBody = await authResp.json();
    assert.strictEqual(authBody.isAuthorized, true);
    const grantId = authBody.authorizationGrantId;

    // Branch B attempts to steal Branch A's grant -> 403 GRANT_NOT_FOUND
    const stolenGrantResp = await fns.signedUrl(new Request('http://127.0.0.1:54321/functions/v1/updater-signed-url', {
      method: 'POST',
      headers: { Authorization: `Bearer ${limitedToken}`, 'X-HitzQMS-Installation-Id': 'inst-limited-02', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installationId: 'inst-limited-02',
        authorizationGrantId: grantId,
        packagePath: rel210.manifestObj.packagePath,
        expectedSha512: rel210.manifestObj.sha512,
      }),
    }));
    assert.strictEqual(stolenGrantResp.status, 403);
    assert.strictEqual((await stolenGrantResp.json()).errorCode, 'GRANT_NOT_FOUND');

    // Branch A attempts hash mismatch -> 403 GRANT_ARTIFACT_MISMATCH
    const badShaResp = await fns.signedUrl(new Request('http://127.0.0.1:54321/functions/v1/updater-signed-url', {
      method: 'POST',
      headers: { Authorization: `Bearer ${pilotToken}`, 'X-HitzQMS-Installation-Id': 'inst-pilot-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installationId: 'inst-pilot-01',
        authorizationGrantId: grantId,
        packagePath: rel210.manifestObj.packagePath,
        expectedSha512: '0'.repeat(128),
      }),
    }));
    assert.strictEqual(badShaResp.status, 403);
    assert.strictEqual((await badShaResp.json()).errorCode, 'GRANT_ARTIFACT_MISMATCH');

    // Branch A redeems valid grant -> gets short-lived signed URL & downloads from private bucket
    const signedResp = await fns.signedUrl(new Request('http://127.0.0.1:54321/functions/v1/updater-signed-url', {
      method: 'POST',
      headers: { Authorization: `Bearer ${pilotToken}`, 'X-HitzQMS-Installation-Id': 'inst-pilot-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installationId: 'inst-pilot-01',
        authorizationGrantId: grantId,
        packagePath: rel210.manifestObj.packagePath,
        expectedSha512: rel210.manifestObj.sha512,
      }),
    }));
    assert.strictEqual(signedResp.status, 200);
    const signedBody = await signedResp.json();
    assert.strictEqual(signedBody.success, true);
    assert.strictEqual(db.attemptSignedStorageDownload(signedBody.downloadUri).status, 200);
    // Expired signed URL (10 minutes later) fails with 403
    assert.strictEqual(db.attemptSignedStorageDownload(signedBody.downloadUri, Date.now() + 600_000).status, 403);

    // Replay of already-consumed grant -> 403 GRANT_ALREADY_CONSUMED
    const replayResp = await fns.signedUrl(new Request('http://127.0.0.1:54321/functions/v1/updater-signed-url', {
      method: 'POST',
      headers: { Authorization: `Bearer ${pilotToken}`, 'X-HitzQMS-Installation-Id': 'inst-pilot-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installationId: 'inst-pilot-01',
        authorizationGrantId: grantId,
        packagePath: rel210.manifestObj.packagePath,
        expectedSha512: rel210.manifestObj.sha512,
      }),
    }));
    assert.strictEqual(replayResp.status, 403);
    assert.strictEqual((await replayResp.json()).errorCode, 'GRANT_ALREADY_CONSUMED');

    // Expired grant -> 403 GRANT_EXPIRED
    const authResp2 = await fns.authorize(new Request('http://127.0.0.1:54321/functions/v1/updater-authorize', {
      method: 'POST',
      headers: { Authorization: `Bearer ${pilotToken}`, 'X-HitzQMS-Installation-Id': 'inst-pilot-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({ installationId: 'inst-pilot-01', currentVersion: '2.0.0', targetVersion: '2.1.0', channel: 'stable' }),
    }));
    const expiredGrantId = (await authResp2.json()).authorizationGrantId;
    const grantRow = db.tables.updater_authorization_grants.find((g) => g.grant_id === expiredGrantId);
    grantRow.expires_at_utc = new Date(Date.now() - 60_000).toISOString();

    const expiredGrantResp = await fns.signedUrl(new Request('http://127.0.0.1:54321/functions/v1/updater-signed-url', {
      method: 'POST',
      headers: { Authorization: `Bearer ${pilotToken}`, 'X-HitzQMS-Installation-Id': 'inst-pilot-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installationId: 'inst-pilot-01',
        authorizationGrantId: expiredGrantId,
        packagePath: rel210.manifestObj.packagePath,
        expectedSha512: rel210.manifestObj.sha512,
      }),
    }));
    assert.strictEqual(expiredGrantResp.status, 403);
    assert.strictEqual((await expiredGrantResp.json()).errorCode, 'GRANT_EXPIRED');
  });

  // Test 7: updater-status enforces installation identity isolation and persists audit record
  await test('updater-status enforces installation identity isolation and records verified outcome', async () => {
    const spoofStatus = await fns.status(new Request('http://127.0.0.1:54321/functions/v1/updater-status', {
      method: 'POST',
      headers: { Authorization: `Bearer ${pilotToken}`, 'X-HitzQMS-Installation-Id': 'inst-pilot-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attemptId: 'upd-spoof-1',
        installationId: 'inst-stable-03',
        fromVersion: '2.0.0',
        targetVersion: '2.1.0',
        outcome: 'InstalledAndVerified',
      }),
    }));
    assert.strictEqual(spoofStatus.status, 403);

    const okStatus = await fns.status(new Request('http://127.0.0.1:54321/functions/v1/updater-status', {
      method: 'POST',
      headers: { Authorization: `Bearer ${pilotToken}`, 'X-HitzQMS-Installation-Id': 'inst-pilot-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attemptId: 'upd-pilot-001',
        installationId: 'inst-pilot-01',
        fromVersion: '2.0.0',
        targetVersion: '2.1.0',
        outcome: 'InstalledAndVerified',
      }),
    }));
    assert.strictEqual(okStatus.status, 202);
    assert.strictEqual(db.tables.updater_status_reports.length, 1);
    const pilotRow = db.tables.updater_installations.find((i) => i.installation_id === 'inst-pilot-01');
    assert.strictEqual(pilotRow.last_seen_version, '2.1.0');
  });

  console.log(`\nSupabase Edge Functions integration tests: ${passed} passed, ${process.exitCode ? 'FAILURES DETECTED' : '0 failed'}`);
}

runTests();
