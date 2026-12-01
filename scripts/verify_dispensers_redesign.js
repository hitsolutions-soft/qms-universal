const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

const ARTIFACTS_DIR = 'C:\\Users\\bader\\.gemini\\antigravity-ide\\brain\\a55a63ed-d1e0-4afb-85d8-795f9d8e8f7f';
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
  console.log('🖥️ Electron initialized. Starting Ticket Dispensers redesign verification...');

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

  win.webContents.on('console-message', (event, level, message, line, sourceId) => {
    console.log(`[Renderer Console] ${message} (${sourceId}:${line})`);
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

  // Navigate to Admin and select Ticket Dispensers tab
  console.log('Navigating to Ticket Dispensers tab at /#/admin...');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/admin`);
  await sleep(2500);

  // Switch to Ticket Dispensers tab
  const tabClicked = await win.webContents.executeJavaScript(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.menu-item'));
      console.log('Available menu items:', btns.map(b => b.textContent.trim()));
      const dispBtn = btns.find(b => b.textContent.includes('Ticket Dispensers') || b.textContent.includes('dispenser'));
      if (dispBtn) {
        dispBtn.click();
        return true;
      }
      return false;
    })();
  `);
  console.log('Ticket Dispensers tab clicked:', tabClicked);
  await sleep(2500);

  console.log('Waiting for dispenser records to load in UI...');
  for (let i = 0; i < 20; i++) {
    const isLoaded = await win.webContents.executeJavaScript(`
      (() => {
        const hasCards = document.querySelectorAll('.disp-device-card').length > 0;
        const hasEmpty = document.querySelectorAll('.disp-empty-state').length > 0;
        const isLoading = document.querySelector('.disp-empty-state h3')?.textContent?.includes('Loading');
        return (hasCards || hasEmpty) && !isLoading;
      })()
    `);
    if (isLoaded) break;
    await sleep(500);
  }
  await sleep(1000);

  // 1. Inspect 1366x768 Layout & Targets
  console.log('Verifying 1366x768 layout...');
  const metrics1366 = await win.webContents.executeJavaScript(`
    (() => {
      const headingEl = document.querySelector('.disp-page-heading');
      console.log('Heading element found:', !!headingEl);
      if (!headingEl) {
        return { error: 'disp-page-heading not found in DOM', html: document.querySelector('.admin-content-area')?.innerHTML?.slice(0, 500) };
      }
      const pageHeading = headingEl.textContent?.trim();
      const pageSubtitle = document.querySelector('.disp-page-subtitle')?.textContent?.trim();
      const serverAddress = document.querySelector('.disp-server-url')?.textContent?.trim();
      const headingFontSize = window.getComputedStyle(headingEl).fontSize;

      const summaryCards = Array.from(document.querySelectorAll('.disp-summary-card')).map(card => ({
        label: card.querySelector('.disp-summary-label')?.textContent?.trim(),
        value: card.querySelector('.disp-summary-val')?.textContent?.trim(),
        subtext: card.querySelector('.disp-summary-sub')?.textContent?.trim(),
        width: Math.round(card.getBoundingClientRect().width),
        height: Math.round(card.getBoundingClientRect().height)
      }));

      const cards = Array.from(document.querySelectorAll('.disp-device-card')).map(card => {
        const title = card.querySelector('.disp-title-name')?.textContent?.trim();
        const id = card.querySelector('.disp-title-id')?.textContent?.trim();
        const status = card.querySelector('.disp-status-pill')?.textContent?.trim();
        const location = card.querySelector('.disp-location-text')?.textContent?.trim();
        const depts = Array.from(card.querySelectorAll('.disp-dept-tag')).map(d => d.textContent.trim());
        const username = card.querySelector('.disp-access-val:not(.mono)')?.textContent?.trim();
        const passText = card.querySelector('.disp-access-val.mono')?.textContent?.trim();
        const kioskUrl = card.querySelector('.disp-kiosk-url-link')?.textContent?.trim();

        const actionBtns = Array.from(card.querySelectorAll('.disp-card-actions-row button')).map(b => {
          const r = b.getBoundingClientRect();
          return {
            text: b.textContent.trim(),
            width: Math.round(r.width),
            height: Math.round(r.height),
            interactive: r.width >= 40 && r.height >= 40
          };
        });

        const passRevealEl = card.querySelector('.disp-access-actions button:first-child');
        const passCopyEl = card.querySelector('.disp-access-actions button:last-child');
        const toggleSwitchEl = card.querySelector('.disp-toggle-switch');
        const toggleGroupEl = card.querySelector('.disp-toggle-group');
        const urlCopyEl = card.querySelector('.disp-kiosk-url-bar button');

        const passRevealRect = passRevealEl ? passRevealEl.getBoundingClientRect() : null;
        const passCopyRect = passCopyEl ? passCopyEl.getBoundingClientRect() : null;
        const toggleSwitchRect = toggleSwitchEl ? toggleSwitchEl.getBoundingClientRect() : null;
        const toggleGroupRect = toggleGroupEl ? toggleGroupEl.getBoundingClientRect() : null;
        const urlCopyRect = urlCopyEl ? urlCopyEl.getBoundingClientRect() : null;

        const specificTouchTargets = {
          passwordReveal: passRevealRect ? { width: Math.round(passRevealRect.width), height: Math.round(passRevealRect.height), meets40px: passRevealRect.width >= 40 && passRevealRect.height >= 40 } : null,
          passwordCopy: passCopyRect ? { width: Math.round(passCopyRect.width), height: Math.round(passCopyRect.height), meets40px: passCopyRect.width >= 40 && passCopyRect.height >= 40 } : null,
          enabledSwitchWrapper: toggleSwitchRect ? { width: Math.round(toggleSwitchRect.width), height: Math.round(toggleSwitchRect.height), meets40px: toggleSwitchRect.width >= 40 && toggleSwitchRect.height >= 40 } : null,
          enabledGroup: toggleGroupRect ? { width: Math.round(toggleGroupRect.width), height: Math.round(toggleGroupRect.height), meets40px: toggleGroupRect.height >= 40 } : null,
          urlCopyBtn: urlCopyRect ? { width: Math.round(urlCopyRect.width), height: Math.round(urlCopyRect.height), meets40px: urlCopyRect.width >= 40 && urlCopyRect.height >= 40 } : null
        };

        return {
          title,
          id,
          status,
          location,
          depts,
          username,
          passMasked: passText ? passText.includes('•') : false,
          kioskUrl,
          specificTouchTargets,
          actionBtns
        };
      });

      const serverCopyEl = document.querySelector('.disp-btn-copy-server');
      const serverCopyRect = serverCopyEl ? serverCopyEl.getBoundingClientRect() : null;
      const serverTouchTarget = serverCopyRect ? { width: Math.round(serverCopyRect.width), height: Math.round(serverCopyRect.height), meets40px: serverCopyRect.width >= 40 && serverCopyRect.height >= 40 } : null;

      const bodyWidth = document.body.scrollWidth;
      const clientWidth = document.documentElement.clientWidth;
      const hasHorizontalOverflow = bodyWidth > clientWidth + 2;

      return {
        pageHeading,
        headingFontSize,
        pageSubtitle,
        serverAddress,
        serverTouchTarget,
        summaryCards,
        cards,
        hasHorizontalOverflow,
        clientWidth,
        bodyWidth
      };
    })()
  `);

  console.log('Metrics at 1366x768:', JSON.stringify(metrics1366, null, 2));

  // Capture screenshot at 1366x768
  const image1366 = await win.webContents.capturePage();
  const path1366 = path.join(ARTIFACTS_DIR, 'dispensers_admin_1366x768.png');
  fs.writeFileSync(path1366, image1366.toPNG());
  console.log(`📸 Saved screenshot: ${path1366}`);

  // 2. Open Edit Dialog and verify credentials masked & footer visible
  console.log('Testing Edit Dialog interaction...');
  await win.webContents.executeJavaScript(`
    (() => {
      const editBtn = Array.from(document.querySelectorAll('.disp-card-actions-row button')).find(b => b.textContent.includes('Edit'));
      if (editBtn) editBtn.click();
    })();
  `);
  await sleep(1500);

  // Switch to Security tab in modal to verify credentials masked
  await win.webContents.executeJavaScript(`
    (() => {
      const secTab = Array.from(document.querySelectorAll('.disp-tab-item')).find(t => t.textContent.includes('Security'));
      if (secTab) secTab.click();
    })();
  `);
  await sleep(600);

  const editModalMetrics = await win.webContents.executeJavaScript(`
    (() => {
      const modal = document.querySelector('.disp-modal-card');
      if (!modal) return null;
      const heading = modal.querySelector('.disp-modal-heading')?.textContent?.trim();
      const tabs = Array.from(modal.querySelectorAll('.disp-tab-item')).map(t => t.textContent.trim());
      const footerButtons = Array.from(modal.querySelectorAll('.disp-modal-footer button')).map(b => b.textContent.trim());
      const isVisible = modal.getBoundingClientRect().height > 100;
      const passInput = modal.querySelector('input[type="password"]');
      const isPasswordInputMasked = Boolean(passInput);
      return { heading, tabs, footerButtons, isVisible, isPasswordInputMasked };
    })()
  `);

  console.log('Edit Modal metrics:', JSON.stringify(editModalMetrics, null, 2));

  // Capture Edit Dialog screenshot
  const imageEditModal = await win.webContents.capturePage();
  const pathEditModal = path.join(ARTIFACTS_DIR, 'dispensers_edit_dialog.png');
  fs.writeFileSync(pathEditModal, imageEditModal.toPNG());
  console.log(`📸 Saved Edit Modal screenshot: ${pathEditModal}`);

  // Close Edit Dialog
  await win.webContents.executeJavaScript(`
    (() => {
      const cancelBtn = Array.from(document.querySelectorAll('.disp-modal-footer button')).find(b => b.textContent.includes('Cancel'));
      if (cancelBtn) cancelBtn.click();
    })();
  `);
  await sleep(800);

  // 3. Inspect 1920x1080 Layout
  console.log('Resizing to 1920x1080...');
  win.setContentSize(1920, 1080);
  await sleep(1500);

  const metrics1920 = await win.webContents.executeJavaScript(`
    (() => {
      const bodyWidth = document.body.scrollWidth;
      const clientWidth = document.documentElement.clientWidth;
      const hasHorizontalOverflow = bodyWidth > clientWidth + 2;
      const summaryCardsCount = document.querySelectorAll('.disp-summary-card').length;
      const deviceCardsCount = document.querySelectorAll('.disp-device-card').length;
      return {
        bodyWidth,
        clientWidth,
        hasHorizontalOverflow,
        summaryCardsCount,
        deviceCardsCount
      };
    })()
  `);

  console.log('Metrics at 1920x1080:', JSON.stringify(metrics1920, null, 2));

  // Capture screenshot at 1920x1080
  const image1920 = await win.webContents.capturePage();
  const path1920 = path.join(ARTIFACTS_DIR, 'dispensers_admin_1920x1080.png');
  fs.writeFileSync(path1920, image1920.toPNG());
  console.log(`📸 Saved screenshot: ${path1920}`);

  // Save verification results json
  const report = {
    timestamp: new Date().toISOString(),
    metrics1366,
    editModalMetrics,
    metrics1920,
    screenshots: {
      screen1366: 'dispensers_admin_1366x768.png',
      editModal: 'dispensers_edit_dialog.png',
      screen1920: 'dispensers_admin_1920x1080.png'
    },
    verifications: {
      headingExact: metrics1366.pageHeading === 'Ticket Dispensers',
      heading26px: metrics1366.headingFontSize === '26px',
      subtitleExact: metrics1366.pageSubtitle === 'Manage kiosks, department assignments, and ticket printing.',
      fourSummaryCards: metrics1366.summaryCards.length === 4,
      serverAddressVisible: Boolean(metrics1366.serverAddress),
      zeroHorizontalOverflow1366: !metrics1366.hasHorizontalOverflow,
      zeroHorizontalOverflow1920: !metrics1920.hasHorizontalOverflow,
      credentialsMasked: metrics1366.cards.every(c => c.passMasked),
      editModalFunctional: Boolean(editModalMetrics && editModalMetrics.isVisible),
      actionTouchTargetsValid: metrics1366.cards.every(c => c.actionBtns.every(b => b.interactive))
    }
  };

  fs.writeFileSync(
    path.join(ARTIFACTS_DIR, 'dispensers_verification_report.json'),
    JSON.stringify(report, null, 2)
  );

  console.log('✅ Ticket Dispensers verification complete!');
  win.close();
  app.quit();
  process.exit(0);
});
