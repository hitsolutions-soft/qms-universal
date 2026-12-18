/**
 * The development app must never attach to an installed HitzQMS server on the same PC.
 * (Attaching mixed the dev app with the installed database: setup then looked for the
 * setup token in .qms-dev\runtime while the installed server kept it in ProgramData.)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const net = require('net');
const ROOT = path.join(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const launcherSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'launch-lahore-dev.js'), 'utf8');

let passed = 0;
function t(name, fn) { fn(); passed++; console.log(`PASS  ${name}`); }

function loadHelpers({ devMode, envPort, credsPort }) {
  const start = mainSrc.indexOf('/** Database port of this workspace');
  const end = mainSrc.indexOf('function validateQmsRuntime(');
  assert.ok(start > 0 && end > start, 'helpers must sit right before validateQmsRuntime');
  const fakeFs = { readFileSync: () => { if (credsPort === undefined) throw new Error('ENOENT'); return JSON.stringify({ port: credsPort }); } };
  const env = envPort === undefined ? {} : { LOCAL_PG_PORT: String(envPort) };
  // eslint-disable-next-line no-new-func
  return new Function('isIsolatedDevMode', 'process', 'fs', 'path', 'getQmsDataDir',
    `${mainSrc.slice(start, end)}; return { expectedDevDatabasePort, isForeignDatabaseForDevMode };`
  )(devMode, { env }, fakeFs, path, () => 'C:\\dev\\runtime');
}

t('Dev mode: the installed server (database 5436) is foreign to the dev database (5435)', () => {
  const h = loadHelpers({ devMode: true, envPort: 5435 });
  assert.strictEqual(h.expectedDevDatabasePort(), 5435);
  assert.strictEqual(h.isForeignDatabaseForDevMode({ db: { port: 5436 } }), true);
  assert.strictEqual(h.isForeignDatabaseForDevMode({ db: { port: 5435 } }), false);
});

t('Dev mode without LOCAL_PG_PORT reads the dev credentials file', () => {
  const h = loadHelpers({ devMode: true, credsPort: 5435 });
  assert.strictEqual(h.expectedDevDatabasePort(), 5435);
  assert.strictEqual(h.isForeignDatabaseForDevMode({ db: { port: 5436 } }), true);
});

t('Installed (non-dev) app is unaffected', () => {
  const h = loadHelpers({ devMode: false, envPort: 5435 });
  assert.strictEqual(h.expectedDevDatabasePort(), null);
  assert.strictEqual(h.isForeignDatabaseForDevMode({ db: { port: 5436 } }), false);
});

t('Unknown database port is not treated as foreign (older servers)', () => {
  const h = loadHelpers({ devMode: true, envPort: 5435 });
  assert.strictEqual(h.isForeignDatabaseForDevMode({}), false);
  assert.strictEqual(h.isForeignDatabaseForDevMode({ db: {} }), false);
});

t('Both the port-reuse check and the startup readiness check reject a foreign server', () => {
  assert.ok(/const foreignDatabase = isQms && isForeignDatabaseForDevMode\(data\);/.test(mainSrc));
  assert.ok(/isValid: isQms && !foreignDatabase &&/.test(mainSrc));
  assert.ok(/if \(isQms && isForeignDatabaseForDevMode\(data\)\) \{[\s\S]{0,400}healthStatus: 'wrong_installation'/.test(mainSrc));
});

t('Launcher moves to a free 5300+ port when 5200 is taken, unless a port was set explicitly', () => {
  assert.ok(launcherSrc.includes('const HTTP_PORT_EXPLICIT = Boolean(process.env.QMS_DEV_HTTP_PORT || process.env.LAHORE_HTTP_PORT);'));
  assert.ok(launcherSrc.includes('let HTTP_PORT = '));
  assert.ok(/DEV_FALLBACK_HTTP_PORTS = \[5300,/.test(launcherSrc));
  assert.ok(/if \(!\(await portIsFree\(HTTP_PORT\)\) && !HTTP_PORT_EXPLICIT\)/.test(launcherSrc));
  // The fallback is chosen before the port is written to the dev .env / runtime config.
  const choose = launcherSrc.indexOf('for (const candidate of DEV_FALLBACK_HTTP_PORTS)');
  const writeEnv = launcherSrc.indexOf('writeIsolatedEnv(creds);');
  assert.ok(choose > 0 && writeEnv > choose, 'fallback port must be chosen before writeIsolatedEnv');
});

(async () => {
  // A port held by another program is reported busy by the launcher's own check.
  const holder = net.createServer().listen(0, '0.0.0.0');
  await new Promise((r) => holder.once('listening', r));
  const busy = holder.address().port;
  const start = launcherSrc.indexOf('function isPortFree(');
  const end = launcherSrc.indexOf('function waitForTcp(');
  // eslint-disable-next-line no-new-func
  const isPortFree = new Function('net', `${launcherSrc.slice(start, end)}; return isPortFree;`)(net);
  const portIsFree = async (p) => (await isPortFree(p, '0.0.0.0')) && (await isPortFree(p, '127.0.0.1'));
  assert.strictEqual(await portIsFree(busy), false);
  holder.close();
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(await portIsFree(busy), true);
  passed++; console.log('PASS  A port held by another program is detected as busy (both 0.0.0.0 and loopback)');
  console.log(`\nDev isolation tests: ${passed} passed, 0 failed`);
})().catch((e) => { console.error(`FAIL  ${e.message}`); process.exit(1); });
