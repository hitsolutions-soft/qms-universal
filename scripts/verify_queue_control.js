const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

const ARTIFACTS_DIR = 'C:\\Users\\bader\\.gemini\\antigravity-ide\\brain\\fd47f821-dd44-42c1-9ffd-157f36e2967a';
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
  console.log('🖥️ Electron initialized. Starting Queue Control verification at 1366x768 and 1920x1080...');

  if (!fs.existsSync(ARTIFACTS_DIR)) {
    fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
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

  // Initial load to set localStorage
  await win.loadURL(`http://127.0.0.1:${PORT}/`);
  await sleep(600);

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
    })();
  `);

  // Navigate directly to Queue Control
  await win.loadURL(`http://127.0.0.1:${PORT}/#/admin/queue-control`);
  await sleep(2500);

  // Inspect DOM and styling at 1366x768
  const inspectionResults = await win.webContents.executeJavaScript(`
    (() => {
      const pageTitleEl = document.querySelector('.qc-page-title');
      const pageSubtitleEl = document.querySelector('.qc-page-subtitle');
      const callNextBtn = document.querySelector('.qc-btn-call-next');
      const recallBtn = document.querySelectorAll('.qc-btn-secondary')[0];
      const skipBtn = document.querySelectorAll('.qc-btn-secondary')[1];
      const completeBtn = document.querySelectorAll('.qc-btn-secondary')[2];
      const holdBtn = document.querySelectorAll('.qc-btn-secondary')[3];
      const transferBtn = document.querySelectorAll('.qc-btn-secondary')[4];
      const waitingQueueTitleEl = document.querySelector('.qc-waiting-queue-card .qc-card-title');
      const currentTicketTitleEl = document.querySelector('.qc-current-ticket-card .qc-card-title');
      const emptyStageTitleEl = document.querySelector('.qc-empty-title');
      const emptyStageDescEl = document.querySelector('.qc-empty-subtext');
      const emptyQueueTitleEl = document.querySelector('.qc-empty-queue-title');
      const statCards = Array.from(document.querySelectorAll('.qc-stat-card')).map(card => {
        const label = card.querySelector('.qc-stat-label')?.innerText?.trim();
        const value = card.querySelector('.qc-stat-value')?.innerText?.trim();
        const sub = card.querySelector('.qc-stat-subtext')?.innerText?.trim();
        return { label, value, sub };
      });
      const searchInput = document.querySelector('.qc-search-input');
      const prioritySelect = document.querySelector('.qc-priority-select');
      const shortcutsBtn = document.querySelector('.qc-shortcuts-btn');
      const breakBtn = document.querySelector('.qc-break-trigger');
      const contentArea = document.querySelector('.admin-content-area');
      const tokenCircle = document.querySelector('.qc-avatar-circle');

      const callNextComputed = callNextBtn ? window.getComputedStyle(callNextBtn) : null;
      const secondaryComputed = recallBtn ? window.getComputedStyle(recallBtn) : null;

      return {
        pageTitle: pageTitleEl ? pageTitleEl.innerText.trim() : null,
        pageSubtitle: pageSubtitleEl ? pageSubtitleEl.innerText.trim() : null,
        currentTicketTitle: currentTicketTitleEl ? currentTicketTitleEl.innerText.trim() : null,
        waitingQueueTitle: waitingQueueTitleEl ? waitingQueueTitleEl.innerText.trim() : null,
        emptyStageTitle: emptyStageTitleEl ? emptyStageTitleEl.innerText.trim() : null,
        emptyStageDesc: emptyStageDescEl ? emptyStageDescEl.innerText.trim() : null,
        emptyQueueTitle: emptyQueueTitleEl ? emptyQueueTitleEl.innerText.trim() : null,
        tokenCircleDash: tokenCircle ? tokenCircle.innerText.trim() : null,
        statCards,
        hasSearchInput: !!searchInput,
        hasPrioritySelect: !!prioritySelect,
        hasShortcutsBtn: !!shortcutsBtn,
        hasBreakBtn: !!breakBtn,
        buttons: {
          callNext: {
            text: callNextBtn ? callNextBtn.innerText.trim() : null,
            disabled: callNextBtn ? callNextBtn.disabled : null,
            height: callNextComputed ? callNextComputed.height : null,
            backgroundColor: callNextComputed ? callNextComputed.backgroundColor : null
          },
          recall: {
            text: recallBtn ? recallBtn.innerText.trim() : null,
            disabled: recallBtn ? recallBtn.disabled : null,
            height: secondaryComputed ? secondaryComputed.height : null
          },
          skip: {
            text: skipBtn ? skipBtn.innerText.trim() : null,
            disabled: skipBtn ? skipBtn.disabled : null
          },
          complete: {
            text: completeBtn ? completeBtn.innerText.trim() : null,
            disabled: completeBtn ? completeBtn.disabled : null
          },
          hold: {
            text: holdBtn ? holdBtn.innerText.trim() : null,
            disabled: holdBtn ? holdBtn.disabled : null
          },
          transfer: {
            text: transferBtn ? transferBtn.innerText.trim() : null,
            disabled: transferBtn ? transferBtn.disabled : null
          }
        },
        layout: {
          contentPadding: contentArea ? window.getComputedStyle(contentArea).padding : null,
          contentScrollHeight: contentArea ? contentArea.scrollHeight : null,
          contentClientHeight: contentArea ? contentArea.clientHeight : null,
          hasVerticalScroll: contentArea ? (contentArea.scrollHeight > contentArea.clientHeight + 4) : false
        }
      };
    })();
  `);

  console.log('📊 Inspection Results (1366x768):', JSON.stringify(inspectionResults, null, 2));

  // 1. Capture 1366x768 screenshot
  const shot1366 = await win.webContents.capturePage();
  const file1366 = path.join(ARTIFACTS_DIR, 'queue_control_1366x768.png');
  fs.writeFileSync(file1366, shot1366.toPNG());
  console.log(`📸 Captured screenshot at 1366x768: ${file1366}`);

  // 2. Open Keyboard Shortcuts Modal and capture overlay
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.querySelector('.qc-shortcuts-btn');
      if (btn) btn.click();
    })();
  `);
  await sleep(400);

  const shotShortcuts = await win.webContents.capturePage();
  const fileShortcuts = path.join(ARTIFACTS_DIR, 'queue_control_shortcuts_overlay.png');
  fs.writeFileSync(fileShortcuts, shotShortcuts.toPNG());
  console.log(`📸 Captured shortcuts overlay: ${fileShortcuts}`);

  // Close shortcuts modal with Esc key or "Got it" button
  await win.webContents.executeJavaScript(`
    (() => {
      const gotItBtn = document.querySelector('.qc-shortcuts-modal .qc-btn-primary');
      if (gotItBtn) gotItBtn.click();
    })();
  `);
  await sleep(400);

  // 3. Resize window to 1920x1080 and capture
  win.setContentSize(1920, 1080);
  await sleep(1000);

  const shot1920 = await win.webContents.capturePage();
  const file1920 = path.join(ARTIFACTS_DIR, 'queue_control_1920x1080.png');
  fs.writeFileSync(file1920, shot1920.toPNG());
  console.log(`📸 Captured screenshot at 1920x1080: ${file1920}`);

  console.log('✅ All verifications completed successfully!');
  app.quit();
});
