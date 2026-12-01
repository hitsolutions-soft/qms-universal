const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

const ARTIFACTS_DIR = 'C:\\Users\\bader\\.gemini\\antigravity-ide\\brain\\6402b6f6-4585-4a92-b9d2-1bf595d16d58';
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
  console.log('🖥️ Electron initialized. Starting Departments Redesign verification...');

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

  // Initial load to authenticate in localStorage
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

  // Navigate directly to Admin and select Departments tab
  console.log('Navigating to Departments page at /#/admin...');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/admin`);
  await sleep(2000);

  await win.webContents.executeJavaScript(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.menu-item'));
      const deptBtn = btns.find(b => b.textContent.includes('Departments'));
      if (deptBtn) deptBtn.click();
    })();
  `);
  await sleep(2000);

  // 1. Inspect 1366x768 Layout & Targets
  const metrics1366 = await win.webContents.executeJavaScript(`
    (() => {
      const pageTitle = document.querySelector('.dept-page-heading')?.textContent?.trim();
      const pageSubtitle = document.querySelector('.dept-page-subtitle')?.textContent?.trim();

      const kpiCards = Array.from(document.querySelectorAll('.dept-kpi-card')).map(card => ({
        label: card.querySelector('.kpi-label')?.textContent?.trim(),
        val: card.querySelector('.kpi-value-huge')?.textContent?.trim(),
        note: card.querySelector('.kpi-secondary-note')?.textContent?.trim(),
        rect: {
          w: Math.round(card.getBoundingClientRect().width),
          h: Math.round(card.getBoundingClientRect().height)
        }
      }));

      const searchInput = document.querySelector('.dept-search-input');
      const searchRect = searchInput ? searchInput.getBoundingClientRect() : null;

      const filterSelects = Array.from(document.querySelectorAll('.dept-filter-select')).map(s => {
        const r = s.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height) };
      });

      const refreshBtn = document.querySelector('.dept-btn-refresh');
      const refreshRect = refreshBtn ? refreshBtn.getBoundingClientRect() : null;

      const addBtn = document.querySelector('.btn-create-dept');
      const addRect = addBtn ? addBtn.getBoundingClientRect() : null;

      // Table action targets
      const statusPill = document.querySelector('.dept-status-toggle-btn');
      const statusRect = statusPill ? statusPill.getBoundingClientRect() : null;

      const controlBtns = Array.from(document.querySelectorAll('.dept-btn-control')).map(b => {
        const r = b.getBoundingClientRect();
        return { title: b.getAttribute('title') || b.getAttribute('aria-label'), w: Math.round(r.width), h: Math.round(r.height) };
      });

      const tableScroll = document.querySelector('.dept-table-scroll');
      const table = document.querySelector('.dept-data-table');
      const tableCard = document.querySelector('.dept-table-card');
      const tableScrollRect = tableScroll ? tableScroll.getBoundingClientRect() : null;
      const tableRect = table ? table.getBoundingClientRect() : null;
      const tableCardRect = tableCard ? tableCard.getBoundingClientRect() : null;
      const hasHorizontalScrollbar = tableScroll ? (tableScroll.scrollWidth > tableScroll.clientWidth) : false;

      const actionBtns = Array.from(document.querySelectorAll('.dept-btn-action')).map(b => {
        const r = b.getBoundingClientRect();
        return { 
          title: b.getAttribute('title') || b.getAttribute('aria-label'), 
          w: Math.round(r.width), 
          h: Math.round(r.height),
          left: Math.round(r.left),
          right: Math.round(r.right),
          fullyVisibleInCard: tableCardRect ? (r.right <= tableCardRect.right) : true,
          fullyVisibleInWindow: r.right <= window.innerWidth
        };
      });

      const tableRows = document.querySelectorAll('.dept-data-table tbody tr').length;

      return {
        pageTitle,
        pageSubtitle,
        kpiCards,
        tableWidth: tableRect ? Math.round(tableRect.width) : null,
        cardWidth: tableCardRect ? Math.round(tableCardRect.width) : null,
        hasHorizontalScrollbar,
        searchSize: searchRect ? { w: Math.round(searchRect.width), h: Math.round(searchRect.height) } : null,
        filterSelects,
        refreshSize: refreshRect ? { w: Math.round(refreshRect.width), h: Math.round(refreshRect.height) } : null,
        addBtnSize: addRect ? { w: Math.round(addRect.width), h: Math.round(addRect.height) } : null,
        statusPillSize: statusRect ? { w: Math.round(statusRect.width), h: Math.round(statusRect.height) } : null,
        controlBtns,
        actionBtns,
        tableRows,
        bodyFont: window.getComputedStyle(document.body).fontFamily
      };
    })();
  `);

  console.log('1366x768 Inspection Results:', JSON.stringify(metrics1366, null, 2));

  // Capture 1366x768 Departments Page
  const shot1366Path = path.join(ARTIFACTS_DIR, 'departments_1366x768.png');
  const img1366 = await win.capturePage();
  fs.writeFileSync(shot1366Path, img1366.toPNG());
  console.log('✅ Captured 1366x768 screenshot:', shot1366Path);

  // 2. Open Add / Edit Modal and Inspect
  console.log('Opening Add Department Modal...');
  await win.webContents.executeJavaScript(`
    document.querySelector('.btn-create-dept')?.click();
  `);
  await sleep(600);

  const modalMetrics = await win.webContents.executeJavaScript(`
    (() => {
      const modal = document.querySelector('.dept-modal-card');
      const heading = modal?.querySelector('.modal-heading')?.textContent?.trim();
      const subheading = modal?.querySelector('.modal-subheading')?.textContent?.trim();
      const fields = Array.from(modal?.querySelectorAll('.dept-field-label') || []).map(l => l.textContent.trim());
      const presetChips = Array.from(modal?.querySelectorAll('.preset-chip') || []).map(c => c.textContent.trim());
      const colorSwatches = (modal?.querySelectorAll('.color-swatch') || []).length;
      const submitBtn = modal?.querySelector('.dept-btn-submit');
      const cancelBtn = modal?.querySelector('.dept-btn-cancel');
      const closeBtn = modal?.querySelector('.modal-close-btn');

      const prefixHintEl = Array.from(modal?.querySelectorAll('.dept-field-hint') || []).find(h => h.textContent.includes('Prefix'));
      const prefixHintText = prefixHintEl ? prefixHintEl.textContent.trim() : null;

      const waitChipsRow = modal?.querySelector('.preset-chips-row');
      const waitGridCols = waitChipsRow ? window.getComputedStyle(waitChipsRow).gridTemplateColumns.split(' ').length : null;
      const chipTops = Array.from(new Set(Array.from(modal?.querySelectorAll('.preset-chip') || []).map(c => Math.round(c.getBoundingClientRect().top))));

      const colorsRow = modal?.querySelector('.preset-colors-row');
      const colorGridCols = colorsRow ? window.getComputedStyle(colorsRow).gridTemplateColumns.split(' ').length : null;
      const swatchTops = Array.from(new Set(Array.from(modal?.querySelectorAll('.color-swatch') || []).map(c => Math.round(c.getBoundingClientRect().top))));

      const contentArea = document.querySelector('.admin-content-area');
      const modalFooter = modal?.querySelector('.dept-modal-footer');
      const footerRect = modalFooter ? modalFooter.getBoundingClientRect() : null;

      const chipSizes = Array.from(modal?.querySelectorAll('.preset-chip') || []).map(c => {
        const r = c.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height), meets40: r.width >= 40 && r.height >= 40 };
      });

      const swatchSizes = Array.from(modal?.querySelectorAll('.color-swatch') || []).map(s => {
        const r = s.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height), meets40: r.width >= 40 && r.height >= 40 };
      });

      return {
        isOpen: Boolean(modal),
        heading,
        subheading,
        fields,
        prefixHintText,
        waitGrid: {
          columns: waitGridCols,
          rowCount: chipTops.length,
          chipCount: presetChips.length,
          allMeet40: chipSizes.every(c => c.meets40),
          chipSizes
        },
        colorGrid: {
          columns: colorGridCols,
          rowCount: swatchTops.length,
          swatchCount: colorSwatches,
          allMeet40: swatchSizes.every(s => s.meets40),
          swatchSizes
        },
        scrollLock: {
          bodyOverflow: document.body.style.overflow,
          contentAreaOverflow: contentArea ? contentArea.style.overflow : null,
          backgroundPageLocked: document.body.style.overflow === 'hidden' && contentArea?.style.overflow === 'hidden'
        },
        footerVisibility: {
          isInsideWindow: footerRect ? (footerRect.bottom <= window.innerHeight) : false,
          footerBottom: footerRect ? Math.round(footerRect.bottom) : null,
          windowHeight: window.innerHeight,
          submitBtnSize: submitBtn ? { w: Math.round(submitBtn.getBoundingClientRect().width), h: Math.round(submitBtn.getBoundingClientRect().height) } : null,
          cancelBtnSize: cancelBtn ? { w: Math.round(cancelBtn.getBoundingClientRect().width), h: Math.round(cancelBtn.getBoundingClientRect().height) } : null
        },
        closeBtnSize: closeBtn ? { w: Math.round(closeBtn.getBoundingClientRect().width), h: Math.round(closeBtn.getBoundingClientRect().height) } : null
      };
    })();
  `);

  console.log('Modal Inspection Results:', JSON.stringify(modalMetrics, null, 2));

  const modalPath = path.join(ARTIFACTS_DIR, 'departments_modal_1366x768.png');
  const imgModal = await win.capturePage();
  fs.writeFileSync(modalPath, imgModal.toPNG());
  console.log('✅ Captured Modal screenshot:', modalPath);

  // Close add modal
  await win.webContents.executeJavaScript(`
    document.querySelector('.modal-close-btn')?.click();
  `);
  await sleep(500);

  // 2b. Test Edit Modal (pre-populated data)
  console.log('Testing Edit Department Modal...');
  await win.webContents.executeJavaScript(`
    document.querySelector('.dept-btn-action.edit')?.click();
  `);
  await sleep(600);

  const editModalPath = path.join(ARTIFACTS_DIR, 'departments_edit_modal_1366x768.png');
  const imgEditModal = await win.capturePage();
  fs.writeFileSync(editModalPath, imgEditModal.toPNG());
  console.log('✅ Captured Edit Modal screenshot:', editModalPath);

  // Close edit modal
  await win.webContents.executeJavaScript(`
    document.querySelector('.modal-close-btn')?.click();
  `);
  await sleep(500);

  // 3. Test Delete Modal
  console.log('Testing Delete Confirmation Modal...');
  await win.webContents.executeJavaScript(`
    document.querySelector('.dept-btn-action.delete')?.click();
  `);
  await sleep(600);

  const deleteModalPath = path.join(ARTIFACTS_DIR, 'departments_delete_modal.png');
  const imgDeleteModal = await win.capturePage();
  fs.writeFileSync(deleteModalPath, imgDeleteModal.toPNG());
  console.log('✅ Captured Delete Modal screenshot:', deleteModalPath);

  // Cancel delete modal
  await win.webContents.executeJavaScript(`
    document.querySelector('.dept-btn-cancel')?.click();
  `);
  await sleep(400);

  // 4. Test Long Department Name Layout (Simulation in DOM)
  console.log('Testing Long Department Name layout at 1366x768...');
  await win.webContents.executeJavaScript(`
    (() => {
      const firstHeading = document.querySelector('.dept-name-heading');
      if (firstHeading) {
        firstHeading.dataset.original = firstHeading.textContent;
        firstHeading.textContent = 'Cardiovascular & Thoracic Surgery Comprehensive Clinic (OPD Ward-C)';
      }
    })();
  `);
  await sleep(400);

  const longNamePath = path.join(ARTIFACTS_DIR, 'departments_long_name_1366x768.png');
  const imgLong = await win.capturePage();
  fs.writeFileSync(longNamePath, imgLong.toPNG());
  console.log('✅ Captured Long Name screenshot:', longNamePath);

  // Restore original name
  await win.webContents.executeJavaScript(`
    (() => {
      const firstHeading = document.querySelector('.dept-name-heading');
      if (firstHeading && firstHeading.dataset.original) {
        firstHeading.textContent = firstHeading.dataset.original;
      }
    })();
  `);
  await sleep(300);

  // 5. Switch to 1920x1080
  console.log('Resizing window to 1920x1080...');
  win.setContentSize(1920, 1080);
  await sleep(1000);

  const shot1920Path = path.join(ARTIFACTS_DIR, 'departments_1920x1080.png');
  const img1920 = await win.capturePage();
  fs.writeFileSync(shot1920Path, img1920.toPNG());
  console.log('✅ Captured 1920x1080 screenshot:', shot1920Path);

  // 6. Check Dashboard & Queue Control Preservation (No Regressions)
  console.log('Verifying Dashboard preservation...');
  await win.webContents.executeJavaScript(`
    (() => {
      const btns = Array.from(document.querySelectorAll('.menu-item'));
      const dBtn = btns.find(b => b.textContent.includes('Dashboard'));
      if (dBtn) dBtn.click();
    })();
  `);
  await sleep(1500);

  const dashboardPreserved = await win.webContents.executeJavaScript(`
    (() => {
      const root = document.querySelector('.qms-dashboard-root');
      const heading = document.querySelector('.qms-page-heading')?.textContent?.trim();
      const kpis = document.querySelectorAll('.qms-kpi-card').length;
      return { hasRoot: Boolean(root), heading, kpiCount: kpis };
    })();
  `);
  console.log('Dashboard Preservation Check:', JSON.stringify(dashboardPreserved, null, 2));

  console.log('Verifying Queue Control preservation...');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/admin/queue-control`);
  await sleep(1500);

  const queueControlPreserved = await win.webContents.executeJavaScript(`
    (() => {
      const root = document.querySelector('.qms-queue-control-root');
      const heading = document.querySelector('.qc-page-title')?.textContent?.trim();
      const callNext = document.querySelector('.qc-btn-call-next');
      return { hasRoot: Boolean(root), heading, hasCallNext: Boolean(callNext) };
    })();
  `);
  console.log('Queue Control Preservation Check:', JSON.stringify(queueControlPreserved, null, 2));

  // Save report
  const finalReport = {
    timestamp: new Date().toISOString(),
    metrics1366,
    modalMetrics,
    dashboardPreserved,
    queueControlPreserved,
    allTargetsMeet40px: (
      metrics1366.searchSize?.h >= 40 &&
      metrics1366.refreshSize?.w >= 40 && metrics1366.refreshSize?.h >= 40 &&
      metrics1366.addBtnSize?.h >= 40 &&
      metrics1366.statusPillSize?.h >= 40 &&
      metrics1366.controlBtns.every(b => b.w >= 40 && b.h >= 40) &&
      metrics1366.actionBtns.every(b => b.w >= 40 && b.h >= 40) &&
      (modalMetrics.footerVisibility?.submitBtnSize?.h >= 40 || modalMetrics.submitBtnSize?.h >= 40) &&
      (modalMetrics.footerVisibility?.cancelBtnSize?.h >= 40 || modalMetrics.cancelBtnSize?.h >= 40) &&
      modalMetrics.closeBtnSize?.w >= 40 && modalMetrics.closeBtnSize?.h >= 40 &&
      modalMetrics.waitGrid?.allMeet40 &&
      modalMetrics.colorGrid?.allMeet40
    )
  };

  fs.writeFileSync(
    path.join(ARTIFACTS_DIR, 'departments_verification_report.json'),
    JSON.stringify(finalReport, null, 2)
  );

  console.log('🎉 Verification completed successfully. All targets meet 40px:', finalReport.allTargetsMeet40px);
  app.quit();
});
