/**
 * verify_production_permissions.js
 *
 * Phase B: Read-Only Production Permission & Schema Audit
 *
 * Connects to PostgreSQL database via direct connection and performs
 * read-only catalog inspection to baseline:
 *  1. fn_generate_ticket function signature, parameters, and full DDL (pg_get_functiondef)
 *  2. Security configuration: prosecdef (SECURITY DEFINER), provolatile, proconfig (search_path), owner
 *  3. Accurate PUBLIC privilege inspection via aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner)))
 *     checking (grantee = 0 AND privilege_type = 'EXECUTE')
 *  4. Role EXECUTE grants via has_function_privilege for anon, authenticated, service_role
 *  5. Explicit verification of tickets.dispenser_id data type (UUID) and foreign-key constraint to dispensers(id)
 *  6. Column inventory of tickets table (request_id, dispenser_id)
 *  7. Index inventory on tickets table (unique request_id, dispenser_id)
 *  8. RLS status, RLS policies, and table privileges on tickets table
 *
 * SAFETY: All queries are SELECT-only from pg_catalog/information_schema.
 * NEVER writes, updates, or modifies any database object.
 *
 * Usage:
 *   $env:SUPABASE_DB_PASSWORD="your-db-password"
 *   node backend/tests/verify_production_permissions.js
 */

process.env.NODE_ENV = 'test';

const { Client } = require('pg');
const path = require('path');
const fs = require('fs');

// ─── Connection Configuration ─────────────────────────────────────────────────
const SUPABASE_PROJECT_REF = process.env.SUPABASE_PROJECT_REF || 'lsteitoetjgidjbfktag';
const PG_HOST = process.env.SUPABASE_DB_HOST || `db.${SUPABASE_PROJECT_REF}.supabase.co`;
const PG_PORT = parseInt(process.env.SUPABASE_DB_PORT || '5432', 10);
const PG_USER = process.env.SUPABASE_DB_USER || `postgres.${SUPABASE_PROJECT_REF}`;
const PG_PASSWORD = process.env.SUPABASE_DB_PASSWORD || process.env.PG_TEST_PASSWORD;
const PG_DATABASE = process.env.SUPABASE_DB_NAME || 'postgres';

