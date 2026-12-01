const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

const CONVERSATION_ID = 'd0e22cf3-f065-433b-9f34-e535fb74740b';
const ARTIFACTS_DIR = path.join('C:\\Users\\bader\\.gemini\\antigravity-ide\\brain', CONVERSATION_ID);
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
  console.log('🖥️ Electron initialized. Starting Waiting Displays redesign verification...');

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
    console.log(`[Renderer Console] ${message}`);
  });

  win.setContentSize(1366, 768);

  // Load app and set admin credentials
  await win.loadURL(`http://127.0.0.1:${PORT}/`);
  await sleep(1000);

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

  console.log('Navigating to Admin Dashboard...');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/admin`);
  await sleep(2500);

  // Click Waiting Displays menu item
  console.log('Clicking "Waiting Displays" navigation tab...');
  const tabClicked = await win.webContents.executeJavaScript(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.menu-item'));
      console.log('Available menu items:', btns.map(b => b.textContent.trim()));
      const waitBtn = btns.find(b => b.textContent.includes('Waiting Displays') || b.textContent.includes('waiting'));
      if (waitBtn) {
        waitBtn.click();
        return true;
      }
      return false;
    })();
  `);
  console.log('Waiting Displays tab clicked:', tabClicked);
  await sleep(2500);

  // Guarantee scroll position ZERO on content container and window
  const scrollZeroReport = await win.webContents.executeJavaScript(`
    (() => {
      const area = document.querySelector('.admin-content-area');
      if (area) {
        area.scrollTop = 0;
        area.scrollLeft = 0;
      }
      const adminMain = document.querySelector('.admin-main');
      if (adminMain) adminMain.scrollTop = 0;
      window.scrollTo(0, 0);
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
      return {
        areaScrollTop: area ? area.scrollTop : 0,
        windowScrollY: window.scrollY
      };
    })();
  `);
  console.log('Scroll position zero verification:', scrollZeroReport);
  await sleep(600);

  // 1. Capture 1366x768 Management Page (Scroll Position 0)
  const shot1366 = await win.webContents.capturePage();
  const path1366 = path.join(ARTIFACTS_DIR, 'waiting_displays_1366x768.png');
  fs.writeFileSync(path1366, shot1366.toPNG());
  console.log(`📸 Saved 1366x768 screenshot (Scroll Pos 0): ${path1366}`);

  // 2. Comprehensive DOM Audit
  const auditReport = await win.webContents.executeJavaScript(`
    (() => {
      const heading = document.querySelector('.wdisp-page-heading')?.textContent?.trim();
      const subtitle = document.querySelector('.wdisp-page-subtitle')?.textContent?.trim();

      // Summary cards
      const summaryCards = Array.from(document.querySelectorAll('.wdisp-summary-card')).map(c => ({
        label: c.querySelector('.wdisp-summary-label')?.textContent?.trim(),
        val: c.querySelector('.wdisp-summary-val')?.textContent?.trim(),
        sub: c.querySelector('.wdisp-summary-sub')?.textContent?.trim()
      }));

      // Server strip
      const serverUrl = document.querySelector('.wdisp-server-url')?.textContent?.trim();
      const serverCopyBtn = !!document.querySelector('.wdisp-btn-copy-server');

      // Toolbar
      const searchBox = !!document.querySelector('.wdisp-search-input');
      const selects = Array.from(document.querySelectorAll('.wdisp-select-control')).map(s => s.value);
      const registerBtn = !!document.querySelector('.wdisp-btn-primary');

      // Device cards
      const cards = Array.from(document.querySelectorAll('.wdisp-device-card')).map(card => {
        const name = card.querySelector('.wdisp-title-name')?.textContent?.trim();
        const id = card.querySelector('.wdisp-title-id')?.textContent?.trim();
        const status = card.querySelector('.wdisp-status-pill')?.textContent?.trim();
        const enabled = card.querySelector('.wdisp-toggle-switch input')?.checked;
        const location = card.querySelector('.wdisp-location-text')?.textContent?.trim();
        const screenType = card.querySelector('.wdisp-type-text')?.textContent?.trim();
        const depts = Array.from(card.querySelectorAll('.wdisp-dept-tag')).map(d => d.textContent.trim());
        const url = card.querySelector('.wdisp-screen-url-link')?.textContent?.trim();
        const actions = Array.from(card.querySelectorAll('.wdisp-card-actions-row button')).map(b => b.textContent.trim());
        return { name, id, status, enabled, location, screenType, depts, url, actions };
      });

      // Check min 40x40 interactive targets
      const interactives = Array.from(document.querySelectorAll(
        '.wdisp-btn-copy-server, .wdisp-btn-view, .wdisp-btn-refresh, .wdisp-btn-primary, .wdisp-toggle-switch, .wdisp-btn-copy-url, .wdisp-btn-action-launch, .wdisp-btn-action-outline, .wdisp-search-input, .wdisp-select-control'
      ));

      const undersized = interactives.filter(el => {
        const rect = el.getBoundingClientRect();
        return rect.width < 39.5 || rect.height < 39.5;
      }).map(el => ({
        tag: el.tagName,
        className: el.className,
        width: el.getBoundingClientRect().width,
        height: el.getBoundingClientRect().height
      }));

      return {
        heading,
        subtitle,
        summaryCards,
        serverUrl,
        serverCopyBtn,
        searchBox,
        selects,
        registerBtn,
        cardsCount: cards.length,
        cards,
        undersizedCount: undersized.length,
        undersizedSample: undersized.slice(0, 5)
      };
    })();
  `);

  console.log('📊 DOM Audit Report:\n', JSON.stringify(auditReport, null, 2));

  // 3. Open Edit Dialog (or Register if no cards)
  console.log('Opening Edit Display dialog...');
  const editOpened = await win.webContents.executeJavaScript(`
    (() => {
      const editBtn = Array.from(document.querySelectorAll('.wdisp-btn-action-outline')).find(b => b.textContent.includes('Edit'));
      if (editBtn) {
        editBtn.click();
        return true;
      }
      const regBtn = document.querySelector('.wdisp-btn-primary');
      if (regBtn) {
        regBtn.click();
        return true;
      }
      return false;
    })();
  `);
  console.log('Edit dialog opened:', editOpened);
  await sleep(1500);

  // Tab 1: General Info
  const shotModalGen = await win.webContents.capturePage();
  const pathModalGen = path.join(ARTIFACTS_DIR, 'waiting_displays_modal_general.png');
  fs.writeFileSync(pathModalGen, shotModalGen.toPNG());
  console.log(`📸 Saved Modal Tab 1 (General Info): ${pathModalGen}`);

  // Tab 2: Departments & Counters
  console.log('Switching to Tab 2: Departments & Counters...');
  await win.webContents.executeJavaScript(`
    (() => {
      const tabs = Array.from(document.querySelectorAll('.wdisp-tab-item'));
      const deptTab = tabs.find(t => t.textContent.includes('Departments'));
      if (deptTab) deptTab.click();
    })();
  `);
  await sleep(800);
  const shotModalDept = await win.webContents.capturePage();
  const pathModalDept = path.join(ARTIFACTS_DIR, 'waiting_displays_modal_departments.png');
  fs.writeFileSync(pathModalDept, shotModalDept.toPNG());
  console.log(`📸 Saved Modal Tab 2 (Departments & Counters): ${pathModalDept}`);

  // Tab 3: Branding & Ticker (Top)
  console.log('Switching to Tab 3: Branding & Ticker...');
  await win.webContents.executeJavaScript(`
    (() => {
      const tabs = Array.from(document.querySelectorAll('.wdisp-tab-item'));
      const brandTab = tabs.find(t => t.textContent.includes('Branding'));
      if (brandTab) brandTab.click();
    })();
  `);
  await sleep(800);
  const shotModalBrand = await win.webContents.capturePage();
  const pathModalBrand = path.join(ARTIFACTS_DIR, 'waiting_displays_modal_branding.png');
  fs.writeFileSync(pathModalBrand, shotModalBrand.toPNG());
  console.log(`📸 Saved Modal Tab 3 (Branding & Ticker): ${pathModalBrand}`);

  // Tab 3 Scrolled to Bottom
  console.log('Scrolling Tab 3 to bottom...');
  await win.webContents.executeJavaScript(`
    (() => {
      const modalBody = document.querySelector('.wdisp-modal-body');
      if (modalBody) {
        modalBody.scrollTop = modalBody.scrollHeight;
      }
    })();
  `);
  await sleep(600);
  const shotModalBrandScrolled = await win.webContents.capturePage();
  const pathModalBrandScrolled = path.join(ARTIFACTS_DIR, 'waiting_displays_modal_branding_scrolled.png');
  fs.writeFileSync(pathModalBrandScrolled, shotModalBrandScrolled.toPNG());
  console.log(`📸 Saved Modal Tab 3 Scrolled to Bottom: ${pathModalBrandScrolled}`);

  // Tab 4: LAN & TV Link
  console.log('Switching to Tab 4: LAN & TV Link...');
  await win.webContents.executeJavaScript(`
    (() => {
      const tabs = Array.from(document.querySelectorAll('.wdisp-tab-item'));
      const lanTab = tabs.find(t => t.textContent.includes('LAN'));
      if (lanTab) lanTab.click();
    })();
  `);
  await sleep(800);
  const shotModalLan = await win.webContents.capturePage();
  const pathModalLan = path.join(ARTIFACTS_DIR, 'waiting_displays_modal_lan_link.png');
  fs.writeFileSync(pathModalLan, shotModalLan.toPNG());
  console.log(`📸 Saved Modal Tab 4 (LAN & TV Link): ${pathModalLan}`);

  // Close Modal (Cancel / Close button — read only)
  console.log('Closing modal...');
  await win.webContents.executeJavaScript(`
    (() => {
      const cancelBtn = document.querySelector('.wdisp-btn-modal-cancel, .wdisp-modal-close-btn');
      if (cancelBtn) cancelBtn.click();
    })();
  `);
  await sleep(800);

  // 4. Standalone QR Code Dialog
  console.log('Opening standalone QR Code modal...');
  const qrOpened = await win.webContents.executeJavaScript(`
    (() => {
      const qrBtn = Array.from(document.querySelectorAll('.wdisp-btn-action-outline')).find(b => b.textContent.includes('QR Code'));
      if (qrBtn) {
        qrBtn.click();
        return true;
      }
      return false;
    })();
  `);
  console.log('QR Code dialog opened:', qrOpened);
  await sleep(1000);

  const shotQr = await win.webContents.capturePage();
  const pathQr = path.join(ARTIFACTS_DIR, 'waiting_displays_qr_dialog.png');
  fs.writeFileSync(pathQr, shotQr.toPNG());
  console.log(`📸 Saved QR Code Dialog: ${pathQr}`);

  // Close QR Dialog
  await win.webContents.executeJavaScript(`
    (() => {
      const closeBtn = document.querySelector('.wdisp-modal-card .wdisp-btn-modal-cancel, .wdisp-modal-card .wdisp-modal-close-btn');
      if (closeBtn) closeBtn.click();
    })();
  `);
  await sleep(800);

  // 5. Standalone Delete Confirmation Dialog
  console.log('Opening Delete confirmation dialog...');
  const delOpened = await win.webContents.executeJavaScript(`
    (() => {
      const delBtn = Array.from(document.querySelectorAll('.wdisp-btn-action-outline.danger')).find(b => b.textContent.includes('Delete'));
      if (delBtn) {
        delBtn.click();
        return true;
      }
      return false;
    })();
  `);
  console.log('Delete dialog opened:', delOpened);
  await sleep(1000);

  const shotDel = await win.webContents.capturePage();
  const pathDel = path.join(ARTIFACTS_DIR, 'waiting_displays_delete_dialog.png');
  fs.writeFileSync(pathDel, shotDel.toPNG());
  console.log(`📸 Saved Delete Dialog: ${pathDel}`);

  // Cancel Delete Dialog without deleting
  await win.webContents.executeJavaScript(`
    (() => {
      const cancelBtn = document.querySelector('.wdisp-modal-card .wdisp-btn-modal-cancel, .wdisp-modal-card .wdisp-modal-close-btn');
      if (cancelBtn) cancelBtn.click();
    })();
  `);
  await sleep(800);

  // 6. Test Narrower Width (1100x768) for Deliberate 2-Row Toolbar
  console.log('Resizing to 1100x768 to verify deliberate 2-row toolbar layout...');
  win.setContentSize(1100, 768);
  await sleep(1200);

  const toolbarRowsAudit = await win.webContents.executeJavaScript(`
    (() => {
      const leftRect = document.querySelector('.wdisp-toolbar-left')?.getBoundingClientRect();
      const rightRect = document.querySelector('.wdisp-toolbar-right')?.getBoundingClientRect();
      const isTwoRows = leftRect && rightRect && Math.abs(leftRect.top - rightRect.top) > 15;
      return {
        leftTop: leftRect?.top,
        rightTop: rightRect?.top,
        leftBottom: leftRect?.bottom,
        rightBottom: rightRect?.bottom,
        isTwoRows
      };
    })();
  `);
  console.log('Toolbar 2-row audit at 1100px:', toolbarRowsAudit);

  const shotNarrow = await win.webContents.capturePage();
  const pathNarrow = path.join(ARTIFACTS_DIR, 'waiting_displays_narrow_toolbar.png');
  fs.writeFileSync(pathNarrow, shotNarrow.toPNG());
  console.log(`📸 Saved Narrow Toolbar (2-row) screenshot: ${pathNarrow}`);

  // 7. Resize to 1920x1080 and Capture Full HD (Scroll Position 0)
  console.log('Resizing to 1920x1080 Full HD...');
  win.setContentSize(1920, 1080);
  await sleep(1500);

  await win.webContents.executeJavaScript(`
    (() => {
      const area = document.querySelector('.admin-content-area');
      if (area) area.scrollTop = 0;
      window.scrollTo(0, 0);
    })();
  `);
  await sleep(400);

  const shot1920 = await win.webContents.capturePage();
  const path1920 = path.join(ARTIFACTS_DIR, 'waiting_displays_1920x1080.png');
  fs.writeFileSync(path1920, shot1920.toPNG());
  console.log(`📸 Saved 1920x1080 screenshot (Scroll Pos 0): ${path1920}`);

  console.log('🎉 Verification completed successfully!');
  app.quit();
});
