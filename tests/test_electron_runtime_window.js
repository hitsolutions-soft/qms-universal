const { app, BrowserWindow, screen } = require('electron');

app.whenReady().then(async () => {
  try {
    const primaryDisplay = screen.getPrimaryDisplay();
    const area = primaryDisplay.workArea;
    console.log(`[ELECTRON_RUNTIME] Display workArea: ${area.width}x${area.height} at (${area.x}, ${area.y})`);

    // Direct import of maintained functions from main.js
    const { qmsWindowOptions, qmsTrackWindowDisplay } = require('../main');

    // 1. Test qmsWindowOptions clamping
    const opts = qmsWindowOptions(2500, 1600); // Exceeds 1920x1080
    console.log(`[ELECTRON_RUNTIME] Oversized requested bounds (2500x1600) clamped to: ${opts.width}x${opts.height}`);
    if (opts.width > area.width || opts.height > area.height) {
      throw new Error(`Options width/height exceeds workArea!`);
    }

    // 2. Create actual BrowserWindow with clamped options
    const win = new BrowserWindow({
      ...opts,
      show: false
    });
    qmsTrackWindowDisplay(win);

    const initialBounds = win.getBounds();
    console.log(`[ELECTRON_RUNTIME] BrowserWindow initialized at: ${initialBounds.width}x${initialBounds.height}`);

    // 3. Test programmatic window resize within bounds
    const targetW = 900;
    const targetH = 600;
    win.setSize(targetW, targetH);
    // Give window manager an event tick to apply bounds
    await new Promise(r => setTimeout(r, 100));
    const resized = win.getBounds();
    console.log(`[ELECTRON_RUNTIME] BrowserWindow resized to: ${resized.width}x${resized.height}`);
    if (resized.width !== targetW || resized.height !== targetH) {
      throw new Error(`Resize mismatch: expected ${targetW}x${targetH}, got ${resized.width}x${resized.height}`);
    }

    // 4. Test programmatic out-of-bounds placement to verify qmsTrackWindowDisplay bounds correction
    win.setPosition(area.x + area.width + 500, area.y + area.height + 500);
    win.emit('moved'); // Trigger tracking listener
    await new Promise(r => setTimeout(r, 100));
    const corrected = win.getBounds();
    console.log(`[ELECTRON_RUNTIME] Out-of-bounds window corrected to: (${corrected.x}, ${corrected.y}) with size ${corrected.width}x${corrected.height}`);
    if (corrected.x + corrected.width > area.x + area.width || corrected.y + corrected.height > area.y + area.height) {
      throw new Error(`Window remained outside display workArea!`);
    }

    win.destroy();
    console.log('🎉 [ELECTRON_RUNTIME] All Electron runtime window resizing & display tracking checks PASSED.');
    app.quit();
    process.exit(0);
  } catch (err) {
    console.error('❌ [ELECTRON_RUNTIME] Error during test:', err);
    app.quit();
    process.exit(1);
  }
});
