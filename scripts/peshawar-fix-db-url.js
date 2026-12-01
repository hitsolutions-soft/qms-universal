#!/usr/bin/env node
'use strict';

/**
 * DEPRECATION STUB: Milestone M2.4-C Legacy Decommissioning
 * Direct Supabase synchronization has been permanently decommissioned in favor of
 * local PostgreSQL autonomy and canonical Head Office HTTPS outbox publication.
 * Original historical implementation archived at: tools/archive/scripts/peshawar-fix-db-url.js
 */

const path = require('path');
const scriptName = path.basename(__filename);

console.error('\n============================================================');
console.error(`⚠️  DEPRECATION NOTICE: ${scriptName}`);
console.error('============================================================');
console.error('Direct Supabase commands have been permanently retired in Milestone M2.4-C.');
console.error('Local PostgreSQL is now authoritative for all queue management operations.');
console.error(`Original implementation preserved at: tools/archive/scripts/${scriptName}`);
console.error('============================================================\n');

process.exit(2);
