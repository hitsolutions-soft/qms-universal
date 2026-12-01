const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const jwt = require('../backend/node_modules/jsonwebtoken');

const ARTIFACTS_DIR = 'C:\\Users\\bader\\.gemini\\antigravity-ide\\brain\\e89801f3-213c-4668-a839-112cd9aa3c59';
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
  console.log('🖥️ Electron initialized. Starting actual native Electron window verification...');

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

  // Initial navigation to set localStorage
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

  // Navigate to Admin Dashboard
  await win.loadURL(`http://127.0.0.1:${PORT}/#/admin/dashboard`);
  await sleep(2500);

  // Helper to read metrics safely inside IIFE
  const readMetrics = async () => {
    return await win.webContents.executeJavaScript(`
      (() => {
        const headingEl = document.querySelector('.qms-page-heading');
        const secondaryNotes = Array.from(document.querySelectorAll('.kpi-secondary-note')).map(el => el.innerText);
        const tableFooterEl = document.querySelector('.table-footer-note');
        const navGroupEl = document.querySelector('.nav-group-heading');
        const sidebarEl = document.querySelector('.admin-sidebar');
        const headerEl = document.querySelector('.admin-header-theme');
        const hospitalNameEl = document.querySelector('.hospital-name-theme');
        const userNameEl = document.querySelector('.header-user-name');
        const statusEl = document.querySelector('.status-indicator-theme');

        return {
          devicePixelRatio: window.devicePixelRatio,
          cssViewportWidth: window.innerWidth,
          cssViewportHeight: window.innerHeight,
          windowOuterWidth: window.outerWidth,
          windowOuterHeight: window.outerHeight,
          sidebarWidth: sidebarEl ? sidebarEl.offsetWidth : null,
          headerHeight: headerEl ? headerEl.offsetHeight : null,
          hospitalName: hospitalNameEl ? hospitalNameEl.innerText : null,
          userName: userNameEl ? userNameEl.innerText : null,
          statusText: statusEl ? statusEl.innerText.trim() : null,
          pageHeading: headingEl ? headingEl.innerText : null,
          kpiCardCount: document.querySelectorAll('.qms-kpi-card').length,
          kpiSecondaryNotes: secondaryNotes,
          infraCardCount: document.querySelectorAll('.qms-infra-card').length,
          counterCardCount: document.querySelectorAll('.counter-fleet-card').length,
          deptRowsCount: document.querySelectorAll('.qms-clinical-table tbody tr').length,
          fontSizes: {
            pageHeading: headingEl ? window.getComputedStyle(headingEl).fontSize : null,
            secondaryNote: document.querySelector('.kpi-secondary-note') ? window.getComputedStyle(document.querySelector('.kpi-secondary-note')).fontSize : null,
            tableFooterNote: tableFooterEl ? window.getComputedStyle(tableFooterEl).fontSize : null,
            navGroupHeading: navGroupEl ? window.getComputedStyle(navGroupEl).fontSize : null
          }
        };
      })()
    `);
  };

  // Measure Interactive Hit Areas & Verify Mouse/Focus Interactions
  console.log(`\n======================================================`);
  console.log(`🎯 Verifying Actual Control Hit Areas & Interactions...`);
  console.log(`======================================================`);
  const interactiveMetrics = await win.webContents.executeJavaScript(`
    (async () => {
      const selectEl = document.querySelector('.qms-filter-select');
      const pillEls = Array.from(document.querySelectorAll('.filter-pill-btn'));
      const tabEls = Array.from(document.querySelectorAll('.tab-switch-btn'));
      const chartHeaderEl = document.querySelector('.chart-section-card .qms-section-header');
      const chartEmptyEl = document.querySelector('.qms-chart-empty-state');

      const pillTops = Array.from(new Set(pillEls.map(p => Math.round(p.getBoundingClientRect().top))));

      const results = {
        select: selectEl ? {
          width: selectEl.offsetWidth,
          height: selectEl.offsetHeight,
          meetsMin40: selectEl.offsetWidth >= 40 && selectEl.offsetHeight >= 40
        } : null,
        pills: pillEls.map(p => ({
          text: p.innerText.trim(),
          width: p.offsetWidth,
          height: p.offsetHeight,
          top: Math.round(p.getBoundingClientRect().top),
          meetsMin40: p.offsetWidth >= 40 && p.offsetHeight >= 40
        })),
        pillRowsCount: pillTops.length,
        chartEmptyStateGap: (chartHeaderEl && chartEmptyEl) 
          ? Math.round(chartEmptyEl.getBoundingClientRect().top - chartHeaderEl.getBoundingClientRect().bottom)
          : null,
        tabs: tabEls.map(t => ({
          text: t.innerText.trim(),
          width: t.offsetWidth,
          height: t.offsetHeight,
          meetsMin40: t.offsetWidth >= 40 && t.offsetHeight >= 40
        }))
      };

      const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

      // Test click on Available pill
      const availPill = pillEls.find(p => p.innerText.includes('Available'));
      let pillClicked = false;
      if (availPill) {
        availPill.click();
        await delay(200);
        const updatedAvailPill = Array.from(document.querySelectorAll('.filter-pill-btn')).find(p => p.innerText.includes('Available'));
        pillClicked = updatedAvailPill && updatedAvailPill.classList.contains('active');
      }

      // Return back to All pill
      const allPill = Array.from(document.querySelectorAll('.filter-pill-btn')).find(p => p.innerText.includes('All'));
      if (allPill) {
        allPill.click();
        await delay(200);
      }

      // Test click on Recent Logs tab
      const recentTab = Array.from(document.querySelectorAll('.tab-switch-btn')).find(t => t.innerText.includes('Recent Logs'));
      let tabClicked = false;
      if (recentTab) {
        recentTab.click();
        await delay(200);
        const updatedRecentTab = Array.from(document.querySelectorAll('.tab-switch-btn')).find(t => t.innerText.includes('Recent Logs'));
        tabClicked = updatedRecentTab && updatedRecentTab.classList.contains('active');
      }

      // Return back to Departments tab
      const deptTab = Array.from(document.querySelectorAll('.tab-switch-btn')).find(t => t.innerText.includes('Departments'));
      if (deptTab) {
        deptTab.click();
        await delay(200);
      }

      // Test focus on select
      let focusWorked = false;
      if (selectEl) {
        selectEl.focus();
        focusWorked = document.activeElement === selectEl;
      }

      return {
        ...results,
        interactions: {
          pillClickToggleWorked: Boolean(pillClicked),
          tabClickToggleWorked: Boolean(tabClicked),
          focusWorked: Boolean(focusWorked)
        }
      };
    })()
  `);

  console.log('📐 Interactive Hit Area Measurements (Minimum target: >= 40px):');
  if (interactiveMetrics.select) {
    console.log(`   • Department Dropdown: ${interactiveMetrics.select.width} x ${interactiveMetrics.select.height} px (Meets 40px: ${interactiveMetrics.select.meetsMin40 ? 'YES' : 'NO'})`);
  }
  interactiveMetrics.pills.forEach(p => {
    console.log(`   • Status Filter "${p.text}": ${p.width} x ${p.height} px (Meets 40px: ${p.meetsMin40 ? 'YES' : 'NO'})`);
  });
  interactiveMetrics.tabs.forEach(t => {
    console.log(`   • Tab Switcher "${t.text}": ${t.width} x ${t.height} px (Meets 40px: ${t.meetsMin40 ? 'YES' : 'NO'})`);
  });
  console.log(`   • Status Filter Pills Row Count: ${interactiveMetrics.pillRowsCount} (Target: 1 row)`);
  console.log(`   • Gap Above Chart Empty State: ${interactiveMetrics.chartEmptyStateGap}px (Target: small margin ~8px, no large gap)`);
  console.log('🖱️ Interaction & Focus Tests:');
  console.log(`   • Pill Click Selection: ${interactiveMetrics.interactions.pillClickToggleWorked ? 'PASSED' : 'FAILED'}`);
  console.log(`   • Tab Switch Selection: ${interactiveMetrics.interactions.tabClickToggleWorked ? 'PASSED' : 'FAILED'}`);
  console.log(`   • Keyboard Focusability: ${interactiveMetrics.interactions.focusWorked ? 'PASSED' : 'FAILED'}`);

  console.log(`\n======================================================`);
  console.log(`🔍 1. Actual Electron window at 1366x768 (Native Display Scale)...`);
  console.log(`======================================================`);
  const metrics1366 = await readMetrics();
  console.log('📊 Actual Electron Window Metrics (1366x768):');
  console.log(`   • CSS Viewport: ${metrics1366.cssViewportWidth} x ${metrics1366.cssViewportHeight}`);
  console.log(`   • devicePixelRatio (DPR): ${metrics1366.devicePixelRatio}`);
  console.log(`   • Window Outer Size: ${metrics1366.windowOuterWidth} x ${metrics1366.windowOuterHeight}`);
  console.log(`   • Sidebar Width: ${metrics1366.sidebarWidth}px (Target: ~236px)`);
  console.log(`   • Header Height: ${metrics1366.headerHeight}px (Target: 62px)`);
  console.log(`   • Branding Title: "${metrics1366.hospitalName}"`);
  console.log(`   • User Profile: "${metrics1366.userName}"`);
  console.log(`   • Status Indicator: "${metrics1366.statusText}"`);
  console.log(`   • KPI Cards Rendered: ${metrics1366.kpiCardCount}`);
  console.log(`   • KPI Secondary Notes:`, metrics1366.kpiSecondaryNotes);
  console.log(`   • Secondary Infra Cards: ${metrics1366.infraCardCount}`);
  console.log(`   • Live Counter Cards: ${metrics1366.counterCardCount}`);
  console.log(`   • Department Table Rows: ${metrics1366.deptRowsCount}`);
  console.log('🔤 Font Sizes (All must be >= 12px for secondary/headings):');
  console.log(`   • Page Heading: ${metrics1366.fontSizes.pageHeading}`);
  console.log(`   • KPI Note: ${metrics1366.fontSizes.secondaryNote}`);
  console.log(`   • Table Footer Note: ${metrics1366.fontSizes.tableFooterNote}`);
  console.log(`   • Nav Group Heading: ${metrics1366.fontSizes.navGroupHeading}`);

  const scrollMetrics = await win.webContents.executeJavaScript(`
    (() => {
      const area = document.querySelector('.admin-content-area');
      const footerEl = document.querySelector('.table-footer-note');
      const footerRect = footerEl ? footerEl.getBoundingClientRect() : null;
      const getH = (sel) => {
        const el = document.querySelector(sel);
        return el ? Math.round(el.getBoundingClientRect().height) : null;
      };
      return {
        scrollHeight: area ? area.scrollHeight : 0,
        clientHeight: area ? area.clientHeight : 0,
        hasScrollbar: area ? (area.scrollHeight > area.clientHeight) : false,
        scrollDifference: area ? (area.scrollHeight - area.clientHeight) : 0,
        footerBottom: footerRect ? Math.round(footerRect.bottom) : null,
        viewportHeight: window.innerHeight,
        heights: {
          kpiGrid: getH('.qms-kpi-grid-5'),
          infraGrid: getH('.qms-infra-grid-4'),
          mainRow: getH('.qms-main-content-row'),
          chartCard: getH('.chart-section-card'),
          counterFleet: getH('.counter-fleet-section'),
          deptMatrix: getH('.dept-matrix-section')
        }
      };
    })()
  `);
  console.log('📏 Content Scroll State (1366x768):');
  console.log(`   • Scroll Height: ${scrollMetrics.scrollHeight}px | Client Height: ${scrollMetrics.clientHeight}px`);
  console.log(`   • Vertical Overflow / Scroll Difference: ${scrollMetrics.scrollDifference}px`);
  console.log(`   • Table Footer Bottom Position: ${scrollMetrics.footerBottom}px (Viewport: ${scrollMetrics.viewportHeight}px)`);
  console.log(`   • Section Heights:`, scrollMetrics.heights);
  console.log(`   • Vertical Scrollbar Active: ${scrollMetrics.hasScrollbar ? 'YES' : 'NO'}`);

  const img1366 = await win.webContents.capturePage();
  const path1366 = path.join(ARTIFACTS_DIR, 'dashboard_electron_actual_1366.png');
  fs.writeFileSync(path1366, img1366.toPNG());
  console.log(`💾 Saved 1366x768 screenshot to: ${path1366} (${img1366.getSize().width}x${img1366.getSize().height})`);

  // 2. CAPTURE 1366x768 Scrolled Down (Department Table)
  console.log(`\n======================================================`);
  console.log(`🔍 2. Scrolling down to capture Department Queue Overview table...`);
  console.log(`======================================================`);
  await win.webContents.executeJavaScript(`
    (() => {
      const area = document.querySelector('.admin-content-area');
      if (area) area.scrollTop = area.scrollHeight;
    })();
  `);
  await sleep(600);
  const img1366Scrolled = await win.webContents.capturePage();
  const path1366Scrolled = path.join(ARTIFACTS_DIR, 'dashboard_electron_actual_1366_scrolled.png');
  fs.writeFileSync(path1366Scrolled, img1366Scrolled.toPNG());
  console.log(`💾 Saved 1366x768 scrolled screenshot to: ${path1366Scrolled}`);

  // Scroll back to top
  await win.webContents.executeJavaScript(`
    (() => {
      const area = document.querySelector('.admin-content-area');
      if (area) area.scrollTop = 0;
    })();
  `);
  await sleep(400);

  // 3. CAPTURE 1366x768 Collapsed Sidebar
  console.log(`\n======================================================`);
  console.log(`🔍 3. Toggling sidebar collapse to capture minimized state...`);
  console.log(`======================================================`);
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.querySelector('.sidebar-toggle-btn');
      if (btn) btn.click();
    })();
  `);
  await sleep(600);
  const img1366Collapsed = await win.webContents.capturePage();
  const path1366Collapsed = path.join(ARTIFACTS_DIR, 'dashboard_electron_actual_1366_sidebar_collapsed.png');
  fs.writeFileSync(path1366Collapsed, img1366Collapsed.toPNG());
  console.log(`💾 Saved 1366x768 collapsed sidebar screenshot to: ${path1366Collapsed}`);

  // Expand sidebar back
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.querySelector('.sidebar-toggle-btn');
      if (btn) btn.click();
    })();
  `);
  await sleep(400);

  // 4. CAPTURE 1920x1080 (Desktop Full HD)
  console.log(`\n======================================================`);
  console.log(`🔍 4. Resizing to 1920x1080 (Full HD Desktop Viewport)...`);
  console.log(`======================================================`);
  win.setContentSize(1920, 1080);
  await sleep(1200);

  const metrics1920 = await readMetrics();
  console.log('📊 Actual Electron Window Metrics (1920x1080):');
  console.log(`   • CSS Viewport: ${metrics1920.cssViewportWidth} x ${metrics1920.cssViewportHeight}`);
  console.log(`   • devicePixelRatio (DPR): ${metrics1920.devicePixelRatio}`);
  console.log(`   • Window Outer Size: ${metrics1920.windowOuterWidth} x ${metrics1920.windowOuterHeight}`);
  console.log(`   • Sidebar Width: ${metrics1920.sidebarWidth}px (Target: ~236px)`);
  console.log(`   • Header Height: ${metrics1920.headerHeight}px (Target: 62px)`);

  const img1920 = await win.webContents.capturePage();
  const path1920 = path.join(ARTIFACTS_DIR, 'dashboard_electron_actual_1920.png');
  fs.writeFileSync(path1920, img1920.toPNG());
  console.log(`💾 Saved 1920x1080 screenshot to: ${path1920} (${img1920.getSize().width}x${img1920.getSize().height})`);

  console.log('\n🎉 ALL ELECTRON SCREENSHOTS CAPTURED DIRECTLY FROM NATIVE COMPOSITOR!');
  win.destroy();
  app.quit();
});