function safeError(err) {
  if (!err) return 'Unknown';
  let msg = err.message || String(err);
  if (PG_PASSWORD) msg = msg.replace(new RegExp(PG_PASSWORD.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '***');
  return msg;
}

let passed = 0;
let failed = 0;
const baseline = {};

function assert(condition, label, details = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ PASS: ${label}${details ? ` ${details}` : ''}`);
  } else {
    failed++;
    console.error(`  ❌ FAIL: ${label}${details ? ` ${details}` : ''}`);
  }
}

async function run() {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(' Phase B: Read-Only Production Permission & Schema Audit');
  console.log(` Target: ${PG_HOST}:${PG_PORT}/${PG_DATABASE}`);
  console.log(' Safety: SELECT-only catalog queries — zero mutations');
  console.log('═══════════════════════════════════════════════════════════════\n');

  if (!PG_PASSWORD) {
    console.error('🛑 Database password required.');
    console.error('   Provide via SUPABASE_DB_PASSWORD:');
    console.error('   $env:SUPABASE_DB_PASSWORD="your-database-password"');
    console.error('   node backend/tests/verify_production_permissions.js');
    process.exit(1);
  }

  const isLocal = PG_HOST === '127.0.0.1' || PG_HOST === 'localhost';

  const client = new Client({
    host: PG_HOST,
    port: PG_PORT,
    user: PG_USER,
    password: PG_PASSWORD,
    database: PG_DATABASE,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 15000,
    statement_timeout: 10000,
  });

  try {
    await client.connect();
    console.log(`✅ Connected to database at ${PG_HOST}:${PG_PORT}/${PG_DATABASE} (read-only audit).\n`);
  } catch (err) {
    console.error(`🛑 Connection failed: ${safeError(err)}`);
    console.error('   Verify credentials and network access.');
    process.exit(1);
  }

  try {
    // ────────────────────────────────────────────────────────────────────────
    // 1. fn_generate_ticket Function Signature & Security Configuration
    // ────────────────────────────────────────────────────────────────────────
    console.log('── 1. Stored Procedure Audit: fn_generate_ticket ──');
    const funcRes = await client.query(`
      SELECT
        p.oid,
        p.proname,
        pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args,
        pg_catalog.pg_get_function_result(p.oid) AS return_type,
        p.prosecdef AS security_definer,
        p.proleakproof AS is_leakproof,
        p.proisstrict AS is_strict,
        p.provolatile AS volatility,
        p.proparallel AS parallel_safety,
        p.procost AS execution_cost,
        p.prorows AS estimated_rows,
        p.proconfig AS function_settings,
        pg_catalog.pg_get_userbyid(p.proowner) AS owner,
        p.proowner::regrole::text AS owner_regrole,
        array_to_string(p.proacl, E'\n') AS raw_proacl,
        pg_catalog.pg_get_functiondef(p.oid) AS function_definition
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE p.proname = 'fn_generate_ticket' AND n.nspname = 'public';
    `);

    assert(funcRes.rows.length >= 1, 'fn_generate_ticket exists in public schema',
      `(${funcRes.rows.length} overload(s) found)`);

    baseline.functionOverloads = funcRes.rows.length;
    baseline.functions = [];

    for (const func of funcRes.rows) {
      const paramParts = func.identity_args.trim() ? func.identity_args.split(',') : [];
      const paramCount = paramParts.length;
      const hasRequestId = func.identity_args.includes('p_request_id');
      const hasDispenserId = func.identity_args.includes('p_dispenser_id');
      const hasPatientId = func.identity_args.includes('p_patient_id');

      console.log(`\n  Function OID ${func.oid}: ${func.proname}(${func.identity_args})`);
      console.log(`  Returns: ${func.return_type}`);
      console.log(`  Parameters: ${paramCount} (has requestId: ${hasRequestId}, dispenserId: ${hasDispenserId}, patientId: ${hasPatientId})`);
      console.log(`  Security Definer (prosecdef): ${func.security_definer}`);
      console.log(`  Volatility (provolatile): ${func.volatility === 'v' ? 'VOLATILE' : func.volatility === 's' ? 'STABLE' : 'IMMUTABLE'}`);
      console.log(`  Leakproof (proleakproof): ${func.is_leakproof}`);
      console.log(`  Strict (proisstrict): ${func.is_strict}`);
      console.log(`  Parallel safety (proparallel): ${func.parallel_safety}`);
      console.log(`  Owner: ${func.owner} (${func.owner_regrole})`);
      console.log(`  Settings (proconfig): ${func.function_settings ? func.function_settings.join(', ') : 'default (no custom search_path)'}`);
      console.log(`  Raw proacl:\n${func.raw_proacl ? func.raw_proacl.split('\n').map(l => `    ${l}`).join('\n') : '    NULL (using PostgreSQL acldefault)'}`);

      // ────────────────────────────────────────────────────────────────────────
      // 2. Authoritative Privilege Inspection: PUBLIC + Named Roles
      // ────────────────────────────────────────────────────────────────────────
      // A) Authoritative PUBLIC execution inspection via aclexplode checking grantee = 0 AND privilege_type = 'EXECUTE'
      const publicPrivRes = await client.query(`
        SELECT EXISTS (
          SELECT 1
          FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
          WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
        ) AS public_has_execute
        FROM pg_proc p
        WHERE p.oid = $1;
      `, [func.oid]);

      const publicHasExecute = Boolean(publicPrivRes.rows[0]?.public_has_execute);

      // B) Explode full ACL for all grantees (grantee = 0 is PUBLIC)
      const explodedAclRes = await client.query(`
        SELECT 
          acl.grantee,
          CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(acl.grantee) END AS grantee_name,
          acl.privilege_type,
          acl.is_grantable,
          pg_catalog.pg_get_userbyid(acl.grantor) AS grantor_name
        FROM pg_proc p
        CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
        WHERE p.oid = $1
        ORDER BY acl.grantee;
      `, [func.oid]);

      // C) Check named roles via has_function_privilege
      const rolePrivRes = await client.query(`
        SELECT 
          has_function_privilege('anon', $1, 'EXECUTE') AS anon_execute,
          has_function_privilege('authenticated', $1, 'EXECUTE') AS authenticated_execute,
          has_function_privilege('service_role', $1, 'EXECUTE') AS service_role_execute
      `, [func.oid]);

      const privs = rolePrivRes.rows[0] || {};
      const anonExecute = Boolean(privs.anon_execute);
      const authExecute = Boolean(privs.authenticated_execute);
      const serviceExecute = Boolean(privs.service_role_execute);

      console.log('\n  🔐 Privilege Inspection (aclexplode + has_function_privilege):');
      console.log(`    PUBLIC execute privilege (grantee = 0): ${publicHasExecute}`);
      console.log(`    anon execute privilege: ${anonExecute}`);
      console.log(`    authenticated execute privilege: ${authExecute}`);
      console.log(`    service_role execute privilege: ${serviceExecute}`);

      console.log('    Decomposed ACL items (aclexplode):');
      explodedAclRes.rows.forEach(r => {
        console.log(`      - Grantee: ${r.grantee_name} (OID: ${r.grantee}), Type: ${r.privilege_type}, Grantor: ${r.grantor_name}`);
      });

      // D) routine_privileges from information_schema
      const routinePrivRes = await client.query(`
        SELECT grantee, privilege_type, is_grantable
        FROM information_schema.routine_privileges
        WHERE routine_schema = 'public' AND routine_name = 'fn_generate_ticket'
        ORDER BY grantee;
      `);

      baseline.functions.push({
        oid: func.oid,
        identityArgs: func.identity_args,
        paramCount,
        hasRequestId,
        hasDispenserId,
        hasPatientId,
        returnType: func.return_type,
        securityDefiner: func.security_definer,
        volatility: func.volatility,
        isLeakproof: func.is_leakproof,
        isStrict: func.is_strict,
        parallelSafety: func.parallel_safety,
        cost: func.execution_cost,
        rows: func.estimated_rows,
        settings: func.function_settings,
        owner: func.owner,
        ownerRegrole: func.owner_regrole,
        rawAcl: func.raw_proacl,
        functionDefinition: func.function_definition,
        privileges: {
          publicHasExecute,
          anonExecute,
          authExecute,
          serviceExecute,
          explodedAcl: explodedAclRes.rows,
          routinePrivileges: routinePrivRes.rows
        }
      });
    }

    // ────────────────────────────────────────────────────────────────────────
    // 3. Overload Ambiguity Evaluation
    // ────────────────────────────────────────────────────────────────────────
    console.log('\n── 2. Overload Ambiguity Risk Check ──');
    const overloadCount = funcRes.rows.length;
    console.log(`  Total overloads: ${overloadCount}`);
    if (overloadCount === 1) {
      assert(true, 'Single function overload exists — zero 42725 ambiguity risk');
    } else {
      console.log('  ⚠️ Multiple overloads exist in public schema.');
      console.log('  The migration will DROP legacy signatures to eliminate ambiguity.');
      assert(overloadCount <= 2, 'Overload count is bounded and resolvable', `(${overloadCount} found)`);
    }

    // ────────────────────────────────────────────────────────────────────────
    // 4. tickets.dispenser_id Column Type and Foreign-Key Constraint Audit
    // ────────────────────────────────────────────────────────────────────────
    console.log('\n── 3. Explicit dispenser_id Column & Constraint Audit ──');
    const dispColRes = await client.query(`
      SELECT column_name, data_type, udt_name, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'tickets' AND column_name = 'dispenser_id';
    `);

    if (dispColRes.rows.length > 0) {
      const c = dispColRes.rows[0];
      console.log(`  tickets.dispenser_id column: EXISTS`);
      console.log(`    data_type: ${c.data_type}`);
      console.log(`    udt_name: ${c.udt_name}`);
      console.log(`    is_nullable: ${c.is_nullable}`);
      console.log(`    column_default: ${c.column_default || 'none'}`);

      assert(c.udt_name === 'uuid', 'tickets.dispenser_id is UUID type', `(udt_name: ${c.udt_name})`);
      baseline.dispenserColumn = c;
    } else {
      console.log('  ℹ️  tickets.dispenser_id column does NOT exist yet (pre-migration state).');
      baseline.dispenserColumn = null;
    }

    // Inspect Foreign-Key Constraints on tickets referencing dispensers
    const dispFkRes = await client.query(`
      SELECT
        c.conname AS constraint_name,
        c.contype AS constraint_type,
        c.convalidated AS is_validated,
        c.confdeltype AS on_delete_action,
        src_table.relname AS source_table,
        src_att.attname AS source_column,
        target_table.relname AS target_table,
        target_att.attname AS target_column,
        cardinality(c.conkey) AS src_col_count,
        cardinality(c.confkey) AS target_col_count
      FROM pg_constraint c
      JOIN pg_class src_table ON src_table.oid = c.conrelid
      JOIN pg_namespace src_ns ON src_ns.oid = src_table.relnamespace
      JOIN pg_attribute src_att ON src_att.attrelid = c.conrelid AND src_att.attnum = ANY(c.conkey)
      LEFT JOIN pg_class target_table ON target_table.oid = c.confrelid
      LEFT JOIN pg_attribute target_att ON target_att.attrelid = c.confrelid AND target_att.attnum = ANY(c.confkey)
      WHERE src_ns.nspname = 'public'
        AND src_table.relname = 'tickets'
        AND src_att.attname = 'dispenser_id'
        AND c.contype = 'f';
    `);

    if (dispFkRes.rows.length > 0) {
      let hasCompatibleFk = false;
      dispFkRes.rows.forEach(fk => {
        const delDesc = fk.on_delete_action === 'n' ? 'SET NULL' : (fk.on_delete_action === 'c' ? 'CASCADE' : fk.on_delete_action);
        const isSingleCol = fk.src_col_count === 1 && fk.target_col_count === 1;
        const isTargetDispensersId = fk.target_table === 'dispensers' && fk.target_column === 'id';
        const isSetNull = fk.on_delete_action === 'n';
        const isValidated = Boolean(fk.is_validated);

        console.log(`  Foreign Key Constraint: ${fk.constraint_name}`);
        console.log(`    Mapping: ${fk.source_table}.${fk.source_column} -> ${fk.target_table}.${fk.target_column}`);
        console.log(`    Single-column: ${isSingleCol}, Validated: ${isValidated}, On Delete: ${delDesc}`);

        if (isSingleCol && isTargetDispensersId && isSetNull && isValidated) {
          hasCompatibleFk = true;
        } else {
          console.error(`  ❌ INCOMPATIBLE CONSTRAINT: "${fk.constraint_name}" does not meet exact requirements:`);
          console.error(`     - Single column: ${isSingleCol} (src_cols: ${fk.src_col_count}, target_cols: ${fk.target_col_count})`);
          console.error(`     - Target mapping: ${fk.target_table}.${fk.target_column} (expected dispensers.id)`);
          console.error(`     - Action on delete: ${delDesc} (expected SET NULL / 'n')`);
          console.error(`     - Validated: ${isValidated} (expected true)`);
        }
      });

      assert(hasCompatibleFk, 'tickets.dispenser_id has exact compatible FK (single-column -> dispensers.id, ON DELETE SET NULL, convalidated=true)');
      baseline.dispenserForeignKeys = dispFkRes.rows;
    } else {
      console.log('  ℹ️  No foreign-key constraint found on tickets.dispenser_id (pre-migration state).');
      console.log('     Migration DO block will validate and create fk_tickets_dispenser_id.');
      baseline.dispenserForeignKeys = [];
    }

    // ────────────────────────────────────────────────────────────────────────
    // 5. tickets.request_id Column and Unique Index Audit
    // ────────────────────────────────────────────────────────────────────────
    console.log('\n── 4. tickets.request_id Column & Index Audit ──');
    const reqColRes = await client.query(`
      SELECT column_name, data_type, udt_name, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'tickets' AND column_name = 'request_id';
    `);

    const hasRequestId = reqColRes.rows.length > 0;
    console.log(`  tickets.request_id column exists: ${hasRequestId}`);
    if (hasRequestId) {
      console.log(`    data_type: ${reqColRes.rows[0].data_type}, udt_name: ${reqColRes.rows[0].udt_name}`);
      baseline.requestIdColumn = reqColRes.rows[0];
    } else {
      baseline.requestIdColumn = null;
    }

    // Check unique partial index
    const reqIdxRes = await client.query(`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'tickets'
        AND (indexdef ILIKE '%request_id%');
    `);

    console.log(`  request_id indexes found: ${reqIdxRes.rows.length}`);
    reqIdxRes.rows.forEach(i => console.log(`    ${i.indexname}: ${i.indexdef}`));
    baseline.requestIdIndexes = reqIdxRes.rows;

    // ────────────────────────────────────────────────────────────────────────
    // 6. RLS and Table Privileges on tickets Table
    // ────────────────────────────────────────────────────────────────────────
    console.log('\n── 5. RLS & Table Privileges on tickets Table ──');
    const rlsRes = await client.query(`
      SELECT c.relname, c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = 'tickets' AND n.nspname = 'public';
    `);

    if (rlsRes.rows.length > 0) {
      const rls = rlsRes.rows[0];
      console.log(`  RLS Enabled: ${rls.rls_enabled}, RLS Forced: ${rls.rls_forced}`);
      baseline.rls = { enabled: rls.rls_enabled, forced: rls.rls_forced };
    }

    const tablePrivRes = await client.query(`
      SELECT grantee, privilege_type, is_grantable
      FROM information_schema.table_privileges
      WHERE table_schema = 'public' AND table_name = 'tickets'
      ORDER BY grantee, privilege_type;
    `);
    console.log(`  Table Privileges on public.tickets (${tablePrivRes.rows.length} grants):`);
    tablePrivRes.rows.forEach(r => console.log(`    ${r.grantee}: ${r.privilege_type}`));
    baseline.tablePrivileges = tablePrivRes.rows;

    // RLS Policies on tickets
    const policyRes = await client.query(`
      SELECT polname, polpermissive, polroles::text, polcmd,
             pg_get_expr(polqual, polrelid) AS using_expr,
             pg_get_expr(polwithcheck, polrelid) AS check_expr
      FROM pg_catalog.pg_policy
      WHERE polrelid = (
        SELECT oid FROM pg_catalog.pg_class 
        WHERE relname = 'tickets' AND relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')
      );
    `);
    console.log(`  RLS Policies on tickets: ${policyRes.rows.length}`);
    policyRes.rows.forEach(p => console.log(`    - ${p.polname} (${p.polcmd}, permissive: ${p.polpermissive})`));
    baseline.rlsPolicies = policyRes.rows;

    // ────────────────────────────────────────────────────────────────────────
    // 7. Save Structured Baseline for Faithful Rollback and Parity Comparison
    // ────────────────────────────────────────────────────────────────────────
    const baselinePath = path.join(__dirname, 'production_baseline.json');
    fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2), 'utf8');
    console.log(`\n💾 Full audit baseline written to: ${baselinePath}`);

    console.log('\n═══════════════════════════════════════════════════════════════');
    console.log(` Phase B Audit Complete: ${passed} assertions passed, ${failed} failed`);
    console.log('═══════════════════════════════════════════════════════════════');

  } finally {
    await client.end();
    console.log('🔌 Disconnected from database.');
  }

  process.exit(failed > 0 ? 1 : 0);
}

run().catch(err => {
  console.error('💥 Unhandled error:', safeError(err));
  process.exit(1);
});
