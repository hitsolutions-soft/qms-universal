const { app, BrowserWindow } = require('electron');
const path = require('path');
const http = require('http');

const PORT = 5000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1366,
    height: 768,
    show: false,
    frame: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  win.setContentSize(1366, 768);

  console.log('Loading standalone Waiting Area at 1366x768...');
  await win.loadURL(`http://127.0.0.1:${PORT}/#/waiting/HITS`);
  await sleep(3000);

  const fs = require('fs');
  const shot1366 = await win.webContents.capturePage();
  fs.writeFileSync('C:/Users/bader/.gemini/antigravity-ide/brain/d0e22cf3-f065-433b-9f34-e535fb74740b/current_standalone_1366x768.png', shot1366.toPNG());
  console.log('Saved current_standalone_1366x768.png');

  const report = await win.webContents.executeJavaScript(`
    (() => {
      const getMetrics = (el, name) => {
        if (!el) return { name, exists: false };
        const rect = el.getBoundingClientRect();
        return {
          name,
          exists: true,
          top: rect.top,
          bottom: rect.bottom,
          height: rect.height,
          clientHeight: el.clientHeight,
          scrollHeight: el.scrollHeight,
          hasScroll: el.scrollHeight > el.clientHeight,
          overflowY: window.getComputedStyle(el).overflowY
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

      const queueCardsMetrics = queueCards.map((c, i) => getMetrics(c, 'queue-card-' + i));
      const tableWrappersMetrics = tableWrappers.map((w, i) => {
        const m = getMetrics(w, 'table-wrapper-' + i);
        const text = w.textContent.trim().replace(/\\s+/g, ' ');
        return { ...m, text };
      });

      const bodyHeight = document.body.scrollHeight;
      const windowHeight = window.innerHeight;

      return {
        windowHeight,
        bodyHeight,
        bodyHasScroll: bodyHeight > windowHeight,
        screen: getMetrics(screen, 'screen'),
        header: getMetrics(header, 'header'),
        mainGrid: getMetrics(mainGrid, 'mainGrid'),
        nowServing: getMetrics(nowServing, 'nowServing'),
        rightCol: getMetrics(rightCol, 'rightCol'),
        queueCardsMetrics,
        tableWrappersMetrics,
        otherDepts: getMetrics(otherDepts, 'otherDepts'),
        ticker: getMetrics(ticker, 'ticker')
      };
    })();
  `);

  console.log('DIAGNOSTIC REPORT:\n', JSON.stringify(report, null, 2));
  app.quit();
});
