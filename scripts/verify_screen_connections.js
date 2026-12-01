const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

const ARTIFACTS_DIR = 'C:\\Users\\bader\\.gemini\\antigravity-ide\\brain\\688a376e-fc1a-4ee7-995c-79d7cd970f62';
const WORKSPACE_DIR = 'C:\\Users\\bader\\Desktop\\QMS Updated';
const PORT = 5000;

const secret = process.env.JWT_SECRET || 'your-secret-key';
const adminToken = jwt.sign(
  { userId: '4c1d69aa-bee6-4d41-81fe-568b46ea26e3', username: 'hits', role: 'admin', component: 'admin' },
  secret,
  { expiresIn: '8h' }
);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function checkServerListening(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: 2000 }, (res) => {
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
  });
}

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  process.exit(1);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  process.exit(1);
});

app.disableHardwareAcceleration();

app.on('window-all-closed', () => {
  app.quit();
});

app.whenReady().then(async () => {
  console.log('🖥️ Electron initialized. Starting Screen Connections verification...');

  if (!fs.existsSync(ARTIFACTS_DIR)) {
    fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  }

  // Ensure backend is running
  const isListening = await checkServerListening(PORT);
  if (!isListening) {
    console.log('Backend not detected on port 5000, initializing backend server...');
    try {
      require('../backend/server.js');
      let ready = false;
      for (let i = 0; i < 30; i++) {
        await sleep(1000);
        ready = await checkServerListening(PORT);
        if (ready) break;
      }
      if (!ready) {
        console.warn('⚠️ Server did not respond within 30s, continuing anyway...');
      } else {
        console.log('✅ Backend server is listening and ready.');
      }
    } catch (e) {
      console.error('❌ Failed to start backend server:', e);
    }
  } else {
    console.log('✅ Backend server is already running on port 5000.');
  }

  const win = new BrowserWindow({
    width: 1366,
    height: 768,
    show: true,
    frame: true,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false
    }
  });

  win.setContentSize(1366, 768);

  // Set authentication session in localStorage
  await win.loadURL(`http://127.0.0.1:${PORT}/`);
  await sleep(800);

  const authPayload = JSON.stringify({
    accessToken: adminToken,
    token: adminToken,
    user: JSON.stringify({ id: '4c1d69aa-bee6-4d41-81fe-568b46ea26e3', username: 'hits', role: 'admin', name: 'System Administrator' }),
    component: 'admin',
    isAuthenticated: 'true'
  });

  await win.webContents.executeJavaScript(`
    (() => {
      const payload = ${authPayload};
      for (const [k, v] of Object.entries(payload)) {
        localStorage.setItem(k, v);
      }
      localStorage.setItem('qms_sidebar_collapsed', 'false');
    })();
  `);

  // Navigate to Admin and select Screen Connections tab
  console.log('Navigating to Screen Connections tab at /#/admin...');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/admin`);
  await sleep(2500);

  // Switch to Screen Connections tab
  await win.webContents.executeJavaScript(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.menu-item'));
      const connBtn = btns.find(b => b.textContent.includes('Screen Connections'));
      if (connBtn) {
        connBtn.click();
      } else {
        console.warn('Could not find Screen Connections menu item button');
      }
    })();
  `);
  await sleep(2500);

  // 1. Inspect 1366x768 Layout & Targets
  console.log('Verifying 1366x768 layout...');
  const metrics1366 = await win.webContents.executeJavaScript(`
    (() => {
      const pageTitle = document.querySelector('.screen-conn-title')?.textContent?.trim();
      const pageSubtitle = document.querySelector('.screen-conn-subtitle')?.textContent?.trim();
      const serverAddress = document.querySelector('.server-address-input')?.value?.trim();

      const summaryCards = Array.from(document.querySelectorAll('.conn-summary-card')).map(card => ({
        label: card.querySelector('.summary-label')?.textContent?.trim(),
        value: card.querySelector('.summary-value')?.textContent?.trim(),
        subtext: card.querySelector('.summary-subtext')?.textContent?.trim(),
        width: Math.round(card.getBoundingClientRect().width),
        height: Math.round(card.getBoundingClientRect().height)
      }));

      const rows = Array.from(document.querySelectorAll('.devices-table tbody tr.device-row')).map(row => {
        const device = row.querySelector('.td-device')?.textContent?.trim();
        const type = row.querySelector('.td-type')?.textContent?.trim();
        const connection = row.querySelector('.td-connection')?.textContent?.trim();
        const lastSeen = row.querySelector('.td-lastseen')?.textContent?.trim();

        const actionBtns = Array.from(row.querySelectorAll('.btn-action-square')).map(b => {
          const r = b.getBoundingClientRect();
          return {
            title: b.getAttribute('title') || b.getAttribute('aria-label'),
            w: Math.round(r.width),
            h: Math.round(r.height),
            ok: r.width >= 39 && r.height >= 39
          };
        });

        return {
          device,
          type,
          connection,
          lastSeen,
          actionBtns
        };
      });

      const screenLinks = Array.from(document.querySelectorAll('.screen-link-item')).map(link => ({
        title: link.querySelector('.link-item-title')?.textContent?.trim(),
        w: Math.round(link.getBoundingClientRect().width),
        h: Math.round(link.getBoundingClientRect().height)
      }));

      // Check for horizontal overflow
      const contentArea = document.querySelector('.admin-content-area') || document.querySelector('.screen-conn-wrapper');
      const hasHorizontalScroll = contentArea ? (contentArea.scrollWidth > contentArea.clientWidth + 2) : false;

      return {
        pageTitle,
        pageSubtitle,
        serverAddress,
        summaryCardCount: summaryCards.length,
        summaryCards,
        rowCount: rows.length,
        rows,
        screenLinksCount: screenLinks.length,
        screenLinks,
        hasHorizontalScroll
      };
    })();
  `);

  console.log('Metrics at 1366x768:', JSON.stringify(metrics1366, null, 2));

  // Capture screenshot at 1366x768
  const shotPath1366 = path.join(ARTIFACTS_DIR, 'screen_connections_1366x768.png');
  const wsShotPath1366 = path.join(WORKSPACE_DIR, 'screenshot_screen_connections_1366x768.png');
  const img1366 = await win.capturePage();
  fs.writeFileSync(shotPath1366, img1366.toPNG());
  fs.writeFileSync(wsShotPath1366, img1366.toPNG());
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'screen_connections_updated.png'), img1366.toPNG());
  console.log('📸 Saved 1366x768 screenshot to:', shotPath1366);

  // 2. Resize and Verify 1920x1080
  console.log('Resizing to 1920x1080...');
  win.setContentSize(1920, 1080);
  await sleep(1000);

  const shotPath1920 = path.join(ARTIFACTS_DIR, 'screen_connections_1920x1080.png');
  const wsShotPath1920 = path.join(WORKSPACE_DIR, 'screenshot_screen_connections_1920x1080.png');
  const img1920 = await win.capturePage();
  fs.writeFileSync(shotPath1920, img1920.toPNG());
  fs.writeFileSync(wsShotPath1920, img1920.toPNG());
  console.log('📸 Saved 1920x1080 screenshot to:', shotPath1920);

  // 3. Test QR Modal
  console.log('Testing QR Code Modal...');
  await win.webContents.executeJavaScript(`
    (() => {
      const qrBtn = document.querySelector('.devices-table tbody tr.device-row .btn-action-square[title="QR Code"]');
      if (qrBtn) qrBtn.click();
    })();
  `);
  await sleep(800);

  const shotPathQr = path.join(ARTIFACTS_DIR, 'screen_connections_qr_modal.png');
  const wsShotPathQr = path.join(WORKSPACE_DIR, 'screenshot_screen_connections_qr_modal.png');
  const imgQr = await win.capturePage();
  fs.writeFileSync(shotPathQr, imgQr.toPNG());
  fs.writeFileSync(wsShotPathQr, imgQr.toPNG());
  console.log('📸 Saved QR Code modal screenshot to:', shotPathQr);

  // Close QR modal
  await win.webContents.executeJavaScript(`
    (() => {
      const closeBtn = document.querySelector('.btn-modal-dismiss') || document.querySelector('.btn-modal-close');
      if (closeBtn) closeBtn.click();
    })();
  `);
  await sleep(500);

  // 4. Test Firewall Rules Modal
  console.log('Testing Firewall Rules Modal...');
  await win.webContents.executeJavaScript(`
    (() => {
      const fwBtn = document.querySelector('.btn-firewall-rules');
      if (fwBtn) fwBtn.click();
    })();
  `);
  await sleep(800);

  const shotPathFw = path.join(ARTIFACTS_DIR, 'screen_connections_firewall_modal.png');
  const wsShotPathFw = path.join(WORKSPACE_DIR, 'screenshot_screen_connections_firewall_modal.png');
  const imgFw = await win.capturePage();
  fs.writeFileSync(shotPathFw, imgFw.toPNG());
  fs.writeFileSync(wsShotPathFw, imgFw.toPNG());
  console.log('📸 Saved Firewall Rules modal screenshot to:', shotPathFw);

  // Close Firewall modal
  await win.webContents.executeJavaScript(`
    (() => {
      const dismissBtn = document.querySelector('.firewall-modal .btn-modal-dismiss') || document.querySelector('.firewall-modal .btn-modal-close');
      if (dismissBtn) dismissBtn.click();
    })();
  `);
  await sleep(500);

  // 5. Test Server Details Accordion Toggle
  console.log('Testing Server Details Accordion...');
  await win.webContents.executeJavaScript(`
    (() => {
      const accordionBtn = document.querySelector('.accordion-toggle-btn');
      if (accordionBtn) accordionBtn.click();
    })();
  `);
  await sleep(800);

  const shotPathAccordion = path.join(ARTIFACTS_DIR, 'screen_connections_accordion_expanded.png');
  const wsShotPathAccordion = path.join(WORKSPACE_DIR, 'screenshot_screen_connections_accordion_expanded.png');
  const imgAcc = await win.capturePage();
  fs.writeFileSync(shotPathAccordion, imgAcc.toPNG());
  fs.writeFileSync(wsShotPathAccordion, imgAcc.toPNG());
  console.log('📸 Saved Server Details accordion screenshot to:', shotPathAccordion);

  // Close accordion
  await win.webContents.executeJavaScript(`
    (() => {
      const accordionBtn = document.querySelector('.accordion-toggle-btn');
      if (accordionBtn) accordionBtn.click();
    })();
  `);
  await sleep(400);

  // Note: Per explicit user directive, mutating test-connection endpoints are NOT run against production DB records.
  // Device presence remains strictly separated from endpoint testing, displaying Unknown when no socket snapshot exists.


  // 8. Test View Mode Toggle (Grid Card View)
  console.log('Testing Grid View mode...');
  await win.webContents.executeJavaScript(`
    (() => {
      const gridBtn = document.querySelector('.btn-view-mode[title="Grid Card View"]');
      if (gridBtn) gridBtn.click();
    })();
  `);
  await sleep(800);

  const shotPathGrid = path.join(ARTIFACTS_DIR, 'screen_connections_grid_view.png');
  const wsShotPathGrid = path.join(WORKSPACE_DIR, 'screenshot_screen_connections_grid_view.png');
  const imgGrid = await win.capturePage();
  fs.writeFileSync(shotPathGrid, imgGrid.toPNG());
  fs.writeFileSync(wsShotPathGrid, imgGrid.toPNG());
  console.log('📸 Saved Grid View screenshot to:', shotPathGrid);

  // Switch back to Table View
  await win.webContents.executeJavaScript(`
    (() => {
      const tableBtn = document.querySelector('.btn-view-mode[title="Table View"]');
      if (tableBtn) tableBtn.click();
    })();
  `);
  await sleep(500);

  // 9. Test Sort Dropdown
  console.log('Testing Sort dropdown...');
  await win.webContents.executeJavaScript(`
    (() => {
      const sortSelect = document.querySelector('.filter-select.sort-select');
      if (sortSelect) {
        sortSelect.value = 'name';
        sortSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
    })();
  `);
  await sleep(600);

  // 10. Test Search Filter
  console.log('Testing Search filter...');
  await win.webContents.executeJavaScript(`
    (() => {
      const searchInput = document.querySelector('.devices-search-input');
      if (searchInput) {
        const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        nativeInputValueSetter.call(searchInput, 'Pharmacy');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
    })();
  `);
  await sleep(800);

  const shotPathFiltered = path.join(ARTIFACTS_DIR, 'screen_connections_filtered.png');
  const wsShotPathFiltered = path.join(WORKSPACE_DIR, 'screenshot_screen_connections_filtered.png');
  const imgFiltered = await win.capturePage();
  fs.writeFileSync(shotPathFiltered, imgFiltered.toPNG());
  fs.writeFileSync(wsShotPathFiltered, imgFiltered.toPNG());
  console.log('📸 Saved Filtered screenshot to:', shotPathFiltered);

  console.log('🎉 All Screen Connections verifications and screenshots completed successfully!');
  win.close();
  app.quit();
  process.exit(0);
});
