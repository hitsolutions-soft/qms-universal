const { Client } = require('pg');
const fs = require('fs');
const path = require('path');

async function setupDisposableSupabaseDest() {
  const c = new Client({
    host: '127.0.0.1',
    port: 5439,
    user: 'postgres',
    password: 'postgres',
    database: 'disposable_supabase_dest'
  });

  await c.connect();

  console.log('Applying schema migrations to disposable_supabase_dest...');
  const migrations = [
    '001_initial_schema.sql',
    '002_indexes_constraints.sql',
    '003_triggers_functions.sql',
    '004_views_analytics.sql',
    '005_seed_data.sql',
    '006_idempotency.sql',
    '007_sync_outbox.sql',
    '008_migration_tracking.sql'
  ];

  for (const f of migrations) {
    const filePath = path.join(__dirname, '../db/migrations', f);
    const sql = fs.readFileSync(filePath, 'utf8');
    await c.query(sql);
    console.log(`  ✅ Applied: ${f}`);
  }

  // Create PostgREST roles: anon, authenticated, service_role
  await c.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
        CREATE ROLE service_role NOLOGIN BYPASSRLS;
      END IF;
    END $$;

    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
    GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
    GRANT ALL ON ALL ROUTINES IN SCHEMA public TO anon, authenticated, service_role;
    GRANT anon, authenticated, service_role TO postgres;
  `);

  console.log('  ✅ PostgREST roles (anon, authenticated, service_role) and schema grants applied.');
  await c.end();
}

if (require.main === module) {
  setupDisposableSupabaseDest()
    .then(() => console.log('✅ disposable_supabase_dest initialized successfully!'))
    .catch(err => {
      console.error('❌ Failed to setup disposable_supabase_dest:', err);
      process.exit(1);
    });
}

module.exports = { setupDisposableSupabaseDest };
