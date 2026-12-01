const { createClient } = require('@supabase/supabase-js');
require('dotenv').config({ path: './.env' });

if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env');
  process.exit(1);
}

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false }
});

async function checkRemote() {
  console.log('Target URL:', process.env.SUPABASE_URL);
  const tables = [
    'departments',
    'counters',
    'tickets',
    'users',
    'settings',
    'sync_outbox',
    'sync_progress',
    'dispensers',
    'activities'
  ];

  for (const t of tables) {
    try {
      const { data, error, count } = await supabase.from(t).select('*', { count: 'exact', head: true });
      if (error) {
        console.log(`Table "${t}": ${error.code} - ${error.message}`);
      } else {
        console.log(`Table "${t}": EXISTS, count = ${count}`);
      }
    } catch (e) {
      console.log(`Table "${t}": Exception: ${e.message}`);
    }
  }
}

checkRemote().catch(console.error);
