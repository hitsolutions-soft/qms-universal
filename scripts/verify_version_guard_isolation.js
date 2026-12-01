/** Isolated version-guard checks (stale vs genuine). */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const RESOLVER = path.join(ROOT, 'installer', 'nsis', 'resolve-installed-version.ps1');
const results = [];
function record(id, name, ok, detail = '') {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${detail ? ' — ' + detail : ''}`);
}
function runResolver(args) {
  const r = spawnSync('powershell.exe', ['-ExecutionPolicy', 'Bypass', '-NoProfile', '-NonInteractive', '-File', RESOLVER, ...args], { encoding: 'utf8' });
  const line = (r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
  return { code: r.status, line };
}
function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hitzqms-verguard-'));
const runtimeA = path.join(tmp, 'runtime-a.json');
const backupA = path.join(tmp, 'backups-a');
writeJson(runtimeA, { role: 'server', serverPort: 5000, databasePort: 5433, setupCompleted: false, version: '1.0.8', hospitalName: '' });
const a = runResolver(['-InstallerVersion', '1.0.0', '-RuntimePath', runtimeA, '-BackupDir', backupA, '-ClearStaleRuntimeVersion']);
record('ISO-A1', 'Stale runtime-only returns STALE_CLEARED', a.line.startsWith('STALE_CLEARED|1.0.8|'), a.line);
const afterA = JSON.parse(fs.readFileSync(runtimeA, 'utf8').replace(/^\uFEFF/, ''));
record('ISO-A2', 'Clears version, preserves ports/role', afterA.version === undefined && afterA.databasePort === 5433 && afterA.role === 'server', JSON.stringify(afterA));
record('ISO-A3', 'Backup created', fs.readdirSync(backupA).some((f) => f.includes('1.0.8')), fs.readdirSync(backupA).join(','));

const runtimeB = path.join(tmp, 'runtime-b.json');
writeJson(runtimeB, { role: 'server', databasePort: 5433, setupCompleted: false });
const b = runResolver(['-InstallerVersion', '1.0.0', '-RuntimePath', runtimeB, '-BackupDir', path.join(tmp, 'b')]);
record('ISO-B1', 'Clean runtime returns NONE', b.line === 'NONE', b.line);

const live = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'qms-runtime.json');
const liveProbe = runResolver(['-InstallerVersion', '1.0.0', '-RuntimePath', live, '-BackupDir', path.join(tmp, 'live'), '-ClearStaleRuntimeVersion']);
record('LIVE-01', 'Live resolve is NONE or STALE_CLEARED (not false GENUINE)', liveProbe.line === 'NONE' || liveProbe.line.startsWith('STALE_CLEARED|') || liveProbe.line.startsWith('STALE_DETECTED|'), liveProbe.line);

const hooks = fs.readFileSync(path.join(ROOT, 'installer', 'nsis', 'installer-hooks.nsh'), 'utf8');
record('SRC-01', 'NSIS uses GENUINE gate + resolver', hooks.includes('GENUINE') && hooks.includes('resolve-installed-version.ps1') && hooks.includes('PROJECT_DIR'), '');
record('SRC-02', 'Uninstall clears runtime version', hooks.includes("Remove(''version'')"), '');
record('SRC-03', 'Resolver scans 32/64 HKLM/HKCU', fs.readFileSync(RESOLVER, 'utf8').includes('Registry64') && fs.readFileSync(RESOLVER, 'utf8').includes('Registry32'), '');
record('UP-01', 'Upgrade: abort only when existing > installer', hooks.includes('QmsVersionCompareResult == 1'), '');

const failed = results.filter((r) => !r.ok);
fs.writeFileSync(path.join(ROOT, 'VERSION_GUARD_VERIFY_REPORT.json'), JSON.stringify({ executedAt: new Date().toISOString(), results, failed: failed.length }, null, 2));
console.log(`\nSummary: ${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
