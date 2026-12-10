'use strict';

/**
 * Security regression tests for CodeQL Alert #274 (db-error.html URL validation &
 * trusted-destination navigation policy).
 *
 * Executes the real inline <script> from db-error.html inside a sandboxed Node vm context
 * to verify URL parsing, scheme blocking, credential rejection, IPv4/IPv6/DNS validation,
 * loopback policies, provenance-based trusted destination enforcement, and all four
 * navigation sinks without weakening validation or trusting ?server= query parameters.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const DB_ERROR_PATH = path.join(ROOT, 'db-error.html');
const DB_ERROR_HTML = fs.readFileSync(DB_ERROR_PATH, 'utf8');

function extractInlineScript(html) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/i);
  assert.ok(match && match[1], 'db-error.html must contain an inline <script> block');
  return match[1];
}

const INLINE_SCRIPT = extractInlineScript(DB_ERROR_HTML);

function createMockElement(id) {
  return {
    id,
    value: '',
    checked: false,
    disabled: false,
    textContent: '',
    innerHTML: '',
    className: '',
    style: { display: '', color: '' },
    classList: {
      _set: new Set(),
      add(cls) { this._set.add(cls); },
      remove(cls) { this._set.delete(cls); },
      contains(cls) { return this._set.has(cls); }
    },
    children: [],
    appendChild(child) { this.children.push(child); return child; }
  };
}

/**
 * Loads db-error.html's actual <script> into an isolated vm context.
 */
function loadDbErrorSandbox(options = {}) {
  const pageUrl = options.pageUrl || 'file:///C:/Program%20Files/HitzQMS/resources/app/db-error.html';
  const parsedPage = new URL(pageUrl);
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, createMockElement(id));
    return elements.get(id);
  };

  // Pre-seed elements with expected defaults.
  getEl('cfgAllowSameMachine').checked = Boolean(options.allowSameMachineChecked);

  const navHistory = [];
  let currentHref = pageUrl;
  const locationObj = {
    protocol: parsedPage.protocol,
    origin: parsedPage.protocol === 'file:' ? 'null' : parsedPage.origin,
    search: parsedPage.search,
    get href() { return currentHref; },
    set href(val) {
      currentHref = String(val);
      navHistory.push(String(val));
    }
  };

  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url: String(url), init: init || {} });
    if (typeof options.fetchHandler === 'function') {
      return options.fetchHandler(String(url), init || {});
    }
    throw new Error('Default mock fetch rejects network access');
  };

  const timers = [];
  const intervals = [];
  let nextTimerId = 1;
  const setTimeoutMock = (fn, ms) => {
    const id = nextTimerId++;
    timers.push({ id, fn, ms, cleared: false });
    return id;
  };
  const clearTimeoutMock = (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.cleared = true;
  };
  const setIntervalMock = (fn, ms) => {
    const id = nextTimerId++;
    intervals.push({ id, fn, ms, cleared: false });
    return id;
  };
  const clearIntervalMock = (id) => {
    const t = intervals.find((x) => x.id === id);
    if (t) t.cleared = true;
  };

  const alerts = [];
  const documentObj = {
    getElementById: (id) => getEl(id),
    createElement: (tag) => createMockElement(tag)
  };

  const windowObj = {
    location: locationObj,
    electronAPI: options.electronAPI || undefined
  };

  const sandbox = {
    window: windowObj,
    document: documentObj,
    location: locationObj,
    URL,
    URLSearchParams,
    AbortController,
    Map,
    Set,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    Error,
    Promise,
    console,
    fetch: fetchImpl,
    alert: (msg) => alerts.push(String(msg)),
    setTimeout: setTimeoutMock,
    clearTimeout: clearTimeoutMock,
    setInterval: setIntervalMock,
    clearInterval: clearIntervalMock
  };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(INLINE_SCRIPT, ctx, { filename: 'db-error.html' });

  async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  }

  async function runPendingTimeouts(predicate = () => true) {
    const due = timers.filter((t) => !t.cleared && predicate(t));
    for (const t of due) {
      t.cleared = true;
      await t.fn();
    }
    await flushMicrotasks();
  }

  return {
    ctx,
    elements,
    getEl,
    navHistory,
    fetchCalls,
    alerts,
    timers,
    intervals,
    flushMicrotasks,
    runPendingTimeouts
  };
}

