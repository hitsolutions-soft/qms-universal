const { createClient } = require('@supabase/supabase-js');
require('dotenv').config({ path: './.env' });

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false }
});

async function checkMissingTables() {
  const tables = ['settings', 'sync_outbox', 'sync_progress', 'activities'];
  for (const t of tables) {
    const res = await supabase.from(t).select('*').limit(1);
    if (res.error) {
      console.log(`Table ${t}: Error ${res.error.code} - ${res.error.message}`);
    } else {
      console.log(`Table ${t}: SUCCESS, returned ${res.data.length} rows`);
    }
  }
}

checkMissingTables().catch(console.error);
