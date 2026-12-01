'use strict';

/**
 * ============================================================================
 * Provision Supervisor Override Cryptographic Verification Key
 * ============================================================================
 * 
 * Milestone: M2.3-H2 — Privileged Authorization & Cryptographic Trust Hardening
 *
 * This administrative script executes with privileged credentials (postgres superuser)
 * to provision the Windows DPAPI vault signing key into the protected database object
 * public.qms_supervisor_override_keys owned by qms_security_owner.
 * ============================================================================
 */

const path = require('path');
const fs = require('fs');

// Ensure runtime environment is loaded (prefer .qms-dev, fall back to existing .lahore-dev)
const qmsDevEnvPath = path.join(__dirname, '..', '.qms-dev', 'runtime', '.env');
const legacyDevEnvPath = path.join(__dirname, '..', '.lahore-dev', 'runtime', '.env');
const envPath = fs.existsSync(qmsDevEnvPath) ? qmsDevEnvPath : legacyDevEnvPath;
if (fs.existsSync(envPath)) {
  require('dotenv').config({ path: envPath });
} else {
  require('dotenv').config();
}

const { Pool } = require(path.join(__dirname, '..', 'backend', 'node_modules', 'pg'));
const supervisorKeyService = require('../backend/services/supervisorKeyService');

async function provisionSupervisorKey(options = {}) {
  const host = options.host || process.env.LOCAL_PG_HOST || '127.0.0.1';
  const port = parseInt(options.port || process.env.LOCAL_PG_PORT || '5435', 10);
  const database = options.database || process.env.LOCAL_PG_DATABASE || 'hospital_qms_lahore_dev';
  const superuser = options.user || 'postgres';
  const password = options.password || process.env.LOCAL_PG_PASSWORD;

  const keyData = supervisorKeyService.getOrGenerateSigningKey();
  console.log(`🔑 Vault active key ID: ${keyData.keyId}`);

  const pool = new Pool({
    host,
    port,
    database,
    user: superuser,
    password
  });

  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Ensure security owner role
      await client.query(`
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qms_security_owner') THEN
            CREATE ROLE qms_security_owner WITH NOLOGIN NOINHERIT;
          END IF;
        END $$;
        GRANT USAGE ON SCHEMA public TO qms_security_owner;
        GRANT CREATE ON SCHEMA public TO qms_security_owner;
      `);

      // 2. Ensure keys table exists and is secured
      await client.query(`
        CREATE TABLE IF NOT EXISTS public.qms_supervisor_override_keys (
          key_id VARCHAR(64) PRIMARY KEY,
          key_secret BYTEA NOT NULL,
          status VARCHAR(20) NOT NULL DEFAULT 'active',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          activated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          retired_at TIMESTAMPTZ
        );
        ALTER TABLE public.qms_supervisor_override_keys OWNER TO qms_security_owner;
        REVOKE ALL ON TABLE public.qms_supervisor_override_keys FROM PUBLIC;
        DO $$
        DECLARE v_role TEXT;
        BEGIN
          FOR v_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('qms_app', 'qms_lahore_dev', 'qms_peshawar_dev') LOOP
            EXECUTE format('REVOKE ALL ON TABLE public.qms_supervisor_override_keys FROM %I', v_role);
          END LOOP;
        END $$;
      `);

      // 3. Provision the active key
      await client.query(`
        INSERT INTO public.qms_supervisor_override_keys (key_id, key_secret, status, activated_at)
        VALUES ($1, $2, 'active', NOW())
        ON CONFLICT (key_id) DO UPDATE
          SET key_secret = EXCLUDED.key_secret,
              status = 'active',
              retired_at = NULL;
      `, [keyData.keyId, keyData.keySecret]);

      await client.query('COMMIT');
      console.log(`✅ Successfully provisioned key ${keyData.keyId} into qms_supervisor_override_keys.`);
      return { success: true, keyId: keyData.keyId };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  provisionSupervisorKey()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ Failed to provision supervisor key:', err);
      process.exit(1);
    });
}

module.exports = { provisionSupervisorKey };
