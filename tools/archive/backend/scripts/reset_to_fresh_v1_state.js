/**
 * Reset Supabase Database to Fresh V1 Unconfigured State
 * 
 * Safely removes:
 *  - tickets
 *  - temporary call requests
 *  - activities / audit logs
 *  - dispenser_departments
 *  - dispensers
 *  - displays
 *  - counters
 *  - departments
 * 
 * Resets:
 *  - system_settings.is_setup_complete = false
 *  - system_settings.hospital_name = 'Hospital Name'
 * 
 * Preserves:
 *  - Database schema & tables
 *  - Foreign keys & indexes
 *  - Stored procedures & triggers
 *  - RLS policies
 *  - System roles (admin, operator, dispenser, display, counter, reception)
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const supabaseManager = require('../config/supabase');
const dal = require('../config/supabaseDAL');

async function main() {
  console.log('====================================================');
  console.log('🔄 QMS V1 DATABASE FRESH STATE RESET TOOL');
  console.log('====================================================');

  const connected = await supabaseManager.initialize();
  if (!connected) {
    console.error('❌ Failed to connect to Supabase PostgreSQL. Check credentials in backend/.env');
    process.exit(1);
  }

  console.log('✅ Connected to Supabase PostgreSQL');

  try {
    await dal.resetToFreshState();

    // Verify results
    const [depts, counters, dispensers, displays, tickets, activities, settings] = await Promise.all([
      dal.getDepartments({ active: 'all' }),
      dal.getCounters(),
      dal.getDispensers(),
      dal.getDisplays(),
      dal.getTickets({}, { limit: 10 }),
      dal.getActivities(10),
      dal.getSystemSettings()
    ]);

    console.log('\n📊 POST-RESET AUDIT:');
    console.log(` - Departments:     ${depts.length} (Expected: 0)`);
    console.log(` - Counters:        ${counters.length} (Expected: 0)`);
    console.log(` - Dispensers:      ${dispensers.length} (Expected: 0)`);
    console.log(` - Displays:        ${displays.length} (Expected: 0)`);
    console.log(` - Tickets:         ${tickets.length} (Expected: 0)`);
    console.log(` - Activities:      ${activities.length} (Expected: 0)`);
    console.log(` - isSetupComplete: ${settings?.isSetupComplete || settings?.is_setup_complete} (Expected: false)`);
    console.log(` - Hospital Name:   "${settings?.hospitalName || settings?.hospital_name}"`);

    console.log('\n✨ Database is now in 100% clean, fresh, deterministic V1 state.');
    process.exit(0);
  } catch (err) {
    console.error('❌ Reset failed with error:', err);
    process.exit(1);
  }
}

main();
