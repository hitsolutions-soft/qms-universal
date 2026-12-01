const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');

const ARTIFACTS_DIR = 'C:\\Users\\bader\\.gemini\\antigravity-ide\\brain\\688a376e-fc1a-4ee7-995c-79d7cd970f62';
const PORT = 5000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

app.disableHardwareAcceleration();

app.on('window-all-closed', () => {
  app.quit();
});

app.whenReady().then(async () => {
  console.log('🖥️ Electron initialized. Capturing Waiting Display...');

  const win = new BrowserWindow({
    width: 1920,
    height: 1080,
    show: false,
    frame: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    }
  });

  win.webContents.on('console-message', (event, level, message) => {
    console.log('[PAGE]', message);
  });

  win.setContentSize(1920, 1080);

  // Load Waiting Area Display URL for HITS
  await win.loadURL(`http://127.0.0.1:${PORT}/#/waiting/HITS`);

  // Wait until data loads into the DOM and fonts settle
  for (let i = 0; i < 25; i++) {
    await sleep(500);
    const ready = await win.webContents.executeJavaScript(`
      (() => {
        const count = document.querySelectorAll('.other-dept-tv-card').length;
        const fontReady = document.fonts.status === 'loaded' && document.fonts.check('900 16px "Font Awesome 6 Free"');
        return { count, fontReady };
      })()
    `);
    if (ready.count >= 2 && ready.fontReady) {
      console.log(`✅ ${ready.count} department cards & Font Awesome confirmed ready after ${(i + 1) * 500}ms!`);
      await sleep(2000);
      break;
    }
  }

  const shotPath = path.join(ARTIFACTS_DIR, 'waiting_screen_repaired.png');
  const img = await win.capturePage();
  fs.writeFileSync(shotPath, img.toPNG());
  console.log('📸 Saved refined Waiting Display screenshot to:', shotPath);

  win.close();
  app.quit();
  process.exit(0);
});
