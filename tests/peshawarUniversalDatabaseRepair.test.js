/**
 * Static + safe live checks for HitzQMS Universal Database Repair tooling.
 * Does NOT delete/modify C:\ProgramData\HospitalQMS pgdata or credentials.
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const batRel = 'scripts/client-tools/HitzQMS_Database_Repair.bat';
const ps1Rel = 'scripts/client-tools/HitzQMS_Database_Repair.ps1';
const rootBatRel = 'HitzQMS_Database_Repair.bat';

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

function test(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}`);
    console.error(`      ${err.message}`);
    return false;
  }
}

let passed = 0;
let failed = 0;
function run(name, fn) {
  if (test(name, fn)) passed += 1;
  else failed += 1;
}

run('Deliverable files exist', () => {
  assert.ok(fs.existsSync(path.join(root, batRel)), batRel);
  assert.ok(fs.existsSync(path.join(root, ps1Rel)), ps1Rel);
  assert.ok(fs.existsSync(path.join(root, rootBatRel)), rootBatRel);
});

run('BAT menu exposes required technician options 1-10 + Auto', () => {
  const bat = read(batRel);
  assert.ok(bat.includes('HITZQMS UNIVERSAL DATABASE REPAIR'));
  assert.ok(bat.includes('Automatically Detect QMS Installation'));
  assert.ok(bat.includes('Check Installation Mode and Device Role'));
  assert.ok(bat.includes('Diagnose PostgreSQL'));
  assert.ok(bat.includes('Repair Main Server Database Connection'));
  assert.ok(bat.includes('Check Remote Main Server Connection'));
  assert.ok(bat.includes('Verify Database and Express Health'));
  assert.ok(bat.includes('Check Socket.IO'));
  assert.ok(bat.includes('Repair Detected Configuration'));
  assert.ok(bat.includes('Generate Diagnostic Report'));
  assert.ok(bat.includes('Auto Repair'));
  assert.ok(bat.includes('ACTION=Detect'));
  assert.ok(bat.includes('ACTION=RepairMainServerDb'));
  assert.ok(bat.includes('ACTION=AutoRepair'));
});

run('PS1 classifies main_server / combined / client', () => {
  const ps1 = read(ps1Rel);
  assert.ok(ps1.includes("kind = 'main_server'"));
  assert.ok(ps1.includes("kind = 'combined'"));
  assert.ok(ps1.includes("kind = 'client'"));
  assert.ok(ps1.includes('localWorkstationEnabled'));
});

run('PS1 refuses destructive PostgreSQL operations', () => {
  const ps1 = read(ps1Rel);
  // Allow prose that refuses initdb; forbid actual executable invocation patterns.
  assert.ok(!/&\s*[^\n]*initdb(\.exe)?\b/i.test(ps1), 'must not invoke initdb.exe');
  assert.ok(!/Start-Process[^\n]*initdb/i.test(ps1), 'must not Start-Process initdb');
  assert.ok(ps1.match(/initdb/gi), 'should document that initdb is forbidden');
  assert.ok(!/Remove-Item[\s\S]{0,120}pgdata/i.test(ps1), 'must not delete pgdata');
  assert.ok(!/DROP\s+DATABASE/i.test(ps1));
  assert.ok(!/TRUNCATE\s+/i.test(ps1));
  assert.ok(ps1.includes('never') || ps1.includes('Never') || ps1.includes('will never'));
  assert.ok(ps1.includes('[REDACTED]') || ps1.includes('Redact-Secrets'));
});

run('Client path forbids local PostgreSQL install/start intent', () => {
  const ps1 = read(ps1Rel);
  assert.ok(ps1.includes('will not install or start local PostgreSQL'));
  assert.ok(ps1.includes("Kind -eq 'client'"));
  assert.ok(ps1.includes('Assert-ServerCapable'));
});

run('Main Server repair starts existing service and verifies SELECT 1 + health', () => {
  const ps1 = read(ps1Rel);
  assert.ok(ps1.includes('HospitalQMS-PostgreSQL'));
  assert.ok(ps1.includes('Start-QmsPostgresService'));
  assert.ok(ps1.includes('Invoke-PsqlSelect1'));
  assert.ok(ps1.includes('SELECT 1'));
  assert.ok(ps1.includes('schema_migrations'));
  assert.ok(ps1.includes('/api/health'));
  assert.ok(ps1.includes('Test-SocketIoPolling'));
  assert.ok(ps1.includes('Remove-Item Env:PGPASSWORD'));
});

run('Diagnostics land under LocalAppData\\HitzQMS\\Diagnostics', () => {
  const ps1 = read(ps1Rel);
  assert.ok(ps1.includes("HitzQMS\\Diagnostics") || ps1.includes('HitzQMS\\Diagnostics'));
  assert.ok(ps1.includes('HitzQMS-Database-Repair-'));
  assert.ok(ps1.includes('Backup-FileSafe'));
});

run('Port is resolved from runtime/credentials/service — not hard-coded only', () => {
  const ps1 = read(ps1Rel);
  assert.ok(ps1.includes('Resolve-ConfiguredDatabasePort'));
  assert.ok(ps1.includes('databasePort'));
  assert.ok(ps1.includes('Get-PortFromServiceCommandLine'));
  // Default fallback 5433 is allowed, but resolution function must exist
  assert.ok(ps1.includes('return 5433'));
});

run('Config repair preserves device identity fields', () => {
  const ps1 = read(ps1Rel);
  assert.ok(ps1.includes('deviceRole'));
  assert.ok(ps1.includes('identity/role preserved') || ps1.includes('deviceToken'));
  assert.ok(ps1.includes('Refusing to set loopback on a client PC'));
});

run('Supabase sync is not enabled by repair tool', () => {
  const ps1 = read(ps1Rel);
  assert.ok(!/supabase.*(enable|true)/i.test(ps1) || ps1.includes('Supabase not enabled'));
  assert.ok(ps1.includes('Supabase not enabled') || /never enables Supabase/i.test(ps1));
});

run('Root launcher delegates to scripts/client-tools engine', () => {
  const bat = read(rootBatRel);
  assert.ok(bat.includes('scripts\\client-tools\\HitzQMS_Database_Repair.bat'));
});

// Safe live PowerShell syntax + Detect (read-only classification)
run('PowerShell engine parses and Detect action runs without throwing', () => {
  const ps1 = path.join(root, ps1Rel);
  const out = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      ps1,
      '-Action',
      'Detect',
      '-NonInteractive',
    ],
    {
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
    }
  );
  assert.ok(/Classification:/i.test(out) || /Install path:/i.test(out) || /\[OK\]/i.test(out), out.slice(0, 500));
});

run('DiagnosePostgres action is safe on this host', () => {
  const ps1 = path.join(root, ps1Rel);
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Action', 'DiagnosePostgres', '-NonInteractive'],
    { encoding: 'utf8', timeout: 120000, windowsHide: true }
  );
  assert.ok(/Diagnose PostgreSQL/i.test(out), out.slice(0, 400));
});

console.log('');
console.log(`Results: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
