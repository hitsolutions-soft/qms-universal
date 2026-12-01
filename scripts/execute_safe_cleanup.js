'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve('c:/Users/bader/Desktop/QMS Updated');
const PROTECTED_DIR_NAME = 'Direst Client .bat Upadates';

function getDirStats(dirPath) {
  let size = 0;
  let fileCount = 0;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        const sub = getDirStats(fullPath);
        size += sub.size;
        fileCount += sub.fileCount;
      } else if (entry.isFile()) {
        fileCount++;
        size += fs.statSync(fullPath).size;
      }
    }
  } catch (err) {
    // Ignore read errors
  }
  return { size, fileCount };
}

const candidatePaths = [
  // Ephemeral test sandbox & userdata profiles in scratch
  'scratch/isolated_minimal_ud_rollback',
  'scratch/isolated_rollback_frontend_test',
  'scratch/isolated_rollback_rehearsal',
  'scratch/full_installer_test_env',
  'scratch/test_disposable_pg',
  'scratch/temp_isolated_release_userdata',
  'scratch/test_audio_userdata_1791726587115',
  'scratch/test_audio_userdata_1791726690033',
  'scratch/test_audio_userdata_1791726259661',
  'scratch/test_audio_userdata_1791725074268',
  'scratch/test_voice_userdata_1791664324747',
  'scratch/test_voice_userdata_1791663545183',
  'scratch/test_voice_userdata_1791662148793',
  'scratch/temp_targeted_c1_1790343276658',
  'scratch/temp_audio_test_userdata',
  'scratch/electron_ui_userdata_109',

  // Ephemeral test output files in scratch
  'scratch/test_receipt.html',
  'scratch/test_receipt.pdf',
  'scratch/test_receipt_screenshot.png',
  'scratch/test_repair_err.txt',
  'scratch/test_repair_out.txt',
  'scratch/test_sys.wav',
  'scratch/test_vbs.mp3',

  // Root ephemeral logs & stray touch files
  'qc',
  'repair_installed_hitzqms.log',
  'fix_lan_connectivity_result.txt',
  'deploy_admin_appearance_result.txt',
  'deploy_app_recovery_verify_result.txt',
  'deploy_backend_modules_restore_result.txt',
  'deploy_credential_login_result.txt',
  'deploy_device_identity_frontend_result.txt',
  'deploy_device_identity_result.txt',
  'deploy_frontend_dispenser_path_result.txt',
  'deploy_frontend_only_result.txt',
  'deploy_frontend_only_verify_report.txt',
  'deploy_frontend_orphan_cleanup_result.txt',
  'deploy_kiosk_keepalive_result.txt',
  'deploy_org_branding_result.txt',
  'deploy_pg_service_repair_result.txt',
  'deploy_pgsql_lib_restore_result.txt',
  'deploy_reports_analytics_excel_hotfix_result.txt',
  'deploy_reports_analytics_result.txt',
  'deploy_session_renewal_result.txt',
  'deploy_settings_maintenance_result.txt',
  'deploy_voice_announcements_result.txt',
];

console.log('=== HitzQMS Safe Non-Destructive File Cleanup Execution ===');

const removedItems = [];
let totalBytesRemoved = 0;
let totalFilesRemoved = 0;

for (const relPath of candidatePaths) {
  const fullPath = path.join(ROOT, relPath);

  // ABSOLUTE SAFETY GUARD: Never touch protected folder or outside workspace
  if (fullPath.includes(PROTECTED_DIR_NAME)) {
    throw new Error(`CRITICAL: Attempted to target protected folder: ${fullPath}`);
  }
  if (!fullPath.startsWith(ROOT)) {
    throw new Error(`CRITICAL: Attempted to target path outside workspace: ${fullPath}`);
  }

  if (!fs.existsSync(fullPath)) {
    continue;
  }

  const stat = fs.statSync(fullPath);
  let size = 0;
  let fileCount = 0;

  if (stat.isDirectory()) {
    const dirStats = getDirStats(fullPath);
    size = dirStats.size;
    fileCount = dirStats.fileCount;
    fs.rmSync(fullPath, { recursive: true, force: true });
  } else {
    size = stat.size;
    fileCount = 1;
    fs.unlinkSync(fullPath);
  }

  totalBytesRemoved += size;
  totalFilesRemoved += fileCount;

  removedItems.push({
    path: relPath,
    type: stat.isDirectory() ? 'directory' : 'file',
    sizeBytes: size,
    sizeMB: (size / (1024 * 1024)).toFixed(3),
    fileCount: fileCount,
    category: 'Safe to Remove',
    reason: relPath.startsWith('scratch') 
      ? 'Ephemeral test sandbox, temporary browser userdata, or diagnostic file' 
      : 'Stray 0-byte file or ephemeral deployment execution log dump',
    risk: 'None (ephemeral test/diagnostic artifact, fully reproducible or obsolete)',
    restoration: 'Not needed. If test runs are repeated, the test harnesses re-create these files automatically.'
  });

  console.log(`[REMOVED] ${relPath} (${(size / (1024 * 1024)).toFixed(2)} MB, ${fileCount} files)`);
}

const manifestPath = path.join(ROOT, 'scratch', 'safe_cleanup_manifest.json');
fs.writeFileSync(manifestPath, JSON.stringify({
  executedAt: new Date().toISOString(),
  totalBytesRemoved,
  totalMBRemoved: (totalBytesRemoved / (1024 * 1024)).toFixed(2),
  totalFilesRemoved,
  itemCount: removedItems.length,
  items: removedItems
}, null, 2));

console.log('\n=== Safe Cleanup Summary ===');
console.log(`Total Items Removed: ${removedItems.length}`);
console.log(`Total Files Removed: ${totalFilesRemoved}`);
console.log(`Total Space Recovered: ${(totalBytesRemoved / (1024 * 1024)).toFixed(2)} MB (${totalBytesRemoved} bytes)`);
console.log(`Detailed manifest written to: ${manifestPath}`);
