const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');

const CONVERSATION_ID = 'd0e22cf3-f065-433b-9f34-e535fb74740b';
const ARTIFACTS_DIR = path.join('C:\\Users\\bader\\.gemini\\antigravity-ide\\brain', CONVERSATION_ID);
const PORT = 5000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function ensureWaitingScreenReady(win, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ready = await win.webContents.executeJavaScript(`
      Boolean(document.querySelector('.waiting-area-tv-screen') && document.querySelector('.tv-now-serving-card-large'))
    `).catch(() => false);
    if (ready) {
      await sleep(800); // Allow styles to settle
      return true;
    }
    await sleep(300);
  }
  throw new Error('Waiting screen did not mount within timeout');
}

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  console.log('🚀 Launching Standalone Waiting Display Verification in Electron...');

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
      contextIsolation: true
    }
  });

  win.setContentSize(1366, 768);

  console.log('Loading standalone Waiting Area at 1366x768 (Windowed)...');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/waiting/HITS`);
  await ensureWaitingScreenReady(win);

  // 1. Audit 1366x768 Windowed Empty State
  const emptyAudit1366 = await win.webContents.executeJavaScript(`
    (() => {
      const getMetrics = (el, name) => {
        if (!el) return { name, exists: false };
        const rect = el.getBoundingClientRect();
        return {
          name,
          exists: true,
          top: Math.round(rect.top),
          bottom: Math.round(rect.bottom),
          height: Math.round(rect.height),
          clientHeight: el.clientHeight,
          scrollHeight: el.scrollHeight,
          hasScroll: el.scrollHeight > el.clientHeight + 1
        };
      };

      const screen = document.querySelector('.waiting-area-tv-screen');
      const header = document.querySelector('.tv-header-navy-bar');
      const mainGrid = document.querySelector('.tv-main-display-grid');
      const nowServing = document.querySelector('.tv-now-serving-card-large');
      const rightCol = document.querySelector('.tv-right-queues-column');
      const queueCards = Array.from(document.querySelectorAll('.tv-queue-card'));
      const tableWrappers = Array.from(document.querySelectorAll('.tv-table-wrapper'));
      const otherDepts = document.querySelector('.tv-other-departments-section');
      const ticker = document.querySelector('.tv-bottom-navy-ticker-bar');

      // Count occurrences of "Waiting for the next call" in nowServing
      const nowServingText = nowServing?.innerText || '';
      const matches = nowServingText.match(/Waiting for the next call/gi) || [];

      // Check empty state messages
      const nextInQueueEmpty = tableWrappers[0]?.innerText.trim() || '';
      const recentlyCalledEmpty = tableWrappers[1]?.innerText.trim() || '';

      // Check overall viewport overflow
      const bodyScroll = document.body.scrollHeight > window.innerHeight;
      const screenScroll = screen ? screen.scrollHeight > window.innerHeight : false;

      return {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        hasBodyScroll: bodyScroll,
        hasScreenScroll: screenScroll,
        screen: getMetrics(screen, 'screen'),
        header: getMetrics(header, 'header'),
        mainGrid: getMetrics(mainGrid, 'mainGrid'),
        nowServing: getMetrics(nowServing, 'nowServing'),
        rightCol: getMetrics(rightCol, 'rightCol'),
        card0: getMetrics(queueCards[0], 'queue-card-0'),
        card1: getMetrics(queueCards[1], 'queue-card-1'),
        table0: getMetrics(tableWrappers[0], 'table-0'),
        table1: getMetrics(tableWrappers[1], 'table-1'),
        otherDepts: getMetrics(otherDepts, 'otherDepts'),
        ticker: getMetrics(ticker, 'ticker'),
        nextCallMessageCount: matches.length,
        nextInQueueEmpty,
        recentlyCalledEmpty
      };
    })();
  `);

  console.log('📊 1366x768 Windowed Empty State Audit:\n', JSON.stringify(emptyAudit1366, null, 2));

  const shot1366WinEmpty = await win.webContents.capturePage();
  const path1366WinEmpty = path.join(ARTIFACTS_DIR, 'waiting_display_1366x768_windowed_empty.png');
  fs.writeFileSync(path1366WinEmpty, shot1366WinEmpty.toPNG());
  console.log(`📸 Saved: ${path1366WinEmpty}`);

  // 2. Fullscreen 1366x768 Empty State
  console.log('Testing 1366x768 Fullscreen Empty State...');
  win.setFullScreen(true);
  await sleep(1500);

  const shot1366FsEmpty = await win.webContents.capturePage();
  const path1366FsEmpty = path.join(ARTIFACTS_DIR, 'waiting_display_1366x768_fullscreen_empty.png');
  fs.writeFileSync(path1366FsEmpty, shot1366FsEmpty.toPNG());
  console.log(`📸 Saved: ${path1366FsEmpty}`);

  win.setFullScreen(false);
  win.setContentSize(1366, 768);
  await sleep(1000);

  // 3. Populated Lists at 1366x768 (Isolated in-memory DOM fixtures - zero production tickets)
  console.log('Injecting isolated mock fixtures for Populated Lists test...');
  await win.webContents.executeJavaScript(`
    (() => {
      // 1. Inject active call into giant card
      const giantCard = document.querySelector('.tv-now-serving-card-large');
      if (giantCard) {
        giantCard.classList.remove('is-empty-state');
        giantCard.innerHTML = \`
          <div class="now-serving-top-pill">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path></svg>
            <span>NOW SERVING</span>
          </div>
          <div class="now-serving-token-giant">A042</div>
          <div class="now-serving-counter-at">AT</div>
          <div class="now-serving-counter-title">COUNTER 3</div>
          <div class="now-serving-dept-badge">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6v4"></path><path d="M14 14h-4"></path><path d="M14 18h-4"></path><path d="M14 8h-4"></path><path d="M18 12h-4"></path><path d="M6 12h4"></path><rect width="16" height="20" x="4" y="2" rx="2"></rect></svg>
            <span>CARDIOLOGY CLINIC</span>
          </div>
          <div class="now-serving-bottom-alert">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>
            <span>Please proceed to Counter 3. Thank you!</span>
          </div>
        \`;
      }

      // 2. Populate Next In Queue (5 rows)
      const queueTable1 = document.querySelectorAll('.tv-queue-table')[0];
      if (queueTable1) {
        queueTable1.classList.remove('is-empty');
        queueTable1.querySelector('tbody').innerHTML = \`
          <tr><td class="ticket-cell-blue">A043</td><td>Cardiology</td><td class="right-cell">Counter 3</td></tr>
          <tr><td class="ticket-cell-blue">B012</td><td>General OPD</td><td class="right-cell">Counter 1</td></tr>
          <tr><td class="ticket-cell-blue">A044</td><td>Cardiology</td><td class="right-cell">Waiting</td></tr>
          <tr><td class="ticket-cell-blue">C008</td><td>Dental Unit</td><td class="right-cell">Counter 2</td></tr>
          <tr><td class="ticket-cell-blue">P019</td><td>Pediatrics</td><td class="right-cell">Waiting</td></tr>
        \`;
      }

      // 3. Populate Recently Called (5 rows)
      const queueTable2 = document.querySelectorAll('.tv-queue-table')[1];
      if (queueTable2) {
        queueTable2.classList.remove('is-empty');
        queueTable2.querySelector('tbody').innerHTML = \`
          <tr><td class="ticket-cell-green">A041</td><td>Counter 3</td><td class="right-cell muted-text">10:14 AM</td></tr>
          <tr><td class="ticket-cell-green">B011</td><td>Counter 1</td><td class="right-cell muted-text">10:12 AM</td></tr>
          <tr><td class="ticket-cell-green">C007</td><td>Counter 2</td><td class="right-cell muted-text">10:09 AM</td></tr>
          <tr><td class="ticket-cell-green">A040</td><td>Counter 3</td><td class="right-cell muted-text">10:05 AM</td></tr>
          <tr><td class="ticket-cell-green">P018</td><td>Counter 4</td><td class="right-cell muted-text">10:01 AM</td></tr>
        \`;
      }

      // 4. Populate other departments section (4 active departments)
      const deptsGrid = document.querySelector('.other-depts-grid-6');
      if (deptsGrid) {
        deptsGrid.innerHTML = \`
          <div class="other-dept-tv-card">
            <span class="other-dept-header-title text-blue">CARDIOLOGY</span>
            <span class="other-dept-ticket-bold text-blue">A042</span>
            <span class="other-dept-counter-pill bg-blue">Counter 3</span>
            <div class="other-dept-waiting-row"><span><strong>4</strong> Waiting</span></div>
          </div>
          <div class="other-dept-tv-card">
            <span class="other-dept-header-title text-green">GENERAL OPD</span>
            <span class="other-dept-ticket-bold text-green">B011</span>
            <span class="other-dept-counter-pill bg-green">Counter 1</span>
            <div class="other-dept-waiting-row"><span><strong>7</strong> Waiting</span></div>
          </div>
          <div class="other-dept-tv-card">
            <span class="other-dept-header-title text-purple">DENTAL UNIT</span>
            <span class="other-dept-ticket-bold text-purple">C007</span>
            <span class="other-dept-counter-pill bg-purple">Counter 2</span>
            <div class="other-dept-waiting-row"><span><strong>2</strong> Waiting</span></div>
          </div>
          <div class="other-dept-tv-card">
            <span class="other-dept-header-title text-amber">PEDIATRICS</span>
            <span class="other-dept-ticket-bold text-amber">P018</span>
            <span class="other-dept-counter-pill bg-amber">Counter 4</span>
            <div class="other-dept-waiting-row"><span><strong>3</strong> Waiting</span></div>
          </div>
        \`;
      }
    })();
  `);
  await sleep(1000);

  const populatedAudit1366 = await win.webContents.executeJavaScript(`
    (() => {
      const screen = document.querySelector('.waiting-area-tv-screen');
      const table0 = document.querySelectorAll('.tv-table-wrapper')[0];
      const table1 = document.querySelectorAll('.tv-table-wrapper')[1];

      return {
        screenScrollHeight: screen?.scrollHeight,
        screenClientHeight: screen?.clientHeight,
        hasPageScroll: screen?.scrollHeight > screen?.clientHeight,
        table0Scroll: table0?.scrollHeight > table0?.clientHeight,
        table1Scroll: table1?.scrollHeight > table1?.clientHeight
      };
    })();
  `);
  console.log('📊 1366x768 Populated Audit:', populatedAudit1366);

  const shot1366Populated = await win.webContents.capturePage();
  const path1366Populated = path.join(ARTIFACTS_DIR, 'waiting_display_1366x768_populated.png');
  fs.writeFileSync(path1366Populated, shot1366Populated.toPNG());
  console.log(`📸 Saved Populated 1366x768 screenshot: ${path1366Populated}`);

  // 4. Populated 1366x768 Fullscreen
  win.setFullScreen(true);
  await sleep(1200);
  const shot1366FsPopulated = await win.webContents.capturePage();
  const path1366FsPopulated = path.join(ARTIFACTS_DIR, 'waiting_display_1366x768_fullscreen_populated.png');
  fs.writeFileSync(path1366FsPopulated, shot1366FsPopulated.toPNG());
  console.log(`📸 Saved Fullscreen Populated 1366x768: ${path1366FsPopulated}`);
  win.setFullScreen(false);

  // 5. 1920x1080 Full HD (Windowed & Fullscreen)
  console.log('Resizing to 1920x1080 Full HD...');
  win.setContentSize(1920, 1080);
  await sleep(1200);

  const shot1920Populated = await win.webContents.capturePage();
  const path1920Populated = path.join(ARTIFACTS_DIR, 'waiting_display_1920x1080_populated.png');
  fs.writeFileSync(path1920Populated, shot1920Populated.toPNG());
  console.log(`📸 Saved Populated 1920x1080: ${path1920Populated}`);

  // Reload clean empty state at 1920x1080
  console.log('Reloading clean empty state at 1920x1080...');
  await win.webContents.reloadIgnoringCache();
  await ensureWaitingScreenReady(win);

  const shot1920Empty = await win.webContents.capturePage();
  const path1920Empty = path.join(ARTIFACTS_DIR, 'waiting_display_1920x1080_windowed_empty.png');
  fs.writeFileSync(path1920Empty, shot1920Empty.toPNG());
  console.log(`📸 Saved Empty 1920x1080 Windowed: ${path1920Empty}`);

  win.setFullScreen(true);
  await sleep(1200);
  const shot1920FsEmpty = await win.webContents.capturePage();
  const path1920FsEmpty = path.join(ARTIFACTS_DIR, 'waiting_display_1920x1080_fullscreen_empty.png');
  fs.writeFileSync(path1920FsEmpty, shot1920FsEmpty.toPNG());
  console.log(`📸 Saved Empty 1920x1080 Fullscreen: ${path1920FsEmpty}`);
  win.setFullScreen(false);

  console.log('🎉 Standalone Waiting Display verification completed successfully!');
  app.quit();
});
