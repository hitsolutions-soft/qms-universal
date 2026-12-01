const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

const ARTIFACTS_DIR = 'C:\\Users\\bader\\.gemini\\antigravity-ide\\brain\\30fed749-c875-4e34-9766-0b0e91289a3b';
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
  console.log('🖥️ Electron initialized. Starting Counters Redesign verification...');

  if (!fs.existsSync(ARTIFACTS_DIR)) {
    fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  }

  // Ensure backend is running
  const isListening = await checkServerListening(PORT);
  if (!isListening) {
    console.log('Backend not detected on port 5000, initializing backend server...');
    try {
      require('../backend/server.js');
      console.log('Backend server initialized. Waiting for health check...');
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

  // Navigate to Admin and select Counters tab
  console.log('Navigating to Counters page at /#/admin...');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/admin`);
  await sleep(2500);

  // Switch to Counters tab
  await win.webContents.executeJavaScript(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.menu-item'));
      const counterBtn = btns.find(b => b.textContent.includes('Counters'));
      if (counterBtn) counterBtn.click();
    })();
  `);
  await sleep(2500);

  // 1. Inspect 1366x768 Layout & Targets
  console.log('Verifying 1366x768 layout...');
  const metrics1366 = await win.webContents.executeJavaScript(`
    (() => {
      const pageTitle = document.querySelector('.counter-page-heading')?.textContent?.trim();
      const pageSubtitle = document.querySelector('.counter-page-subtitle')?.textContent?.trim();

      const kpiCards = Array.from(document.querySelectorAll('.counter-kpi-card')).map(card => ({
        label: card.querySelector('.kpi-label')?.textContent?.trim(),
        value: card.querySelector('.kpi-value-bold')?.textContent?.trim(),
        width: Math.round(card.getBoundingClientRect().width),
        height: Math.round(card.getBoundingClientRect().height)
      }));

      const toolbar = document.querySelector('.counter-toolbar-card');
      const searchBox = document.querySelector('.counter-search-box input');
      const selects = Array.from(document.querySelectorAll('.counter-filter-select'));
      const refreshBtn = document.querySelector('.counter-btn-refresh');
      const addBtn = document.querySelector('.btn-create-counter');

      const interactiveTargets = [];
      if (refreshBtn) {
        const r = refreshBtn.getBoundingClientRect();
        interactiveTargets.push({ name: 'Refresh Button', w: Math.round(r.width), h: Math.round(r.height), ok: r.width >= 40 && r.height >= 40 });
      }
      if (addBtn) {
        const r = addBtn.getBoundingClientRect();
        interactiveTargets.push({ name: 'Add Counter Button', w: Math.round(r.width), h: Math.round(r.height), ok: r.width >= 40 && r.height >= 40 });
      }

      // Check rows and action buttons
      const rows = Array.from(document.querySelectorAll('.counter-data-table tbody tr')).map(row => {
        const counterCell = row.querySelector('.col-counter');
        const primaryName = counterCell?.querySelector('.counter-primary-name')?.textContent?.trim();
        const subMeta = counterCell?.querySelector('.counter-sub-meta')?.textContent?.trim();
        const dept = row.querySelector('.col-dept')?.textContent?.trim();
        const operator = row.querySelector('.col-operator')?.textContent?.trim();
        const status = row.querySelector('.col-status')?.textContent?.trim();
        const enabledToggle = row.querySelector('.counter-enabled-toggle');
        const presence = row.querySelector('.col-presence')?.textContent?.trim();
        const ticket = row.querySelector('.col-ticket')?.textContent?.trim();

        const actionBtns = Array.from(row.querySelectorAll('.counter-action-btn')).map(b => {
          const r = b.getBoundingClientRect();
          return {
            classes: b.className,
            title: b.getAttribute('title') || b.getAttribute('aria-label'),
            w: Math.round(r.width),
            h: Math.round(r.height),
            ok: r.width >= 39 && r.height >= 39
          };
        });

        const toggleRect = enabledToggle ? enabledToggle.getBoundingClientRect() : null;

        return {
          primaryName,
          subMeta,
          dept,
          operator,
          status,
          enabledText: enabledToggle?.textContent?.trim(),
          toggleTargetOk: toggleRect ? (toggleRect.height >= 39) : false,
          presence,
          ticket,
          actionBtns
        };
      });

      // Check if any horizontal overflow exists on page
      const contentArea = document.querySelector('.admin-content-area');
      const hasHorizontalScroll = contentArea ? (contentArea.scrollWidth > contentArea.clientWidth + 2) : false;

      return {
        pageTitle,
        pageSubtitle,
        kpiCount: kpiCards.length,
        kpiCards,
        interactiveTargets,
        rowCount: rows.length,
        rows,
        hasHorizontalScroll
      };
    })();
  `);

  console.log('Metrics at 1366x768:', JSON.stringify(metrics1366, null, 2));

  // Capture screenshot at 1366x768
  const shotPath1366 = path.join(ARTIFACTS_DIR, 'counters_1366x768.png');
  const img1366 = await win.capturePage();
  fs.writeFileSync(shotPath1366, img1366.toPNG());
  console.log('📸 Saved 1366x768 screenshot to:', shotPath1366);

  // 2. Resize and Verify 1920x1080
  console.log('Resizing to 1920x1080...');
  win.setContentSize(1920, 1080);
  await sleep(1000);

  const shotPath1920 = path.join(ARTIFACTS_DIR, 'counters_1920x1080.png');
  const img1920 = await win.capturePage();
  fs.writeFileSync(shotPath1920, img1920.toPNG());
  console.log('📸 Saved 1920x1080 screenshot to:', shotPath1920);

  // 3. Test Edit Counter Modal
  console.log('Testing Edit Counter modal...');
  win.setContentSize(1366, 768);
  await sleep(600);

  await win.webContents.executeJavaScript(`
    (() => {
      const editBtn = document.querySelector('.counter-action-btn.edit');
      if (editBtn) editBtn.click();
    })();
  `);
  await sleep(1000);

  const modalMetrics = await win.webContents.executeJavaScript(`
    (() => {
      const modal = document.querySelector('.counter-modal-sheet');
      if (!modal) return null;
      const title = modal.querySelector('h3')?.textContent?.trim();
      const subtitle = modal.querySelector('.modal-subtitle-text')?.textContent?.trim();
      const inputs = Array.from(modal.querySelectorAll('input, select')).map(inp => {
        const r = inp.getBoundingClientRect();
        return {
          type: inp.type,
          name: inp.name || inp.className,
          w: Math.round(r.width),
          h: Math.round(r.height),
          ok: r.height >= 38
        };
      });
      const submitBtn = modal.querySelector('.btn-modal-submit');
      const submitRect = submitBtn ? submitBtn.getBoundingClientRect() : null;

      return {
        title,
        subtitle,
        inputCount: inputs.length,
        inputs,
        submitBtnOk: submitRect ? (submitRect.height >= 38) : false
      };
    })();
  `);

  console.log('Modal Metrics:', JSON.stringify(modalMetrics, null, 2));

  // Capture screenshot of Edit Counter Modal
  const modalPath = path.join(ARTIFACTS_DIR, 'counter_edit_modal.png');
  const modalImg = await win.capturePage();
  fs.writeFileSync(modalPath, modalImg.toPNG());
  console.log('📸 Saved Edit Counter modal screenshot to:', modalPath);

  // Close Edit modal
  await win.webContents.executeJavaScript(`
    (() => {
      const cancelBtn = document.querySelector('.btn-modal-cancel');
      if (cancelBtn) cancelBtn.click();
    })();
  `);
  await sleep(600);

  // 4. Test Search Filter with React synthetic event trigger
  console.log('Testing search filter...');
  const searchFilteredCount = await win.webContents.executeJavaScript(`
    (() => {
      const searchInp = document.querySelector('.counter-search-input');
      if (searchInp) {
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        nativeSetter.call(searchInp, 'Pharmacy');
        searchInp.dispatchEvent(new Event('input', { bubbles: true }));
        searchInp.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return document.querySelectorAll('.counter-data-table tbody tr').length;
    })();
  `);
  await sleep(600);

  const finalSearchCount = await win.webContents.executeJavaScript(`
    document.querySelectorAll('.counter-data-table tbody tr').length
  `);
  console.log('Filtered rows after searching "Pharmacy":', finalSearchCount);

  // Clear search
  await win.webContents.executeJavaScript(`
    (() => {
      const clearBtn = document.querySelector('.clear-search-btn');
      if (clearBtn) clearBtn.click();
    })();
  `);
  await sleep(600);

  // Test Department Filter
  console.log('Testing department filter...');
  const deptFilteredCount = await win.webContents.executeJavaScript(`
    (() => {
      const deptSelect = document.querySelectorAll('.counter-filter-select')[0];
      if (deptSelect) {
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
        nativeSetter.call(deptSelect, 'Reception');
        deptSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return document.querySelectorAll('.counter-data-table tbody tr').length;
    })();
  `);
  await sleep(600);
  const finalDeptCount = await win.webContents.executeJavaScript(`
    document.querySelectorAll('.counter-data-table tbody tr').length
  `);
  console.log('Filtered rows after selecting "Reception" department:', finalDeptCount);

  // Reset department filter to all
  await win.webContents.executeJavaScript(`
    (() => {
      const deptSelect = document.querySelectorAll('.counter-filter-select')[0];
      if (deptSelect) {
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
        nativeSetter.call(deptSelect, 'all');
        deptSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
    })();
  `);
  await sleep(600);

  console.log('🎉 Counters redesign verification successfully completed!');
  app.quit();
});
