/**
 * Fresh Isolated Environment + Main Server + Dispenser installation workflow.
 *
 * Covers, without elevation and without touching the real C:\ProgramData:
 *  - installation identity resolution (backend/config/qmsInstance.js) and fail-closed pointer handling
 *  - path/service/task names per identity (qmsRuntimePaths.js)
 *  - NSIS mode page, silent modes and uninstaller contracts (installer-hooks.nsh)
 *  - backend launcher argument validation (start-backend-service.bat)
 *  - the REAL install-orchestrator.ps1 run in a sandbox with stub stage scripts:
 *      isolated install never reads/changes the previous installation, picks new ports,
 *      activates the pointer last; upgrade follows the pointer; invalid pointer refuses;
 *      Main Server + Dispenser writes the dispenser preset.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const PS_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const ORCH = path.join(root, 'installer', 'nsis', 'install-orchestrator.ps1');
const ID_RE = /^iso-[0-9]{8}-[0-9a-f]{6,12}$/;

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let passed = 0;
let failed = 0;
function run(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    const msg = String(err && err.message ? err.message : err);
    console.error(`      ${msg.length > 2500 ? '...' + msg.slice(-2500) : msg}`);
  }
}

function freshRequire(rel) {
  const p = require.resolve(path.join(root, rel));
  delete require.cache[p];
  return require(p);
}

function hashTree(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-fresh-isolated-'));

// ---------------------------------------------------------------------------
// 1. Identity resolution
// ---------------------------------------------------------------------------
run('qmsInstance: no pointer -> default identity (C:\\ProgramData\\HitzQMS names unchanged)', () => {
  const pd = path.join(tmpRoot, 'pd-none');
  fs.mkdirSync(pd, { recursive: true });
  const qi = freshRequire('backend/config/qmsInstance.js');
  qi._resetInstanceCacheForTests();
  const r = qi.resolveActiveInstance({ ALLUSERSPROFILE: pd });
  assert.strictEqual(r.isolated, false);
  assert.strictEqual(r.instanceId, 'default');
  const paths = freshRequire('backend/config/qmsRuntimePaths.js');
  const env = { ALLUSERSPROFILE: pd, QMS_UNIVERSAL_PRODUCT: '1' };
  assert.strictEqual(paths.getUniversalProgramDataDir(env), path.join(pd, 'HitzQMS'));
  assert.strictEqual(paths.getUniversalPgServiceName(env), 'HitzQMS-PostgreSQL');
  assert.strictEqual(paths.getUniversalBackendTaskName(env), 'HitzQMS-Backend');
});

run('qmsInstance: valid pointer -> isolated identity with its own dir, service and task', () => {
  const pd = path.join(tmpRoot, 'pd-valid');
  const id = 'iso-20261217-0a1b2c';
  fs.mkdirSync(path.join(pd, 'HitzQMS-Instances', id), { recursive: true });
  fs.writeFileSync(path.join(pd, 'HitzQMS-Instances', 'active-instance.txt'), `${id}\r\n`);
  const qi = freshRequire('backend/config/qmsInstance.js');
  qi._resetInstanceCacheForTests();
  const r = qi.resolveActiveInstance({ ALLUSERSPROFILE: pd });
  assert.strictEqual(r.isolated, true);
  assert.strictEqual(r.valid, true);
  assert.strictEqual(r.instanceId, id);
  const paths = freshRequire('backend/config/qmsRuntimePaths.js');
  const env = { ALLUSERSPROFILE: pd, QMS_UNIVERSAL_PRODUCT: '1' };
  assert.strictEqual(paths.getUniversalProgramDataDir(env), path.join(pd, 'HitzQMS-Instances', id));
  assert.strictEqual(paths.getDefaultUniversalProgramDataDir(env), path.join(pd, 'HitzQMS'));
  assert.strictEqual(paths.getUniversalPgServiceName(env), `HitzQMS-PostgreSQL-${id}`);
  assert.strictEqual(paths.getUniversalBackendTaskName(env), `HitzQMS-Backend-${id}`);
  // QMS_INSTANCE_ID=default pins the default installation even when a pointer exists.
  qi._resetInstanceCacheForTests();
  const pinned = qi.resolveActiveInstance({ ALLUSERSPROFILE: pd, QMS_INSTANCE_ID: 'default' });
  assert.strictEqual(pinned.isolated, false);
  assert.strictEqual(paths.getUniversalProgramDataDir({ ...env, QMS_INSTANCE_ID: 'default' }), path.join(pd, 'HitzQMS'));
});

run('qmsInstance: tampered / invalid pointer and env ids fail closed (never fall back to the old installation)', () => {
  const pd = path.join(tmpRoot, 'pd-invalid');
  fs.mkdirSync(path.join(pd, 'HitzQMS-Instances'), { recursive: true });
  const paths = freshRequire('backend/config/qmsRuntimePaths.js');
  const qi = freshRequire('backend/config/qmsInstance.js');
  for (const bad of ['..\\..\\HitzQMS', 'iso-20261217-ZZZZZZ', 'ISO-20261217-0a1b2c', 'iso-20261217-0a1b2c -PurgeData', '']) {
    fs.writeFileSync(path.join(pd, 'HitzQMS-Instances', 'active-instance.txt'), bad);
    qi._resetInstanceCacheForTests();
    const r = qi.resolveActiveInstance({ ALLUSERSPROFILE: pd });
    if (bad === '') {
      // An empty pointer is not an identity either: still never the default data silently? It is invalid.
      assert.ok(!r.valid || !r.isolated, 'empty pointer must not produce a valid isolated identity');
    } else {
      assert.strictEqual(r.valid, false, `pointer "${bad}" must be invalid`);
    }
    const dir = paths.getUniversalProgramDataDir({ ALLUSERSPROFILE: pd, QMS_UNIVERSAL_PRODUCT: '1' });
    assert.notStrictEqual(dir, path.join(pd, 'HitzQMS'), `pointer "${bad}" must not resolve to the previous installation`);
  }
  qi._resetInstanceCacheForTests();
  const envBad = qi.resolveActiveInstance({ ALLUSERSPROFILE: pd, QMS_INSTANCE_ID: '..\\x' });
  assert.strictEqual(envBad.valid, false);
  for (const ok of ['iso-20261217-abcdef', 'iso-20261217-abcdef012345']) assert.ok(qi.isValidInstanceId(ok), ok);
  for (const no of ['iso-20261217-abcde', 'iso-20261217-abcdef0123456', 'iso-2026121-abcdef', 'default', 'iso-20261217-abcdeg']) {
    assert.ok(!qi.isValidInstanceId(no), no);
  }
});

run('Electron profile per isolated instance (no reuse of the previous app profile)', () => {
  const qi = freshRequire('backend/config/qmsInstance.js');
  const pd = path.join(tmpRoot, 'pd-valid');
  const appData = path.join(tmpRoot, 'appdata');
  qi._resetInstanceCacheForTests();
  const prev = { ALLUSERSPROFILE: process.env.ALLUSERSPROFILE, QMS_INSTANCE_ID: process.env.QMS_INSTANCE_ID };
  process.env.ALLUSERSPROFILE = pd;
  delete process.env.QMS_INSTANCE_ID;
  try {
    assert.strictEqual(qi.getInstanceUserDataDir(appData), path.join(appData, 'HitzQMS-Instances', 'iso-20261217-0a1b2c'));
  } finally {
    if (prev.ALLUSERSPROFILE === undefined) delete process.env.ALLUSERSPROFILE; else process.env.ALLUSERSPROFILE = prev.ALLUSERSPROFILE;
    if (prev.QMS_INSTANCE_ID !== undefined) process.env.QMS_INSTANCE_ID = prev.QMS_INSTANCE_ID;
    qi._resetInstanceCacheForTests();
  }
});

// ---------------------------------------------------------------------------
// 2. Static contracts
// ---------------------------------------------------------------------------
run('NSIS: Main Server + Dispenser, Fresh Isolated Environment, Upgrade and Workstation are separate options', () => {
  const nsh = read('installer/nsis/installer-hooks.nsh');
  for (const s of [
    'Main Server + Dispenser on this tablet',
    'Fresh Isolated Environment (new database, credentials and services)',
    'Upgrade Existing Main Server',
    'Install Workstation',
    'Main Server + Local Workstation',
    'Repair Existing Installation',
    'StrCpy $QmsInstallAction "isolated_server"',
    'StrCpy $QmsDeviceRole "dispenser"',
    '-DeviceRole "$QmsDeviceRole"',
    '-LogRootDir "$QmsLogDir"',
    '${ElseIf} $R1 == "dispenser"',
    '${ElseIf} $R1 == "isolated"',
    'HitzQMS-Instances\\active-instance.txt',
  ]) assert.ok(nsh.includes(s), `missing: ${s}`);
  // Silent installs never pick the isolated/dispenser mode by default.
  const silent = nsh.slice(nsh.indexOf('Function QmsResolveSilentMode'), nsh.indexOf('Function QmsShowInstallMode'));
  const defBlock = silent.slice(silent.indexOf('${If} $R1 == ""'), silent.indexOf('${ElseIf} $R1 == "upgrade"'));
  assert.ok(!/isolated_server|"dispenser"/.test(defBlock), 'default silent block must not choose isolated/dispenser');
  // Fresh Isolated Environment never deletes anything.
  assert.ok(!/RMDir[^\r\n]*pgdata/i.test(nsh));
  assert.ok(!/Delete[^\r\n]*credentials\.json/i.test(nsh));
  assert.ok(!/PurgeData/.test(nsh), 'uninstaller must never pass -PurgeData');
});

run('NSIS: pointer ids are validated character-by-character (case-sensitive) before use in command lines', () => {
  const nsh = read('installer/nsis/installer-hooks.nsh');
  assert.ok(nsh.includes('!macro QmsValidateInstanceId'));
  assert.ok(nsh.includes('${If} $R8 S== "iso-"'));
  assert.ok(nsh.includes('${IfNot} $R8 S== "a"'));
  const un = nsh.slice(nsh.indexOf('!macro customUnInstall'));
  assert.ok(un.indexOf('QmsValidateInstanceId') < un.indexOf('uninstall-backend-service.ps1'));
  assert.ok(un.includes('-InstanceId "$R4"'));
  assert.ok(un.includes('no HitzQMS service or database was touched'));
});

run('Orchestrator: isolated identity, port ranges, pointer activated last, ACL hardening', () => {
  const o = read('installer/nsis/install-orchestrator.ps1');
  assert.ok(o.includes("'isolated_server'"));
  assert.ok(o.includes('$script:HttpPortRange = @(5220, 5299)'));
  assert.ok(o.includes('$script:DbPortRange = @(5450, 5499)'));
  assert.ok(o.indexOf("Stage 13: Activate Fresh Isolated Environment") > o.indexOf('Stage 12: Independent Remote Updater Service'));
  assert.ok(o.includes('/setowner "*S-1-5-32-544"'));
  assert.ok(o.includes('Previous installations were not read for credentials and were not modified.'));
});

run('Updater service: an isolated instance pins its own data folder, updater root and PostgreSQL service', () => {
  const o = read('installer/nsis/install-orchestrator.ps1');
  assert.ok(o.includes("'-PgServiceName',$script:UniversalPgService"));
  const u = read('installer/updater/install-updater-service.ps1');
  assert.ok(u.includes('--Updater:QmsProgramDataDirectory='));
  assert.ok(u.includes('--Updater:UpdaterRootDirectory='));
  assert.ok(u.includes('--Updater:PostgreSqlServiceName='));
  assert.ok(u.includes("$PgServiceName -notmatch '^[A-Za-z0-9._-]+$'"));
  // The default installation keeps its unchanged service registration.
  assert.ok(u.includes("($PgServiceName -ne 'HitzQMS-PostgreSQL')"));
  const prog = read('updater/src/HitzQMS.Updater.Service/Program.cs');
  assert.ok(prog.includes('Host.CreateApplicationBuilder(args)'), 'command-line configuration must reach UpdaterOptions');
});

run('Backend service: firewall rules for an instance never match the default "HitzQMS Backend*" wildcard', () => {
  const b = read('installer/backend/install-backend-service.ps1');
  assert.ok(b.includes('"HitzQMS-Isolated $InstanceId Backend"'));
  assert.ok(b.includes('"HitzQMS-Isolated $InstanceId LAN Discovery"'));
  const u = read('installer/backend/uninstall-backend-service.ps1');
  assert.ok(u.includes('HitzQMS-Isolated $InstanceId Backend*'));
  const wildcard = /^HitzQMS Backend.*$/;
  assert.ok(!wildcard.test('HitzQMS-Isolated iso-20261217-abcdef Backend (Port 5220)'));
});

run('main.js: packaged app ignores inherited QMS_INSTANCE_ID, uses per-instance profile, verifies installationId and presets the Dispenser', () => {
  const m = read('main.js');
  assert.ok(m.includes('delete process.env.QMS_INSTANCE_ID'));
  assert.ok(m.includes('getInstanceUserDataDir('));
  assert.ok(m.includes("'wrong_installation'"));
  assert.ok(m.includes('usePresetLocalRole'));
  const s = read('backend/server.js');
  assert.ok(s.includes('installationId: qmsInstallationId'));
  const p = read('backend/config/localPgPool.js');
  assert.ok(p.includes("status: 'IDENTITY_MISMATCH'"));
  assert.ok(p.includes('qms_installation_identity'));
  const pg = read('installer/postgresql/install-pg.ps1');
  assert.ok(pg.includes('Stage 11: Installation Identity Marker'));
});

// ---------------------------------------------------------------------------
// 3. Backend launcher argument validation (real cmd.exe)
// ---------------------------------------------------------------------------
run('start-backend-service.bat: rejects malformed instance ids (exit 2) and instances without credentials (exit 3)', () => {
  if (process.platform !== 'win32') return;
  const pd = path.join(tmpRoot, 'pd-bat');
  fs.mkdirSync(pd, { recursive: true });
  const bat = path.join(root, 'installer', 'backend', 'start-backend-service.bat');
  const env = { ...process.env, ALLUSERSPROFILE: pd };
  const runBat = (arg) => spawnSync('cmd.exe', ['/d', '/c', `"${bat}" ${arg}`], { env, encoding: 'utf8', windowsHide: true, timeout: 60000, windowsVerbatimArguments: true });
  for (const bad of ['iso-2026-abc', 'ISO-20261217-abcdef', '..\\..\\HitzQMS', 'iso-20261217-abcdeg']) {
    const r = runBat(bad);
    assert.strictEqual(r.status, 2, `arg ${bad}: expected exit 2, got ${r.status} ${r.stdout} ${r.stderr}`);
  }
  const r3 = runBat('iso-20261217-abcdef');
  assert.strictEqual(r3.status, 3, `missing credentials: expected exit 3, got ${r3.status}`);
  const log = fs.readFileSync(path.join(pd, 'HitzQMS-Instances', 'backend-launch-errors.log'), 'utf8');
  assert.ok(log.includes('invalid HitzQMS instance id'));
  assert.ok(!fs.existsSync(path.join(pd, 'HitzQMS')), 'launcher must not create the default installation folder for an instance');
});

// ---------------------------------------------------------------------------
// 4. Real orchestrator in a sandbox with stub stage scripts
// ---------------------------------------------------------------------------
function makeStubInstall(dir) {
  const pgStub = path.join(dir, 'resources', 'installer', 'postgresql', 'install-pg.ps1');
  const beStub = path.join(dir, 'resources', 'installer', 'backend', 'install-backend-service.ps1');
  const bkStub = path.join(dir, 'resources', 'installer', 'postgresql', 'backup-before-upgrade.ps1');
  for (const f of [pgStub, beStub, bkStub]) fs.mkdirSync(path.dirname(f), { recursive: true });
  // install-pg stub: records its arguments, creates pgdata + credentials for the given paths only.
  fs.writeFileSync(pgStub, [
    'param([string]$PgBinDir,[string]$MigrationsDir,[string]$InstallerVersion,[string]$BackendUser,[string]$DataDir,[int]$Port,',
    '      [int]$PortRangeStart,[int]$PortRangeEnd,[string]$ServiceName,[string]$BackendTaskName,[string]$CredentialsPath,',
    '      [string]$RuntimeConfigPath,[string]$LogPath,[string]$InstanceId)',
    '$o = [ordered]@{ DataDir=$DataDir; Port=$Port; PortRangeStart=$PortRangeStart; PortRangeEnd=$PortRangeEnd; ServiceName=$ServiceName;',
    '  BackendTaskName=$BackendTaskName; CredentialsPath=$CredentialsPath; RuntimeConfigPath=$RuntimeConfigPath; InstanceId=$InstanceId }',
    'Add-Content -LiteralPath $env:QMS_STUB_LOG -Value ("PG " + ($o | ConvertTo-Json -Compress))',
    'New-Item -ItemType Directory -Force -Path $DataDir | Out-Null',
    "Set-Content -LiteralPath (Join-Path $DataDir 'PG_VERSION') -Value '15'",
    "$pw = [Convert]::ToBase64String((1..24 | ForEach-Object { Get-Random -Maximum 256 }) -as [byte[]])",
    "@{ host='127.0.0.1'; port=$Port; database='hospital_qms'; user='qms_app'; password=$pw } | ConvertTo-Json | Set-Content -LiteralPath $CredentialsPath",
    '$rt = Get-Content -Raw -LiteralPath $RuntimeConfigPath -ErrorAction SilentlyContinue | ConvertFrom-Json',
    "if (-not $rt) { $rt = [pscustomobject]@{} }",
    "$rt | Add-Member -NotePropertyName databasePort -NotePropertyValue $Port -Force",
    '$rt | ConvertTo-Json | Set-Content -LiteralPath $RuntimeConfigPath',
    'exit 0',
  ].join('\r\n'));
  fs.writeFileSync(beStub, [
    'param([string]$InstallDir,[string]$TaskName,[string]$ServiceName,[int]$HttpPort,[int]$HttpPortRangeStart,[int]$HttpPortRangeEnd,',
    '      [string]$InstanceId,[string]$RuntimeConfigPath,[string]$LogPath)',
    '$o = [ordered]@{ TaskName=$TaskName; ServiceName=$ServiceName; HttpPort=$HttpPort; HttpPortRangeStart=$HttpPortRangeStart;',
    '  HttpPortRangeEnd=$HttpPortRangeEnd; InstanceId=$InstanceId; RuntimeConfigPath=$RuntimeConfigPath }',
    'Add-Content -LiteralPath $env:QMS_STUB_LOG -Value ("BE " + ($o | ConvertTo-Json -Compress))',
    '$rt = Get-Content -Raw -LiteralPath $RuntimeConfigPath | ConvertFrom-Json',
    "$rt | Add-Member -NotePropertyName serverPort -NotePropertyValue $HttpPort -Force",
    "$rt | Add-Member -NotePropertyName lanUrl -NotePropertyValue (\"http://192.0.2.10:\" + $HttpPort) -Force",
    '$rt | ConvertTo-Json | Set-Content -LiteralPath $RuntimeConfigPath',
    'exit 0',
  ].join('\r\n'));
  fs.writeFileSync(bkStub, "Add-Content -LiteralPath $env:QMS_STUB_LOG -Value 'BACKUP'\r\nexit 1\r\n");
}

function runOrch(sb, args) {
  fs.writeFileSync(sb.stubLog, '');
  const r = spawnSync(PS_EXE, ['-ExecutionPolicy', 'Bypass', '-NoProfile', '-NonInteractive', '-File', ORCH,
    '-InstallDir', sb.installDir, '-ProgramDataDir', sb.defaultDir, '-InstancesRootDir', sb.instancesRoot,
    '-LogRootDir', sb.logDir, '-PgBinDir', path.join(sb.installDir, 'no-pg-bin'), '-InstallerVersion', '9.9.9-test', ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 180000,
    env: { ...process.env, QMS_TEST_MODE: '1', QMS_TEST_SKIP_DISK_CHECK: '1', QMS_STUB_LOG: sb.stubLog },
  });
  const calls = fs.readFileSync(sb.stubLog, 'utf8').split(/\r?\n/).filter(Boolean);
  const pg = calls.filter((l) => l.startsWith('PG ')).map((l) => JSON.parse(l.slice(3)));
  const be = calls.filter((l) => l.startsWith('BE ')).map((l) => JSON.parse(l.slice(3)));
  return { status: r.status, out: (r.stdout || '') + (r.stderr || ''), pg, be, calls };
}

if (process.platform === 'win32') {
  const sb = {
    installDir: path.join(tmpRoot, 'app'),
    defaultDir: path.join(tmpRoot, 'ProgramData', 'HitzQMS'),
    instancesRoot: path.join(tmpRoot, 'ProgramData', 'HitzQMS-Instances'),
    logDir: path.join(tmpRoot, 'ProgramData', 'HitzQMS-Instances', 'InstallerLogs'),
    stubLog: path.join(tmpRoot, 'stub-calls.log'),
  };
  makeStubInstall(sb.installDir);
  // Previous installation (must never be read for credentials, changed or deleted).
  fs.mkdirSync(path.join(sb.defaultDir, 'pgdata'), { recursive: true });
  fs.writeFileSync(path.join(sb.defaultDir, 'pgdata', 'PG_VERSION'), '15\n');
  fs.writeFileSync(path.join(sb.defaultDir, 'credentials.json'), JSON.stringify({ host: '127.0.0.1', port: 5450, database: 'hospital_qms', user: 'qms_app', password: 'OLD-INSTALLATION-SECRET' }));
  fs.writeFileSync(path.join(sb.defaultDir, 'qms-runtime.json'), JSON.stringify({ role: 'server', installationMode: 'server', serverPort: 5220, databasePort: 5451, version: '2.0.1' }));
  fs.writeFileSync(path.join(sb.defaultDir, 'installation-mode.txt'), 'server\r\n');
  const before = hashTree(sb.defaultDir);
  let firstId = null;
  let firstPorts = null;

  run('Orchestrator sandbox: Fresh Isolated Environment + Dispenser creates a new identity and leaves the previous installation byte-identical', () => {
    const r = runOrch(sb, ['-InstallAction', 'isolated_server', '-InstallRole', 'server', '-LocalWorkstation', '1', '-DeviceRole', 'dispenser']);
    assert.strictEqual(r.status, 0, `orchestrator exit ${r.status}\n${r.out.slice(-3000)}`);
    const pointer = fs.readFileSync(path.join(sb.instancesRoot, 'active-instance.txt'), 'utf8').trim();
    assert.ok(ID_RE.test(pointer), `pointer id ${pointer}`);
    firstId = pointer;
    const instDir = path.join(sb.instancesRoot, pointer);
    assert.strictEqual(r.pg.length, 1);
    const pg = r.pg[0];
    assert.strictEqual(pg.InstanceId, pointer);
    assert.strictEqual(pg.ServiceName, `HitzQMS-PostgreSQL-${pointer}`);
    assert.strictEqual(pg.BackendTaskName, `HitzQMS-Backend-${pointer}`);
    assert.strictEqual(pg.DataDir, path.join(instDir, 'pgdata'));
    assert.strictEqual(pg.CredentialsPath, path.join(instDir, 'credentials.json'));
    assert.deepStrictEqual([pg.PortRangeStart, pg.PortRangeEnd], [5450, 5499]);
    assert.ok(pg.Port >= 5450 && pg.Port <= 5499 && pg.Port !== 5450 && pg.Port !== 5451, `db port ${pg.Port} must skip ports recorded by the previous installation`);
    const be = r.be[0];
    assert.strictEqual(be.TaskName, `HitzQMS-Backend-${pointer}`);
    assert.strictEqual(be.ServiceName, `HitzQMS-PostgreSQL-${pointer}`);
    assert.strictEqual(be.InstanceId, pointer);
    assert.deepStrictEqual([be.HttpPortRangeStart, be.HttpPortRangeEnd], [5220, 5299]);
    assert.ok(be.HttpPort >= 5221 && be.HttpPort <= 5299, `http port ${be.HttpPort} must skip 5220 used by the previous installation`);
    firstPorts = [pg.Port, be.HttpPort];
    const rt = JSON.parse(fs.readFileSync(path.join(instDir, 'qms-runtime.json'), 'utf8').replace(/^\uFEFF/, ''));
    assert.strictEqual(rt.installationId, pointer);
    assert.strictEqual(rt.localWorkstationEnabled, true);
    assert.strictEqual(rt.deviceRole, 'dispenser');
    assert.strictEqual(rt.installationMode, 'server');
    const ident = JSON.parse(fs.readFileSync(path.join(instDir, 'instance.json'), 'utf8'));
    assert.strictEqual(ident.previousInstallationsPreserved, true);
    const creds = JSON.parse(fs.readFileSync(path.join(instDir, 'credentials.json'), 'utf8').replace(/^\uFEFF/, ''));
    assert.notStrictEqual(creds.password, 'OLD-INSTALLATION-SECRET');
    assert.ok(!r.calls.includes('BACKUP'), 'a fresh isolated install has no database to back up');
    assert.deepStrictEqual(hashTree(sb.defaultDir), before, 'previous installation files must be unchanged');
    const summary = fs.readFileSync(path.join(sb.logDir, 'last-install-summary.txt'), 'utf8');
    assert.ok(summary.includes(`Fresh Isolated Environment ${pointer}`));
    assert.ok(summary.includes('Counters and waiting displays connect to: http://192.0.2.10:'));
    assert.ok(summary.includes('This PC: Main Server + dispenser'));
    assert.ok(!fs.existsSync(path.join(sb.defaultDir, 'InstallerLogs')), 'no logs written into the previous installation');
  });

  run('Orchestrator sandbox: a second Fresh Isolated Environment gets another id and keeps away from the first one\'s ports', () => {
    const r = runOrch(sb, ['-InstallAction', 'isolated_server', '-InstallRole', 'server', '-LocalWorkstation', '0']);
    assert.strictEqual(r.status, 0, r.out.slice(-2000));
    const pointer = fs.readFileSync(path.join(sb.instancesRoot, 'active-instance.txt'), 'utf8').trim();
    assert.ok(ID_RE.test(pointer) && pointer !== firstId);
    assert.ok(!firstPorts.includes(r.pg[0].Port) && !firstPorts.includes(r.be[0].HttpPort), 'ports of the first instance are reserved');
    assert.ok(fs.existsSync(path.join(sb.instancesRoot, firstId, 'credentials.json')), 'first instance data preserved');
    fs.writeFileSync(path.join(sb.instancesRoot, 'active-instance.txt'), `${firstId}\r\n`);
  });

  run('Orchestrator sandbox: Upgrade follows the active instance pointer and never the previous default installation', () => {
    const r = runOrch(sb, ['-InstallAction', 'upgrade_server', '-InstallRole', 'server', '-LocalWorkstation', '0', '-AllowUnverifiedBackup']);
    assert.strictEqual(r.status, 0, r.out.slice(-2000));
    assert.strictEqual(r.pg[0].InstanceId, firstId);
    assert.strictEqual(r.pg[0].DataDir, path.join(sb.instancesRoot, firstId, 'pgdata'));
    assert.strictEqual(r.pg[0].ServiceName, `HitzQMS-PostgreSQL-${firstId}`);
    assert.deepStrictEqual(hashTree(sb.defaultDir), before);
  });

  run('Orchestrator sandbox: an invalid pointer refuses (exit 30) without touching any installation', () => {
    fs.writeFileSync(path.join(sb.instancesRoot, 'active-instance.txt'), 'iso-20261217-ffffff\r\n'); // no such directory
    const r = runOrch(sb, ['-InstallAction', 'upgrade_server', '-InstallRole', 'server', '-LocalWorkstation', '0', '-AllowUnverifiedBackup']);
    assert.strictEqual(r.status, 30, r.out.slice(-2000));
    assert.strictEqual(r.pg.length, 0);
    assert.ok(r.out.includes('will not guess another installation'));
    assert.deepStrictEqual(hashTree(sb.defaultDir), before);
    fs.writeFileSync(path.join(sb.instancesRoot, 'active-instance.txt'), `${firstId}\r\n`);
  });

  run('Orchestrator sandbox: DeviceRole requires LocalWorkstation=1 and isolated requires the server role', () => {
    assert.strictEqual(runOrch(sb, ['-InstallAction', 'upgrade_server', '-InstallRole', 'server', '-LocalWorkstation', '0', '-DeviceRole', 'dispenser']).status, 30);
    assert.strictEqual(runOrch(sb, ['-InstallAction', 'isolated_server', '-InstallRole', 'client', '-LocalWorkstation', '0']).status, 30);
    assert.strictEqual(runOrch(sb, ['-InstallAction', 'upgrade_server', '-InstallRole', 'server', '-LocalWorkstation', '1', '-DeviceRole', 'kiosk; rm']).status, 30);
  });

  run('Orchestrator sandbox: Main Server + Dispenser on a fresh PC (default identity) presets the Dispenser', () => {
    const sb2 = {
      installDir: sb.installDir,
      defaultDir: path.join(tmpRoot, 'ProgramData2', 'HitzQMS'),
      instancesRoot: path.join(tmpRoot, 'ProgramData2', 'HitzQMS-Instances'),
      logDir: path.join(tmpRoot, 'ProgramData2', 'HitzQMS', 'InstallerLogs'),
      stubLog: sb.stubLog,
    };
    const r = runOrch(sb2, ['-InstallAction', 'fresh_server', '-InstallRole', 'server', '-LocalWorkstation', '1', '-DeviceRole', 'dispenser']);
    assert.strictEqual(r.status, 0, r.out.slice(-2000));
    assert.strictEqual(r.pg[0].ServiceName, 'HitzQMS-PostgreSQL');
    assert.strictEqual(r.pg[0].InstanceId, '');
    assert.deepStrictEqual([r.pg[0].PortRangeStart, r.pg[0].PortRangeEnd], [5435, 5445]);
    assert.strictEqual(r.be[0].TaskName, 'HitzQMS-Backend');
    assert.deepStrictEqual([r.be[0].HttpPortRangeStart, r.be[0].HttpPortRangeEnd], [5200, 5215]);
    const rt = JSON.parse(fs.readFileSync(path.join(sb2.defaultDir, 'qms-runtime.json'), 'utf8').replace(/^\uFEFF/, ''));
    assert.strictEqual(rt.deviceRole, 'dispenser');
    assert.strictEqual(rt.localWorkstationEnabled, true);
    assert.ok(!fs.existsSync(path.join(sb2.instancesRoot, 'active-instance.txt')), 'non-isolated installs never write the pointer');
  });
}

// Regression (real installer failure, Stage 9 exit 21): an unescaped ")" in an echo inside an
// "if ( ... )" block made cmd.exe abort the launcher with "at was unexpected at this time" (exit 255)
// before it logged anything, so the backend never started. Runs the real launcher end to end.
if (process.platform === 'win32') {
  run('start-backend-service.bat parses and reaches the backend start loop (default and isolated)', () => {
    const fake = path.join(tmpRoot, 'fake-install');
    const backendDir = path.join(fake, 'resources', 'installer', 'backend');
    fs.mkdirSync(path.join(fake, 'resources', 'app', 'backend', 'node_modules', 'express'), { recursive: true });
    fs.mkdirSync(backendDir, { recursive: true });
    fs.copyFileSync(path.join(root, 'installer', 'backend', 'start-backend-service.bat'), path.join(backendDir, 'start-backend-service.bat'));
    fs.writeFileSync(path.join(backendDir, 'qms-endpoint.ps1'), 'exit 0\r\n');
    // Stand-in for Hospital-QMS.exe that exits immediately.
    fs.copyFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe'), path.join(fake, 'Hospital-QMS.exe'));
    for (const f of ['v8_context_snapshot.bin', 'snapshot_blob.bin', 'resources/app/backend/server.js']) fs.writeFileSync(path.join(fake, f), '');
    fs.writeFileSync(path.join(fake, 'resources', 'app', 'backend', 'node_modules', 'express', 'package.json'), '{}');
    const pd = path.join(fake, 'pd');
    const au = path.join(fake, 'au');
    const isoDir = path.join(au, 'HitzQMS-Instances', 'iso-20261217-abcdef');
    fs.mkdirSync(pd); fs.mkdirSync(isoDir, { recursive: true });
    fs.writeFileSync(path.join(isoDir, 'credentials.json'), '{}');
    const bat = path.join(backendDir, 'start-backend-service.bat');
    const script = [
      `$bat = '${bat.replace(/'/g, "''")}'`,
      `$runs = @(@{ a = ('/c "' + $bat + '"'); env = @{ QMS_PROGRAMDATA_DIR = '${pd.replace(/'/g, "''")}' } },`,
      `          @{ a = ('/c ""' + $bat + '" iso-20261217-abcdef"'); env = @{ ALLUSERSPROFILE = '${au.replace(/'/g, "''")}' } })`,
      'foreach ($r in $runs) {',
      '  foreach ($k in $r.env.Keys) { Set-Item -Path ("env:" + $k) -Value $r.env[$k] }',
      `  $p = Start-Process cmd.exe -ArgumentList $r.a -WorkingDirectory '${fake.replace(/'/g, "''")}' -PassThru -WindowStyle Hidden`,
      '  Start-Sleep -Seconds 6',
      '  if ($p.HasExited) { "EXITED " + $p.ExitCode } else { "LOOPING"; Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq $p.Id } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Stop-Process -Id $p.Id -Force }',
      '  foreach ($k in $r.env.Keys) { Remove-Item -Path ("env:" + $k) }',
      '}'
    ].join('\n');
    const r = spawnSync(PS_EXE, ['-NoProfile', '-Command', script], { encoding: 'utf8', timeout: 60000 });
    const lines = r.stdout.trim().split(/\r?\n/);
    assert.deepStrictEqual(lines, ['LOOPING', 'LOOPING'], `launcher must keep running its start loop, got: ${r.stdout}${r.stderr}`);
    const defLog = fs.readFileSync(path.join(pd, 'backend-service.log'), 'utf8');
    assert.match(defLog, /Ensuring HitzQMS PostgreSQL service HitzQMS-PostgreSQL at /);
    assert.match(defLog, /Starting HitzQMS backend on port 5200/);
    const isoLog = fs.readFileSync(path.join(isoDir, 'backend-service.log'), 'utf8');
    assert.match(isoLog, /Ensuring HitzQMS PostgreSQL service HitzQMS-PostgreSQL-iso-20261217-abcdef at /);
    assert.match(isoLog, /Starting HitzQMS backend/);
  });
}

// Regression (real installer failure, Stage 5 exit 15): under the locked-down HitzQMS-Instances
// root a new pgdata folder only inherits read access for Users, and initdb drops Administrator
// rights, so it failed with "could not change permissions of directory ... Permission denied".
run('install-pg.ps1 grants the installing account access to a new pgdata before initdb', () => {
  const pg = read('installer/postgresql/install-pg.ps1');
  const grantAt = pg.indexOf('/grant "*${installerSid}:(OI)(CI)F"');
  const initdbAt = pg.indexOf('Running initdb.exe with UTF-8 encoding');
  assert.ok(grantAt > 0 && initdbAt > grantAt, 'grant must come before initdb');
});

{
  const binDir = path.join(root, 'installer', 'postgresql', 'pgsql', 'bin');
  const initdb = path.join(binDir, 'initdb.exe');
  if (process.platform === 'win32' && fs.existsSync(initdb)) {
    run('initdb under the locked-down instances root fails without the grant and succeeds with it (real initdb)', () => {
      const sid = spawnSync(PS_EXE, ['-NoProfile', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { encoding: 'utf8' }).stdout.trim();
      assert.ok(/^S-1-5-/.test(sid));
      const lockedRoot = path.join(tmpRoot, 'locked-instances-root');
      fs.mkdirSync(lockedRoot);
      // Same ACL the orchestrator applies (plus a non-inherited grant so this non-admin test can create pgdata).
      let r = spawnSync('icacls.exe', [lockedRoot, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)(F)', '*S-1-5-32-544:(OI)(CI)(F)', '*S-1-5-32-545:(OI)(CI)(RX)', `*${sid}:(F)`, '/Q'], { encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      const initArgs = (dir) => ['-D', dir, '-U', 'postgres', '-E', 'UTF8', '-A', 'trust'];

      const before = path.join(lockedRoot, 'pgdata-before');
      fs.mkdirSync(before);
      r = spawnSync(initdb, initArgs(before), { encoding: 'utf8', timeout: 180000 });
      assert.notStrictEqual(r.status, 0, 'expected the original failure to reproduce');
      assert.match(r.stdout + r.stderr, /could not change permissions|Permission denied/i);

      const after = path.join(lockedRoot, 'pgdata-after');
      fs.mkdirSync(after);
      r = spawnSync('icacls.exe', [after, '/grant', `*${sid}:(OI)(CI)F`, '/C', '/Q'], { encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      r = spawnSync(initdb, initArgs(after), { encoding: 'utf8', timeout: 180000 });
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.ok(fs.existsSync(path.join(after, 'PG_VERSION')));
    });
  }
}

try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
console.log('');
console.log(`Fresh isolated installation tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
