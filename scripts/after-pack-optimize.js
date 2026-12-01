/**
 * electron-builder afterPack hook.
 * Verifies critical Electron/V8 + backend runtime files, then strips verified-unnecessary
 * packaged content (extra locales / Chromium helpers / PG message catalogs) without
 * removing required runtimes (Chromium chrome.exe, pgsql bin/lib, SumatraPDF, audio).
 */
const fs = require('fs');
const path = require('path');

function dirSizeBytes(dir) {
  let total = 0;
  if (!fs.existsSync(dir)) return 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else {
        try {
          total += fs.statSync(full).size;
        } catch (_) {}
      }
    }
  }
  return total;
}

function rmSafe(target) {
  if (!fs.existsSync(target)) return 0;
  const before = fs.statSync(target).isDirectory() ? dirSizeBytes(target) : fs.statSync(target).size;
  fs.rmSync(target, { recursive: true, force: true });
  return before;
}

function keepOnlyMatching(dir, predicate) {
  if (!fs.existsSync(dir)) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (!predicate(name, full)) {
      removed += rmSafe(full);
    }
  }
  return removed;
}

exports.default = async function afterPack(context) {
  const appOutDir = context.appOutDir;
  const report = {
    appOutDir,
    verified: [],
    missing: [],
    removedBytes: 0,
    removals: []
  };

  const isClientPackage = fs.existsSync(path.join(appOutDir, 'resources', 'app', 'packaging', 'client-package.marker'))
    || fs.existsSync(path.join(appOutDir, 'Hospital-QMS-Client.exe'));

  const required = [
    isClientPackage ? 'Hospital-QMS-Client.exe' : 'Hospital-QMS.exe',
    'v8_context_snapshot.bin',
    'snapshot_blob.bin',
    'icudtl.dat',
    path.join('resources', 'app', 'main.js'),
    path.join('resources', 'app', 'preload.js'),
    path.join('resources', 'app', 'ipcSenderAuth.js'),
    path.join('resources', 'app', 'db-error.html'),
    path.join('resources', 'app', 'backend', 'server.js'),
    path.join('resources', 'app', 'backend', 'package.json'),
    path.join('resources', 'app', 'backend', 'node_modules', 'express', 'package.json'),
    path.join('resources', 'app', 'backend', 'SumatraPDF-3.4.6-32.exe'),
    path.join('resources', 'app', 'backend', 'utils', 'backupHelper.js'),
    path.join('resources', 'app', 'backend', 'routes', 'backup.js'),
    path.join('resources', 'app', 'backend', 'services', 'loginLockoutService.js'),
    path.join('resources', 'app', 'backend', 'views', 'login-lockout-settings.html'),
    path.join('resources', 'app', 'backend', 'db', 'migrations', '035_transfer_preserve_ticket_number.sql'),
    path.join('resources', 'app', 'frontend', 'build', 'index.html')
  ];

  if (isClientPackage) {
    required.push(path.join('resources', 'app', 'packaging', 'client-package.marker'));
    // Client packages must NOT ship PostgreSQL binaries.
    const forbiddenPg = [
      path.join('resources', 'pgsql', 'bin', 'postgres.exe'),
      path.join('resources', 'pgsql', 'bin', 'pg_ctl.exe')
    ];
    for (const rel of forbiddenPg) {
      const full = path.join(appOutDir, rel);
      if (fs.existsSync(full)) report.missing.push(`FORBIDDEN_PRESENT:${rel}`);
      else report.verified.push(`excluded:${rel}`);
    }
  } else {
    required.push(
      path.join('resources', 'pgsql', 'bin', 'postgres.exe'),
      path.join('resources', 'pgsql', 'bin', 'pg_ctl.exe'),
      path.join('resources', 'pgsql', 'lib'),
      path.join('resources', 'pgsql', 'share')
    );
  }

  // Fail closed if isolated Peshawar dev tree leaked into the package
  const forbidden = [
    path.join('resources', 'app', '.peshawar-dev'),
    path.join('resources', 'app', 'START_HERE_PESHAWAR.txt'),
    path.join('resources', 'app', '.peshawar-dev', 'runtime', 'credentials.json'),
    path.join('resources', 'app', '.peshawar-dev', 'runtime', '.env')
  ];
  for (const rel of forbidden) {
    const full = path.join(appOutDir, rel);
    if (fs.existsSync(full)) {
      report.missing.push(`FORBIDDEN_PRESENT:${rel}`);
    } else {
      report.verified.push(`excluded:${rel}`);
    }
  }

  for (const rel of required) {
    const full = path.join(appOutDir, rel);
    if (fs.existsSync(full)) report.verified.push(rel);
    else report.missing.push(rel);
  }

  // Electron UI locales: keep en-US only (app i18n is independent)
  const electronLocales = path.join(appOutDir, 'locales');
  const elecRemoved = keepOnlyMatching(electronLocales, (name) => /^en-US\.pak$/i.test(name));
  if (elecRemoved) {
    report.removedBytes += elecRemoved;
    report.removals.push({ path: 'locales/* except en-US.pak', bytes: elecRemoved, reason: 'Electron Chromium UI locales unused by HitzQMS' });
  }

  // Retain Electron/Chromium third-party notices (required attribution).
  // LICENSES.chromium.html ships beside Hospital-QMS.exe; do not delete it.
  const licensesHtml = path.join(appOutDir, 'LICENSES.chromium.html');
  const licenseElectron = path.join(appOutDir, 'LICENSE.electron.txt');
  if (fs.existsSync(licensesHtml)) {
    report.verified.push('LICENSES.chromium.html');
  } else {
    report.missing.push('LICENSES.chromium.html');
  }
  if (fs.existsSync(licenseElectron)) {
    report.verified.push('LICENSE.electron.txt');
  } else {
    report.missing.push('LICENSE.electron.txt');
  }

  // Bundled Puppeteer Chromium: keep headless PDF engine; drop UI helpers / extra locales
  const puppeteerRoot = path.join(appOutDir, 'resources', 'app', 'backend', 'dist', 'puppeteer');
  if (fs.existsSync(puppeteerRoot)) {
    const chromeDirs = [];
    const walk = (d) => {
      for (const name of fs.readdirSync(d)) {
        const full = path.join(d, name);
        if (!fs.statSync(full).isDirectory()) continue;
        if (name === 'chrome-win64' || name === 'chrome-win') chromeDirs.push(full);
        else walk(full);
      }
    };
    walk(puppeteerRoot);

    const chromeJunk = [
      'setup.exe',
      'elevation_service.exe',
      'elevated_tracing_service.exe',
      'notification_helper.exe',
      'chrome_pwa_launcher.exe',
      'chrome_proxy.exe',
      'chrome_wer.dll',
      'First Run',
      'ABOUT',
      'IwaKeyDistribution',
      'MEIPreload',
      'PrivacySandboxAttestationsPreloaded',
      'hyphen-data'
    ];

    for (const chromeDir of chromeDirs) {
      for (const junk of chromeJunk) {
        const full = path.join(chromeDir, junk);
        const bytes = rmSafe(full);
        if (bytes) {
          report.removedBytes += bytes;
          report.removals.push({ path: path.relative(appOutDir, full), bytes, reason: 'Unused Chromium helper/component for headless PDF' });
        }
      }
      const locDir = path.join(chromeDir, 'locales');
      const locRemoved = keepOnlyMatching(locDir, (name) => /^en-US/i.test(name));
      if (locRemoved) {
        report.removedBytes += locRemoved;
        report.removals.push({ path: path.relative(appOutDir, locDir) + '/* except en-US*', bytes: locRemoved, reason: 'Chromium UI locales unused for headless PDF generation' });
      }
    }
  }

  // PostgreSQL message catalogs: English is built-in; drop translated catalogs
  const pgLocale = path.join(appOutDir, 'resources', 'pgsql', 'share', 'locale');
  if (fs.existsSync(pgLocale)) {
    const bytes = rmSafe(pgLocale);
    report.removedBytes += bytes;
    report.removals.push({ path: 'resources/pgsql/share/locale', bytes, reason: 'PostgreSQL translated message catalogs unused (C/English default)' });
  }

  // moment locale pack bloat (dayjs is primary; moment kept for deps but locales unused)
  const momentLocale = path.join(appOutDir, 'resources', 'app', 'backend', 'node_modules', 'moment', 'locale');
  if (fs.existsSync(momentLocale)) {
    const bytes = rmSafe(momentLocale);
    report.removedBytes += bytes;
    report.removals.push({ path: 'backend/node_modules/moment/locale', bytes, reason: 'moment locale catalogs unused at runtime' });
  }

  // Ensure audio backup/hold trees did not slip into the package
  const audioRoot = path.join(appOutDir, 'resources', 'app', 'backend', 'audio');
  if (fs.existsSync(audioRoot)) {
    const stack = [audioRoot];
    while (stack.length) {
      const cur = stack.pop();
      for (const name of fs.readdirSync(cur)) {
        const full = path.join(cur, name);
        let st;
        try { st = fs.statSync(full); } catch (_) { continue; }
        if (st.isDirectory()) {
          if (/backup|segments_.*_hold|_old|__tmp/i.test(name)) {
            const bytes = rmSafe(full);
            report.removedBytes += bytes;
            report.removals.push({ path: path.relative(appOutDir, full), bytes, reason: 'Audio backup/hold artifact' });
          } else {
            stack.push(full);
          }
        }
      }
    }
  }

  // NSIS compile sources are not needed inside the installed app tree
  const nsisInApp = path.join(appOutDir, 'resources', 'app', 'installer', 'nsis');
  if (fs.existsSync(nsisInApp)) {
    const bytes = rmSafe(nsisInApp);
    report.removedBytes += bytes;
    report.removals.push({ path: 'resources/app/installer/nsis', bytes, reason: 'NSIS compile hooks not needed at runtime' });
  }

  const reportPath = path.join(context.outDir || path.dirname(appOutDir), 'after-pack-optimize-report.json');
  fs.writeFileSync(reportPath, JSON.stringify({
    ...report,
    removedMB: Math.round((report.removedBytes / (1024 * 1024)) * 100) / 100,
    electronPlatformName: context.electronPlatformName,
    arch: context.arch
  }, null, 2));

  if (report.missing.length) {
    const msg = `afterPack verification FAILED — missing required files:\n${report.missing.map((m) => `  - ${m}`).join('\n')}`;
    console.error(msg);
    throw new Error(msg);
  }

  console.log(`✅ afterPack optimize: verified ${report.verified.length} required files; removed ${(report.removedBytes / (1024 * 1024)).toFixed(1)} MB`);
  console.log(`   Report: ${reportPath}`);
};
