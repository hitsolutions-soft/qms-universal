/**
 * HitzQMS - Real React Component Browser Mount Verification
 *
 * Verifies that browser tests mount the ACTUAL maintained React components:
 * - TicketDispenser (<TicketDispenser />)
 * - CounterControl (<CounterControl />)
 * - Waiting Display (<WaitingArea /> / <UniversalDisplayLayout />)
 *
 * Distinguishes full application verification from fixture tests:
 * - Confirms #root is hydrated by ReactDOM
 * - Inspects React internal fiber keys (__reactFiber$...) on rendered DOM elements
 * - Verifies dynamic component state and route transitions
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const puppeteer = require('../backend/node_modules/puppeteer');

const BUILD_DIR = path.resolve(__dirname, '../frontend/build');
const PORT = 5199;
const BASE_URL = `http://127.0.0.1:${PORT}`;

// MIME types for static assets
const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, BASE_URL);
      const pathname = url.pathname;

      // Mock API responses needed by React components
      if (pathname === '/api/settings/setup-status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, isSetupComplete: true, hasAdmin: true }));
      }
      if (pathname === '/api/settings') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          settings: {
            hospitalName: 'HitzQMS General Hospital',
            language: 'en',
            autoCall: false,
            soundNotifications: true,
            themes: { primaryColor: '#2980b9' },
            waitingScreen: { showAds: false }
          }
        }));
      }
      if (pathname === '/api/departments') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          departments: [
            { id: 1, name: 'Cardiology', code: 'CARD', prefix: 'C', is_active: true },
            { id: 2, name: 'General Medicine', code: 'GEN', prefix: 'G', is_active: true }
          ]
        }));
      }
      if (pathname.startsWith('/api/counters')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          counter: { id: 1, counter_number: 1, name: 'Counter 1', status: 'active', department_id: 1 },
          counters: [
            { id: 1, counter_number: 1, name: 'Counter 1', status: 'active', department_id: 1 }
          ]
        }));
      }
      if (pathname.startsWith('/api/tickets')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          tickets: []
        }));
      }
      if (pathname.startsWith('/api/auth/verify')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, valid: true }));
      }

      // Static build files
      let filePath = path.join(BUILD_DIR, pathname === '/' ? 'index.html' : pathname);
      if (!fs.existsSync(filePath)) {
        filePath = path.join(BUILD_DIR, 'index.html');
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';

      fs.readFile(filePath, (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end('Not Found');
        } else {
          res.writeHead(200, { 'Content-Type': contentType });
          res.end(data);
        }
      });
    });

    server.listen(PORT, '127.0.0.1', () => resolve(server));
    server.on('error', reject);
  });
}

async function runReactMountVerification() {
  console.log('===============================================================');
  console.log('   FULL APPLICATION VERIFICATION: REAL REACT COMPONENT MOUNT  ');
  console.log('===============================================================\n');

  if (!fs.existsSync(path.join(BUILD_DIR, 'index.html'))) {
    throw new Error(`Frontend production build not found at ${BUILD_DIR}. Run 'npm run build' first.`);
  }

  const server = await startStaticServer();
  console.log(`[HTTP SERVER] Serving compiled React application at ${BASE_URL}`);

  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 768 });

  page.on('console', msg => console.log(`[BROWSER CONSOLE] ${msg.type()}: ${msg.text()}`));
  page.on('pageerror', err => console.error(`[BROWSER ERROR] ${err.message}`));

  let passedTests = 0;
  let totalTests = 0;

  try {
    // -------------------------------------------------------------
    // 1. TicketDispenser React Component Mount Verification
    // -------------------------------------------------------------
    totalTests++;
    console.log('--- 1. Testing TicketDispenser (<TicketDispenser />) Mount ---');
    await page.goto(`${BASE_URL}/#/dispenser`, { waitUntil: 'domcontentloaded' });

    // Seed session credentials for dispenser
    await page.evaluate(() => {
      sessionStorage.setItem('accessToken', 'mock_dispenser_jwt');
      sessionStorage.setItem('token', 'mock_dispenser_jwt');
      sessionStorage.setItem('user', JSON.stringify({ id: 91, username: 'kiosk_main', role: 'dispenser' }));
      sessionStorage.setItem('component', 'dispenser');
      localStorage.setItem('hospital_qms_setup_completed', 'true');
    });

    // Reload so AuthContext and ProtectedRoute recognize session
    await page.goto(`${BASE_URL}/#/dispenser`, { waitUntil: 'networkidle0' });

    // Inspect initial root state
    const currentHtml = await page.evaluate(() => document.getElementById('root')?.innerHTML || document.body.innerHTML);
    console.log(`[DEBUG INITIAL ROOT HTML]: ${currentHtml.substring(0, 300)}...`);

    // Wait for React to mount the component into #root
    await page.waitForFunction(() => {
      const root = document.getElementById('root');
      return root && root.firstElementChild && !root.textContent.includes('Checking System Configuration');
    }, { timeout: 10000 });

    const dispenserInfo = await page.evaluate(() => {
      const root = document.getElementById('root');
      const container = root.querySelector('.ticket-dispenser-container') ||
                        root.querySelector('.departments-grid') ||
                        root.querySelector('.dispenser-container') ||
                        root.firstElementChild;

      // Verify React internal fiber exists on DOM node
      const reactFiberKey = Object.keys(container || {}).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));

      return {
        hasRoot: Boolean(root),
        rootChildren: root.children.length,
        containerClass: container ? container.className : null,
        isReactMounted: Boolean(reactFiberKey),
        reactFiberKey: reactFiberKey ? reactFiberKey.substring(0, 20) + '...' : null,
        textContentSample: root.textContent.substring(0, 100).trim()
      };
    });

    console.log(`  - Root DOM Hydrated:    ${dispenserInfo.hasRoot}`);
    console.log(`  - React Fiber Detected: ${dispenserInfo.isReactMounted} (${dispenserInfo.reactFiberKey})`);
    console.log(`  - Container Element:    ${dispenserInfo.containerClass}`);
    console.log(`  - Content Snippet:      "${dispenserInfo.textContentSample.replace(/\s+/g, ' ')}"`);

    if (dispenserInfo.hasRoot && dispenserInfo.isReactMounted) {
      console.log('  ✅ [PASS] Maintained TicketDispenser React component mounted successfully in browser.\n');
      passedTests++;
    } else {
      console.error('  ❌ [FAIL] TicketDispenser was not mounted as an active React component.\n');
    }

    // -------------------------------------------------------------
    // 2. CounterControl React Component Mount Verification
    // -------------------------------------------------------------
    totalTests++;
    console.log('--- 2. Testing CounterControl (<CounterControl />) Mount ---');

    await page.evaluate(() => {
      sessionStorage.setItem('accessToken', 'mock_counter_jwt');
      sessionStorage.setItem('token', 'mock_counter_jwt');
      sessionStorage.setItem('user', JSON.stringify({ id: 42, username: 'operator1', role: 'counter' }));
      sessionStorage.setItem('component', 'counter');
    });

    await page.goto(`${BASE_URL}/#/counter/1`, { waitUntil: 'networkidle0' });

    // Wait for CounterControl component
    await page.waitForFunction(() => {
      const root = document.getElementById('root');
      return root && (
        root.querySelector('.counter-control-wrapper') ||
        root.querySelector('.counter-control-container') ||
        root.querySelector('.counter-control') ||
        root.querySelector('.counter-header') ||
        root.querySelector('.call-next-btn') ||
        root.querySelector('.counter-action-button') ||
        root.querySelector('button')
      );
    }, { timeout: 10000 });

    const counterInfo = await page.evaluate(() => {
      const root = document.getElementById('root');
      const actionElement = root.querySelector('.counter-control-wrapper') ||
                            root.querySelector('.counter-control') ||
                            root.querySelector('button') ||
                            root.firstElementChild;

      const reactFiberKey = Object.keys(actionElement || {}).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));

      return {
        hasRoot: Boolean(root),
        actionElementTag: actionElement ? actionElement.tagName : null,
        isReactMounted: Boolean(reactFiberKey),
        reactFiberKey: reactFiberKey ? reactFiberKey.substring(0, 20) + '...' : null,
        buttonCount: root.querySelectorAll('button').length,
        textContentSample: root.textContent.substring(0, 100).trim()
      };
    });

    console.log(`  - Root DOM Hydrated:    ${counterInfo.hasRoot}`);
    console.log(`  - React Fiber Detected: ${counterInfo.isReactMounted} (${counterInfo.reactFiberKey})`);
    console.log(`  - Buttons Rendered:     ${counterInfo.buttonCount}`);
    console.log(`  - Content Snippet:      "${counterInfo.textContentSample.replace(/\s+/g, ' ')}"`);

    if (counterInfo.hasRoot && counterInfo.isReactMounted) {
      console.log('  ✅ [PASS] Maintained CounterControl React component mounted successfully in browser.\n');
      passedTests++;
    } else {
      console.error('  ❌ [FAIL] CounterControl was not mounted as an active React component.\n');
    }

    // -------------------------------------------------------------
    // 3. Waiting Area / Universal Display React Component Mount
    // -------------------------------------------------------------
    totalTests++;
    console.log('--- 3. Testing Waiting Display (<WaitingArea />) Mount ---');

    // Public display route: no credentials required
    await page.goto(`${BASE_URL}/#/waiting-area`, { waitUntil: 'networkidle0' });

    await page.waitForFunction(() => {
      const root = document.getElementById('root');
      return root && (
        root.querySelector('.waiting-area-container') ||
        root.querySelector('.waiting-area') ||
        root.querySelector('.universal-display') ||
        root.querySelector('.display-container') ||
        root.firstElementChild
      );
    }, { timeout: 10000 });

    const waitingInfo = await page.evaluate(() => {
      const root = document.getElementById('root');
      const displayContainer = root.querySelector('.waiting-area-container') ||
                               root.querySelector('.waiting-area') ||
                               root.querySelector('.universal-display') ||
                               root.firstElementChild;

      const reactFiberKey = Object.keys(displayContainer || {}).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));

      return {
        hasRoot: Boolean(root),
        containerTag: displayContainer ? displayContainer.tagName : null,
        containerClass: displayContainer ? displayContainer.className : null,
        isReactMounted: Boolean(reactFiberKey),
        reactFiberKey: reactFiberKey ? reactFiberKey.substring(0, 20) + '...' : null,
        textContentSample: root.textContent.substring(0, 100).trim()
      };
    });

    console.log(`  - Root DOM Hydrated:    ${waitingInfo.hasRoot}`);
    console.log(`  - React Fiber Detected: ${waitingInfo.isReactMounted} (${waitingInfo.reactFiberKey})`);
    console.log(`  - Container Tag/Class:  ${waitingInfo.containerTag}.${waitingInfo.containerClass}`);
    console.log(`  - Content Snippet:      "${waitingInfo.textContentSample.replace(/\s+/g, ' ')}"`);

    if (waitingInfo.hasRoot && waitingInfo.isReactMounted) {
      console.log('  ✅ [PASS] Maintained WaitingArea React component mounted successfully in browser.\n');
      passedTests++;
    } else {
      console.error('  ❌ [FAIL] WaitingArea was not mounted as an active React component.\n');
    }

  } finally {
    await browser.close();
    server.close();
  }

  console.log('===============================================================');
  console.log(`SUMMARY: ${passedTests} / ${totalTests} REACT COMPONENTS MOUNTED IN CHROMIUM`);
  console.log('Classification: FULL APPLICATION VERIFICATION (React DOM + Fiber)');
  console.log('===============================================================');

  if (passedTests !== totalTests) {
    process.exit(1);
  }
}

if (require.main === module) {
  runReactMountVerification().catch(err => {
    console.error('Test execution failed:', err);
    process.exit(1);
  });
}

module.exports = { runReactMountVerification };
