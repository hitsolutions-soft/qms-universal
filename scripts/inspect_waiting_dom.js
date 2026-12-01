const { app, BrowserWindow } = require('electron');
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1920, height: 1080, show: false });
  await win.loadURL('http://127.0.0.1:5000/#/waiting/HITS');
  await new Promise(r => setTimeout(r, 4000));
  const data = await win.webContents.executeJavaScript(`
    ({
      deptsHtml: document.querySelector('.other-depts-grid-6')?.innerHTML,
      cardCount: document.querySelectorAll('.other-dept-tv-card').length,
      headers: Array.from(document.querySelectorAll('.other-dept-header-title')).map(el => el.innerText),
      counts: Array.from(document.querySelectorAll('.other-dept-waiting-row')).map(el => el.innerText),
      faLoaded: document.fonts.check('900 16px "Font Awesome 6 Free"'),
      fontsStatus: document.fonts.status
    })
  `);
  console.log('DOM DATA:', JSON.stringify(data, null, 2));
  win.close();
  app.quit();
});