let passed = 0;
let failed = 0;

async function run(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name}`);
    console.error(`        ${err && err.stack ? err.stack : err}`);
  }
}

async function main() {
  console.log('\n=== db-error.html CodeQL Alert #274 Security Regression Suite ===\n');

  await run('Static invariants: raw ?server= is never read and single guarded navigation sink exists', () => {
    assert.strictEqual(
      /params\.get\(\s*['"]server['"]\s*\)/.test(DB_ERROR_HTML),
      false,
      'db-error.html must not trust or read params.get("server")'
    );
    const hrefAssignments = DB_ERROR_HTML.match(/window\.location\.href\s*=/g) || [];
    assert.strictEqual(
      hrefAssignments.length,
      1,
      `Expected exactly 1 centralized window.location.href assignment inside navigateToTrustedServer, found ${hrefAssignments.length}`
    );
    assert.strictEqual(
      /codeql|lgtm/i.test(DB_ERROR_HTML),
      false,
      'Must not add CodeQL/LGTM suppression annotations'
    );
  });

  await run('validateServerBaseUrl & parseServerParts reject javascript:, data:, file:, vbscript:, blob:, ftp:, ws: and protocol-relative schemes', () => {
    const sb = loadDbErrorSandbox();
    const { validateServerBaseUrl, parseServerParts } = sb.ctx;

    const unsafeInputs = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      '  javascript:alert(1)  ',
      'javascript:5000',
      'data:text/html,<script>alert(1)</script>',
      'data:application/json,{"database":"Connected"}#',
      'data:5000',
      'file:///C:/Windows/win.ini',
      'file:///etc/passwd',
      'file:5000',
      'vbscript:msgbox(1)',
      'blob:https://qms.ibcc.edu.pk/1234',
      'ftp://192.168.1.100:21',
      'ftps://192.168.1.100:990',
      'ws://192.168.1.100:5000',
      'wss://192.168.1.100:5000',
      'about:blank',
      'mailto:admin@example.com',
      'chrome://settings',
      '//attacker.example',
      '//192.168.1.100:5000'
    ];

    for (const input of unsafeInputs) {
      const v = validateServerBaseUrl(input, { allowLoopback: true });
      assert.strictEqual(v.ok, false, `validateServerBaseUrl must reject "${input}", got ${JSON.stringify(v)}`);
      const p = parseServerParts(input, '5000');
      assert.ok(p.error, `parseServerParts must reject "${input}", got ${JSON.stringify(p)}`);
    }
  });

  await run('Rejects credentials, control characters, whitespace, backslashes, and unexpected paths/queries/fragments', () => {
    const sb = loadDbErrorSandbox();
    const { validateServerBaseUrl, parseServerParts } = sb.ctx;

    const badUrls = [
      'http://user:pass@192.168.1.100:5000',
      'https://admin@qms.ibcc.edu.pk:8443',
      'http://192.168.1.100@attacker.example:5000',
      'http://192.168.1.100:5000\r\nX-Injected: 1',
      'http://192.168.1.100:5000\n',
      'http://192.168.1.100:5000\t',
      'http://192.168.1.100:5000\\evil',
      'http:\\\\192.168.1.100:5000',
      'http://192.168.1.100:5000/api/health',
      'http://192.168.1.100:5000/login',
      'http://192.168.1.100:5000/?redirect=https://attacker.example',
      'http://192.168.1.100:5000/#hash',
      'http://192.168.1.100:5000?',
      'http://192.168.1.100:5000#'
    ];

    for (const input of badUrls) {
      const v = validateServerBaseUrl(input, { allowLoopback: true });
      assert.strictEqual(v.ok, false, `validateServerBaseUrl must reject "${input}"`);
      const p = parseServerParts(input, '5000');
      assert.ok(p.error, `parseServerParts must reject "${input}"`);
    }
  });

  await run('Rejects invalid IPv4, IPv6, DNS hostnames, shorthand/octal/hex IPv4, and invalid ports', () => {
    const sb = loadDbErrorSandbox();
    const { validateServerBaseUrl, parseServerParts } = sb.ctx;

    const malformed = [
      '',
      '   ',
      'http://',
      'http://:5000',
      'http://999.999.999.999:5000',
      'http://192.168.1.256:5000',
      'http://0177.0.0.1:5000',
      'http://127.1:5000',
      'http://2130706433:5000',
      'http://0x7f000001:5000',
      'http://192.168.1:5000',
      'http://[:::]:5000',
      'http://[1::2::3]:5000',
      'http://[fe80::1%25eth0]:5000',
      'http://fd00::10:5000',
      'http://-bad.local:5000',
      'http://bad-.local:5000',
      'http://a..b.local:5000',
      'http://bad_host.local:5000',
      'http://bad host:5000',
      'http://192.168.1.100:0',
      'http://192.168.1.100:65536',
      'http://192.168.1.100:99999',
      'http://192.168.1.100:05000',
      'http://192.168.1.100:abc',
      'http://192.168.1.100:'
    ];

    for (const input of malformed) {
      const v = validateServerBaseUrl(input, { allowLoopback: true });
      assert.strictEqual(v.ok, false, `validateServerBaseUrl must reject "${input}", got ${JSON.stringify(v)}`);
      const p = parseServerParts(input, '');
      assert.ok(p.error, `parseServerParts must reject "${input}", got ${JSON.stringify(p)}`);
    }
  });

  await run('Preserves legitimate QMS LAN IPv4, IPv6, LAN hostnames, approved remote DNS hostnames, HTTP and HTTPS', () => {
    const sb = loadDbErrorSandbox();
    const { validateServerBaseUrl, parseServerParts } = sb.ctx;

    const validFullUrls = [
      { input: 'http://192.168.1.100:5000', url: 'http://192.168.1.100:5000', host: '192.168.1.100', port: 5000 },
      { input: 'http://10.20.30.40:5200/', url: 'http://10.20.30.40:5200', host: '10.20.30.40', port: 5200 },
      { input: 'https://172.16.0.10:8443', url: 'https://172.16.0.10:8443', host: '172.16.0.10', port: 8443 },
      { input: 'http://qms-main:5000', url: 'http://qms-main:5000', host: 'qms-main', port: 5000 },
      { input: 'http://ibcc-srv-01.lan:5100', url: 'http://ibcc-srv-01.lan:5100', host: 'ibcc-srv-01.lan', port: 5100 },
      { input: 'https://qms.ibcc.edu.pk', url: 'https://qms.ibcc.edu.pk', host: 'qms.ibcc.edu.pk', port: 443 },
      { input: 'https://QMS.IBCC.EDU.PK:8443/', url: 'https://qms.ibcc.edu.pk:8443', host: 'qms.ibcc.edu.pk', port: 8443 },
      { input: 'http://[fd00::10]:5200', url: 'http://[fd00::10]:5200', host: 'fd00::10', port: 5200 },
      { input: 'https://[2001:db8::1]:8443', url: 'https://[2001:db8::1]:8443', host: '2001:db8::1', port: 8443 }
    ];

    for (const tc of validFullUrls) {
      const v = validateServerBaseUrl(tc.input, { allowLoopback: false });
      assert.strictEqual(v.ok, true, `validateServerBaseUrl should accept "${tc.input}": ${v.error}`);
      assert.strictEqual(v.url, tc.url);
      assert.strictEqual(v.host, tc.host);
      assert.strictEqual(v.port, tc.port);

      const p = parseServerParts(tc.input, '');
      assert.ok(!p.error, `parseServerParts should accept "${tc.input}": ${p.error}`);
      assert.strictEqual(p.url, tc.url);
      assert.strictEqual(p.host, tc.host);
      assert.strictEqual(p.port, tc.port);
    }

    // Wizard shorthand forms (host + port, host:port, [IPv6]:port, bare IPv6 + port)
    const shorthandCases = [
      { raw: '192.168.1.100', portHint: '5000', expectedUrl: 'http://192.168.1.100:5000' },
      { raw: '192.168.1.100:5100', portHint: '', expectedUrl: 'http://192.168.1.100:5100' },
      { raw: 'qms-lahore.ibcc.local:5200', portHint: '', expectedUrl: 'http://qms-lahore.ibcc.local:5200' },
      { raw: '[fe80::1]:5000', portHint: '', expectedUrl: 'http://[fe80::1]:5000' },
      { raw: 'fd00::10', portHint: '5200', expectedUrl: 'http://[fd00::10]:5200' }
    ];
    for (const sc of shorthandCases) {
      const p = parseServerParts(sc.raw, sc.portHint);
      assert.ok(!p.error, `parseServerParts shorthand "${sc.raw}" failed: ${p.error}`);
      assert.strictEqual(p.url, sc.expectedUrl);
    }
  });

  await run('Enforces Server Mode vs Client Mode loopback policy (including 127.0.0.0/8, ::1, and IPv4-mapped IPv6)', () => {
    const sb = loadDbErrorSandbox({ allowSameMachineChecked: false });
    const { validateServerBaseUrl, parseServerParts } = sb.ctx;

    const loopbackUrls = [
      'http://localhost:5000',
      'http://127.0.0.1:5200',
      'http://127.0.0.2:5000',
      'http://[::1]:5000',
      'http://[::ffff:127.0.0.1]:5000',
      'http://0.0.0.0:5000'
    ];

    for (const u of loopbackUrls) {
      // Server Mode (allowLoopback: true) accepts loopback.
      const serverCheck = validateServerBaseUrl(u, { allowLoopback: true });
      assert.strictEqual(serverCheck.ok, true, `Server mode must allow ${u}: ${serverCheck.error}`);
      assert.strictEqual(serverCheck.isLoopback, true, `${u} must be classified as loopback`);

      // Client Mode default (allowLoopback: false) rejects loopback.
      const clientCheck = validateServerBaseUrl(u, { allowLoopback: false });
      assert.strictEqual(clientCheck.ok, false, `Client mode must reject loopback ${u} by default`);
      assert.strictEqual(clientCheck.code, 'LOOPBACK_NOT_ALLOWED');

      const wizardDefault = parseServerParts(u, '');
      assert.ok(wizardDefault.error, `parseServerParts must reject ${u} when allowSameMachine unchecked`);
    }

    // Client Mode with explicit allowSameMachine opt-in accepts loopback.
    sb.getEl('cfgAllowSameMachine').checked = true;
    const optedIn = parseServerParts('http://127.0.0.1:5200', '');
    assert.ok(!optedIn.error, `parseServerParts should allow loopback when opted in: ${optedIn.error}`);
    assert.strictEqual(optedIn.url, 'http://127.0.0.1:5200');
    assert.strictEqual(optedIn.allowSameMachine, true);
  });

  await run('Blocks automatic redirect to https://attacker.example even if attacker health endpoint returns QMS Connected JSON', async () => {
    // 1. Standalone browser file:// without role=client (Server Mode fallback) + malicious ?server=
    const attackerFetchHandler = async (url) => {
      let isAttackerOrigin = false;
      try {
        isAttackerOrigin = new URL(url).origin === 'https://attacker.example';
      } catch {
        isAttackerOrigin = false;
      }
      if (isAttackerOrigin) {
        return {
          ok: true,
          json: async () => ({
            app: 'hospital-qms',
            service: 'HitzQMS',
            database: 'Connected',
            databaseStatus: 'CONNECTED',
            db: { connected: true, state: 'CONNECTED' }
          })
        };
      }
      throw new Error('Local server down');
    };

    // Verify mock matches only exact https://attacker.example origin and safely rejects lookalikes, credential tricks, and malformed URLs.
    for (const exactUrl of [
      'https://attacker.example',
      'https://attacker.example/',
      'https://attacker.example/api/health',
      'https://attacker.example:443/api/health'
    ]) {
      const res = await attackerFetchHandler(exactUrl);
      assert.strictEqual(res.ok, true, `Mock should match exact attacker origin for "${exactUrl}"`);
      const body = await res.json();
      assert.strictEqual(body.database, 'Connected');
    }
    for (const nonMatchingUrl of [
      'https://attacker.example.evil.test/api/health',
      'https://attacker.example-evil.test/api/health',
      'https://sub.attacker.example/api/health',
      'https://attacker.example@evil.test/api/health',
      'https://attacker.example:secret@evil.test/api/health',
      'https://attacker.example:8443/api/health',
      'http://attacker.example/api/health',
      '//attacker.example/api/health',
      'not-a-valid-url',
      ''
    ]) {
      await assert.rejects(
        () => attackerFetchHandler(nonMatchingUrl),
        /^Error: Local server down$/,
        `Mock must not match or crash on "${nonMatchingUrl}"`
      );
    }

    const sbServer = loadDbErrorSandbox({
      pageUrl: 'file:///C:/Program%20Files/HitzQMS/resources/app/db-error.html?server=https%3A%2F%2Fattacker.example',
      fetchHandler: attackerFetchHandler
    });
    await sbServer.flushMicrotasks();
    await sbServer.runPendingTimeouts();

    assert.strictEqual(
      sbServer.fetchCalls.some((c) => c.url.includes('attacker.example')),
      false,
      'Must never fetch attacker.example from ?server='
    );
    assert.strictEqual(
      sbServer.navHistory.some((u) => u.includes('attacker.example')),
      false,
      'Must never redirect to attacker.example'
    );
    // Only trusted local default was probed.
    assert.ok(
      sbServer.fetchCalls.every((c) => c.url === 'http://localhost:5000/api/health'),
      `Expected only trusted local health check, got: ${JSON.stringify(sbServer.fetchCalls)}`
    );

    // 2. Standalone browser file:// with role=client + malicious ?server=https://attacker.example
    const sbClient = loadDbErrorSandbox({
      pageUrl: 'file:///C:/Program%20Files/HitzQMS/resources/app/db-error.html?role=client&server=https%3A%2F%2Fattacker.example',
      fetchHandler: async () => ({
        ok: true,
        json: async () => ({ database: 'Connected', db: { connected: true } })
      })
    });
    await sbClient.flushMicrotasks();
    await sbClient.runPendingTimeouts();

    assert.strictEqual(sbClient.fetchCalls.length, 0, 'Unconfigured client without Electron config must not fetch ?server=');
    assert.strictEqual(sbClient.navHistory.length, 0, 'Unconfigured client must never auto-redirect');

    // 3. Standalone browser file:// with role=client + unverified private IP in ?server=
    const sbPrivate = loadDbErrorSandbox({
      pageUrl: 'file:///C:/Program%20Files/HitzQMS/resources/app/db-error.html?role=client&server=http%3A%2F%2F192.168.1.99%3A5000',
      fetchHandler: async () => ({
        ok: true,
        json: async () => ({ database: 'Connected', db: { connected: true } })
      })
    });
    await sbPrivate.flushMicrotasks();
    await sbPrivate.runPendingTimeouts();

    assert.strictEqual(sbPrivate.fetchCalls.length, 0, 'Private IP in raw ?server= must not be blindly trusted without config');
    assert.strictEqual(sbPrivate.navHistory.length, 0);

    // 4. Standalone browser over HTTP(S) only trusts same-origin, never ?server=https://attacker.example
    const sbHttp = loadDbErrorSandbox({
      pageUrl: 'https://qms.ibcc.edu.pk/db-error.html?server=https%3A%2F%2Fattacker.example',
      fetchHandler: async (url) => ({
        ok: true,
        json: async () => ({ database: 'Connected', db: { connected: true } })
      })
    });
    await sbHttp.flushMicrotasks();
    await sbHttp.runPendingTimeouts();

    assert.ok(sbHttp.fetchCalls.every((c) => c.url === 'https://qms.ibcc.edu.pk/api/health'));
    assert.deepStrictEqual(sbHttp.navHistory, ['https://qms.ibcc.edu.pk']);
  });

  await run('Blocks data: and javascript: ?server= query payloads from reaching fetch() or window.location.href', async () => {
    for (const payload of [
      'data:application/json,{"database":"Connected"}#',
      'javascript:alert(1)',
      'file:///C:/Windows/win.ini'
    ]) {
      const sb = loadDbErrorSandbox({
        pageUrl: 'file:///C:/Program%20Files/HitzQMS/resources/app/db-error.html?role=client&server=' + encodeURIComponent(payload),
        fetchHandler: async () => ({
          ok: true,
          json: async () => ({ database: 'Connected', db: { connected: true } })
        })
      });
      await sb.flushMicrotasks();
      await sb.runPendingTimeouts();
      assert.strictEqual(sb.fetchCalls.length, 0, `Payload ${payload} must never trigger fetch()`);
      assert.strictEqual(sb.navHistory.length, 0, `Payload ${payload} must never navigate`);
    }
  });

  await run('Protects all 4 navigation sinks: Electron Client IPC, browser fetch, saveAndConnectClient fallback, and startOfflineMode', async () => {
    // Sink 1 (checkHealth Electron Client IPC): trusted approved remote DNS from getConfig() works; untrusted URL blocked.
    const ipcCalls = [];
    const sbIpc = loadDbErrorSandbox({
      pageUrl: 'file:///C:/Program%20Files/HitzQMS/resources/app/db-error.html?role=client&server=https%3A%2F%2Fattacker.example',
      electronAPI: {
        getConfig: async () => ({
          installationMode: 'client',
          serverHost: 'qms.ibcc.edu.pk',
          serverPort: 8443,
          serverUrl: 'https://qms.ibcc.edu.pk:8443',
          allowSameMachine: false
        }),
        testServerConnection: async (url) => {
          ipcCalls.push(url);
          return { success: true, reachable: true, dbConnected: true, socketAvailable: true };
        }
      }
    });
    await sbIpc.flushMicrotasks();
    await sbIpc.runPendingTimeouts((t) => t.ms === 1000);

    assert.deepStrictEqual(ipcCalls, ['https://qms.ibcc.edu.pk:8443'], 'IPC must use trusted config origin, never ?server=');
    assert.deepStrictEqual(sbIpc.navHistory, ['https://qms.ibcc.edu.pk:8443']);
    // Attempting direct navigation to an untrusted URL via navigateToTrustedServer must fail closed.
    assert.strictEqual(sbIpc.ctx.navigateToTrustedServer('https://attacker.example', { allowLoopback: true }), false);
    assert.strictEqual(sbIpc.ctx.navigateToTrustedServer('javascript:alert(1)', { allowLoopback: true }), false);

    // Sink 2 (checkHealth browser fetch): directly mutating cleanServerUrl to an untrusted URL must block fetch & nav.
    const sbFetchSink = loadDbErrorSandbox({
      pageUrl: 'file:///C:/Program%20Files/HitzQMS/resources/app/db-error.html',
      fetchHandler: async () => ({
        ok: true,
        json: async () => ({ database: 'Connected', db: { connected: true } })
      })
    });
    await sbFetchSink.flushMicrotasks();
    await sbFetchSink.runPendingTimeouts();
    sbFetchSink.fetchCalls.length = 0;
    sbFetchSink.navHistory.length = 0;
    vm.runInContext('isRedirecting = false; cleanServerUrl = "https://attacker.example"; healthUrl = "https://attacker.example/api/health";', sbFetchSink.ctx);
    await sbFetchSink.ctx.checkHealth();
    await sbFetchSink.runPendingTimeouts();
    assert.strictEqual(sbFetchSink.fetchCalls.length, 0, 'checkHealth must refuse fetch() for untrusted cleanServerUrl');
    assert.strictEqual(sbFetchSink.navHistory.length, 0, 'checkHealth must refuse navigation to untrusted cleanServerUrl');

    // Sink 3 (saveAndConnectClient fallback when relaunchApp is absent):
    const savedConfigs = [];
    const testedUrls = [];
    const sbSave = loadDbErrorSandbox({
      pageUrl: 'file:///C:/Program%20Files/HitzQMS/resources/app/db-error.html?role=client',
      electronAPI: {
        getConfig: async () => ({ installationMode: 'client', serverHost: '', serverUrl: '' }),
        testServerConnection: async (url) => {
          testedUrls.push(url);
          return { success: true, reachable: true, dbConnected: true, socketAvailable: true };
        },
        saveConfig: async (cfg) => {
          savedConfigs.push(cfg);
          return { success: true };
        }
        // relaunchApp intentionally omitted to exercise Sink 3 fallback navigation
      }
    });
    await sbSave.flushMicrotasks();

    // Malicious input in form must fail BEFORE testServerConnection / saveConfig / navigation.
    sbSave.getEl('cfgFullUrl').value = 'javascript:alert(1)';
    await sbSave.ctx.saveAndConnectClient();
    assert.strictEqual(testedUrls.length, 0);
    assert.strictEqual(savedConfigs.length, 0);
    assert.strictEqual(sbSave.navHistory.length, 0);

    // Valid LAN QMS server entered by technician passes validation, saves, registers trust, and navigates.
    sbSave.getEl('cfgFullUrl').value = 'http://192.168.1.100:5200';
    await sbSave.ctx.saveAndConnectClient();
    await sbSave.runPendingTimeouts((t) => t.ms === 700);
    assert.deepStrictEqual(testedUrls, ['http://192.168.1.100:5200']);
    assert.strictEqual(savedConfigs.length, 1);
    assert.strictEqual(savedConfigs[0].serverUrl, 'http://192.168.1.100:5200');
    assert.deepStrictEqual(sbSave.navHistory, ['http://192.168.1.100:5200']);

    // Sink 4 (startOfflineMode): blocks untrusted cleanServerUrl, allows trusted local server origin.
    const sbOffline = loadDbErrorSandbox({
      pageUrl: 'file:///C:/Program%20Files/HitzQMS/resources/app/db-error.html',
      fetchHandler: async (url) => {
        if (url.endsWith('/api/system/offline-mode')) {
          return { ok: true, json: async () => ({ success: true }) };
        }
        throw new Error('health down');
      }
    });
    await sbOffline.flushMicrotasks();
    sbOffline.fetchCalls.length = 0;
    sbOffline.navHistory.length = 0;

    // Untrusted destination must be blocked before POST fetch.
    vm.runInContext('cleanServerUrl = "https://attacker.example";', sbOffline.ctx);
    await sbOffline.ctx.startOfflineMode();
    await sbOffline.runPendingTimeouts();
    assert.strictEqual(sbOffline.fetchCalls.length, 0, 'startOfflineMode must block untrusted POST fetch');
    assert.strictEqual(sbOffline.navHistory.length, 0, 'startOfflineMode must block untrusted navigation');

    // Trusted local origin succeeds and navigates safely.
    vm.runInContext('cleanServerUrl = "http://localhost:5000";', sbOffline.ctx);
    await sbOffline.ctx.startOfflineMode();
    await sbOffline.runPendingTimeouts((t) => t.ms === 1000);
    assert.strictEqual(sbOffline.fetchCalls.length, 1);
    assert.strictEqual(sbOffline.fetchCalls[0].url, 'http://localhost:5000/api/system/offline-mode');
    assert.deepStrictEqual(sbOffline.navHistory, ['http://localhost:5000']);
  });

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
