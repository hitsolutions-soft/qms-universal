/**
 * Non-destructive tests for centralized FFmpeg/FFprobe resolution,
 * public tools-status shape, installer payload, and workstation repair utility.
 * Does not touch live databases or ProgramData HospitalQMS pgdata.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const toolsDir = path.join(root, 'installer', 'video-tools');
const runtimeTools = path.join(root, '.peshawar-dev', 'runtime', 'video-tools');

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
    console.error(`      ${err && err.stack ? err.stack : err.message}`);
    return false;
  }
}

let passed = 0;
let failed = 0;
function run(name, fn) {
  if (test(name, fn)) passed += 1;
  else failed += 1;
}

function loadFfmpegToolsFresh(envPatch = {}) {
  const keys = Object.keys(envPatch);
  const previous = {};
  for (const k of keys) {
    previous[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (envPatch[k] === null || envPatch[k] === undefined) delete process.env[k];
    else process.env[k] = envPatch[k];
  }
  const modPath = require.resolve('../backend/services/ffmpegTools');
  delete require.cache[modPath];
  const restore = () => {
    for (const k of keys) {
      if (previous[k] === undefined) delete process.env[k];
      else process.env[k] = previous[k];
    }
    delete require.cache[modPath];
  };
  try {
    const mod = require('../backend/services/ffmpegTools');
    mod.__restoreEnv = restore;
    return mod;
  } catch (err) {
    restore();
    throw err;
  }
}

run('installer video-tools payload includes ffmpeg, ffprobe, DLLs, and GPL notices', () => {
  for (const f of [
    'ffmpeg.exe',
    'ffprobe.exe',
    'avcodec-63.dll',
    'LICENSE.txt',
    'NOTICE.md',
    'SOURCE_OFFER.txt',
    'provision-video-tools.ps1'
  ]) {
    assert.ok(fs.existsSync(path.join(toolsDir, f)), `missing ${f}`);
  }
  const notice = read('installer/video-tools/NOTICE.md');
  assert.ok(/GPLv3|GPL/i.test(notice));
  assert.ok(/BtbN|win64-gpl-shared/i.test(notice));
});

run('packaged ffmpeg and ffprobe execute -version with exit 0', () => {
  for (const exe of ['ffmpeg.exe', 'ffprobe.exe']) {
    const p = path.join(toolsDir, exe);
    const r = spawnSync(p, ['-version'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15000,
      cwd: toolsDir
    });
    assert.strictEqual(r.status, 0, `${exe} exit=${r.status} err=${r.error}`);
    assert.ok(/ffmpeg|ffprobe/i.test(String(r.stdout || '')), `${exe} unexpected stdout`);
  }
});

run('getFfmpegTools honors explicit QMS_* env paths and validates by execution', () => {
  const ffmpeg = path.join(toolsDir, 'ffmpeg.exe');
  const ffprobe = path.join(toolsDir, 'ffprobe.exe');
  const mod = loadFfmpegToolsFresh({
    QMS_FFMPEG_PATH: ffmpeg,
    QMS_FFPROBE_PATH: ffprobe,
    FFMPEG_PATH: null,
    FFPROBE_PATH: null
  });
  try {
    const tools = mod.getFfmpegTools({ persistDiagnostics: false });
    assert.strictEqual(tools.ready, true);
    assert.strictEqual(tools.ffmpegReady, true);
    assert.strictEqual(tools.ffprobeReady, true);
    assert.ok(tools.ffmpegVersion);
    assert.ok(tools.ffprobeVersion);
    assert.strictEqual(tools.processingLocation, 'main_server');
    const pub = mod.toPublicToolsStatus(tools);
    assert.strictEqual(pub.ready, true);
    assert.ok(!('ffmpegPath' in pub), 'public status must not expose filesystem paths');
    assert.ok(!('ffprobePath' in pub), 'public status must not expose filesystem paths');
  } finally {
    mod.__restoreEnv();
  }
});

run('getFfmpegTools reports independent failure fields and Main Server hint', () => {
  const mod = loadFfmpegToolsFresh({});
  try {
    const tools = mod.getFfmpegTools({ persistDiagnostics: false });
    assert.ok(typeof tools.ffmpegReady === 'boolean');
    assert.ok(typeof tools.ffprobeReady === 'boolean');
    assert.ok(typeof tools.ready === 'boolean');
    assert.ok(tools.installHint && /Main Server/i.test(tools.installHint));
    assert.ok('ffmpegError' in tools || tools.ffmpegReady);
    assert.ok('ffprobeError' in tools || tools.ffprobeReady);
  } finally {
    mod.__restoreEnv();
  }
});

run('file existence alone is insufficient — probeExecutableDetailed rejects non-executable path', () => {
  const mod = loadFfmpegToolsFresh({});
  try {
    const decoy = path.join(root, 'scratch', 'decoy-ffmpeg-test.exe');
    fs.mkdirSync(path.dirname(decoy), { recursive: true });
    fs.writeFileSync(decoy, 'not an executable', 'utf8');
    const probed = mod.probeExecutableDetailed(decoy);
    assert.strictEqual(probed.ok, false);
    try { fs.unlinkSync(decoy); } catch (_) {}
  } finally {
    mod.__restoreEnv();
  }
});

run('DisplayManagement requests remote Main Server tools-status (no local FFmpeg requirement)', () => {
  const src = read('frontend/src/components/DisplayManagement.js');
  assert.ok(src.includes('getToolsStatus'));
  assert.ok(/Main Server/i.test(src));
  assert.ok(src.includes('ffmpegToolsStatus'));
  const mediaSvc = read('frontend/src/services/mediaService.js');
  assert.ok(mediaSvc.includes('/media/tools-status'));
});

run('media tools-status route remains authenticated admin and uses public status', () => {
  const src = read('backend/routes/media.js');
  assert.ok(src.includes("router.get('/tools-status'"));
  assert.ok(src.includes('authenticateToken'));
  assert.ok(src.includes('requireAdmin'));
  assert.ok(src.includes('toPublicToolsStatus'));
});

run('NSIS provisions video tools only for Main Server role', () => {
  const nsh = read('installer/nsis/installer-hooks.nsh');
  assert.ok(nsh.includes('install-orchestrator.ps1'));
  assert.ok(nsh.includes('Install Workstation') || nsh.includes('Workstation'));
  const orch = read('installer/nsis/install-orchestrator.ps1');
  assert.ok(orch.includes('provision-video-tools.ps1'));
  assert.ok(orch.includes("InstallRole -eq 'client'") || orch.includes("role -eq 'client'") || /InstallRole.*client/i.test(orch));
});

run('workstation repair BAT/PS1 cover required diagnostic and safety behaviors', () => {
  const bat = read('scripts/client-tools/HitzQMS_Workstation_Repair.bat');
  const ps1 = read('scripts/client-tools/HitzQMS_Workstation_Repair.ps1');
  for (const needle of [
    'HITZQMS WORKSTATION MAINTENANCE',
    'Check Video Processing Availability on Main Server',
    'Generate Diagnostic Report',
    'Install/Upgrade Using a Local Universal Installer'
  ]) {
    assert.ok(bat.includes(needle), `BAT missing: ${needle}`);
  }
  for (const needle of [
    '/api/health',
    '/api/health/database',
    '/api/media/tools-status',
    'socket.io',
    'accessToken',
    'sha256',
    'Backup-UserConfig',
    'Assert-NotServerModeForClientRepair',
    'LocalApplicationData',
    'HitzQMS\\Diagnostics',
    '49d533d3-ae00-5dfe-befb-40bd93b6479b',
    'Hospital-QMS.exe',
    'dispenser',
    'counter',
    'reception',
    'waiting',
    'department'
  ]) {
    assert.ok(ps1.includes(needle), `PS1 missing: ${needle}`);
  }
  assert.ok(!/Remove-Item.*pgdata|rmdir.*pgdata|Delete.*pgdata/i.test(ps1));
  assert.ok(!/QMS_DISABLE_CLOUD_SYNC\s*=\s*0/i.test(ps1));
  assert.ok(!/Enable-Supabase|enableSupabase|SUPABASE_URL\s*=/i.test(ps1));
  assert.ok(/Does not.*enable Supabase/i.test(ps1), 'must document that Supabase is not enabled by this tool');
});

run('provision-video-tools.ps1 validates versions and refuses missing payload', () => {
  const ps1 = path.join(toolsDir, 'provision-video-tools.ps1');
  // Dry structural check: script must reference C:\QMS-VideoTools and -version validation
  const src = fs.readFileSync(ps1, 'utf8');
  assert.ok(src.includes('C:\\QMS-VideoTools') || src.includes('QMS-VideoTools'));
  assert.ok(src.includes('-version'));
  assert.ok(src.includes('qms-runtime.json'));
  assert.ok(src.includes('videoTools'));
});

run('THIRD-PARTY-LICENSES documents FFmpeg GPLv3 obligation', () => {
  const lic = read('THIRD-PARTY-LICENSES.md');
  assert.ok(/FFmpeg/i.test(lic));
  assert.ok(/GPLv3|GPL version 3/i.test(lic));
  assert.ok(lic.includes('SOURCE_OFFER.txt') || lic.includes('installer/video-tools'));
});

// Optional: if dev runtime tools exist, resolver should find them without env when cwd is repo root
run('dev runtime video-tools are discoverable when present (optional)', () => {
  if (!fs.existsSync(path.join(runtimeTools, 'ffmpeg.exe'))) {
    console.log('SKIP  dev runtime video-tools not present on this machine');
    return;
  }
  const prev = process.cwd();
  process.chdir(root);
  const mod = loadFfmpegToolsFresh({
    QMS_FFMPEG_PATH: null,
    QMS_FFPROBE_PATH: null,
    FFMPEG_PATH: null,
    FFPROBE_PATH: null
  });
  try {
    const tools = mod.getFfmpegTools({ persistDiagnostics: false });
    // May also find installer/video-tools via packaged relative paths — either is fine
    assert.strictEqual(tools.ready, true, 'expected ready tools from staged binaries');
  } finally {
    mod.__restoreEnv();
    process.chdir(prev);
  }
});

console.log('');
console.log(`FFmpeg provisioning checks: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
