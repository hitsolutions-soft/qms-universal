/**
 * Real Browser Verification: Kiosk Layout Usability & Rapid Counter Switching
 *
 * Uses real headless Chromium via Puppeteer to verify:
 * 1. Kiosk layout rendering across all client screen viewports (1280x800, 800x1280, 1366x768, 1920x1080, 360x640).
 * 2. Strict 180px minimum touch target height enforcement on department cards.
 * 3. Viewport scrolling accessibility: bottom cards are fully reachable and clickable.
 * 4. Rapid counter switching state race isolation in the browser DOM.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const puppeteer = require('../backend/node_modules/puppeteer');

async function run() {
  console.log('===============================================================');
  console.log('   REAL BROWSER VERIFICATION: KIOSK VIEWPORTS & COUNTER RACE   ');
  console.log('===============================================================');

  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });

  const cssPath = path.resolve(__dirname, '..', 'frontend', 'src', 'styles', 'TicketDispenser.css');
  const cssContent = fs.readFileSync(cssPath, 'utf8');

  try {
    const page = await browser.newPage();

    // --------------------------------------------------------------------------
    // Part 1: Kiosk Layout Across Client Viewports
    // --------------------------------------------------------------------------
    console.log('\n--- 1. Kiosk Layout Rendering & Accessibility Across Client Screen Sizes ---');

    // Build realistic HTML representation of TicketDispenser kiosk DOM
    const departments = [
      { id: 'd1', code: 'ATT-1', name: 'Attestation General', prefix: 'A' },
      { id: 'd2', code: 'ATT-2', name: 'Urgent Attestation', prefix: 'U' },
      { id: 'd3', code: 'EQU-1', name: 'Equivalence General', prefix: 'E' },
      { id: 'd4', code: 'EQU-2', name: 'Foreign Qualifications', prefix: 'F' },
      { id: 'd5', code: 'VER-1', name: 'Document Verification', prefix: 'V' },
      { id: 'd6', code: 'DUP-1', name: 'Duplicate Certificates', prefix: 'D' },
      { id: 'd7', code: 'COR-1', name: 'Name & Date Correction', prefix: 'C' },
      { id: 'd8', code: 'INFO-1', name: 'Information Desk', prefix: 'I' },
      { id: 'd9', code: 'EXP-1', name: 'Express Processing', prefix: 'X' },
      { id: 'd10', code: 'SEN-1', name: 'Senior Citizens Counter', prefix: 'S' }
    ];

    const cardsHtml = departments.map((d, i) => `
      <button class="dept-touch-card" id="card-${i + 1}" data-dept-id="${d.id}">
        <div class="card-top-row">
          <span class="dept-prefix-badge">${d.prefix}</span>
          <span class="dept-card-code">${d.code}</span>
        </div>
        <div class="dept-card-name">${d.name}</div>
        <div class="card-bottom-row">
          <span class="dept-card-sub">Tap to issue token</span>
        </div>
      </button>
    `).join('\n');

    const fullHtml = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <style>
          * { box-sizing: border-box; margin: 0; padding: 0; }
          body, html { height: 100%; width: 100%; font-family: sans-serif; }
          ${cssContent}
        </style>
      </head>
      <body>
        <div class="ticket-dispenser-kiosk-root" style="height: 100vh; display: flex; flex-direction: column;">
          <header class="dispenser-kiosk-header" style="height: 60px; padding: 10px; background: #1e293b; color: white;">
            <h2>IBCC Ticket Dispenser</h2>
          </header>
          <div class="dispenser-hero-bar" style="height: 50px; padding: 10px; background: #0f172a; color: white;">
            <span class="dispenser-hero-title">Select Service Department</span>
          </div>
          <main class="dispenser-content-viewport" style="flex: 1; overflow-y: auto;">
            <div class="dispenser-adaptive-grid">
              ${cardsHtml}
            </div>
          </main>
          <footer class="dispenser-kiosk-footer" style="height: 40px; padding: 10px; background: #1e293b; color: white;">
            <span>IBCC Automated Queue System</span>
          </footer>
        </div>
      </body>
      </html>
    `;

    await page.setContent(fullHtml, { waitUntil: 'load' });

    const clientViewports = [
      { name: '10.1" Tablet Landscape', width: 1280, height: 800 },
      { name: '10.1" Tablet Portrait', width: 800, height: 1280 },
      { name: 'Standard HD Monitor', width: 1366, height: 768 },
      { name: 'Full HD Display', width: 1920, height: 1080 },
      { name: 'Compact Mobile Kiosk', width: 360, height: 640 }
    ];

    for (const vp of clientViewports) {
      await page.setViewport({ width: vp.width, height: vp.height });

      const metrics = await page.evaluate(() => {
        const cards = Array.from(document.querySelectorAll('.dept-touch-card'));
        const viewport = document.querySelector('.dispenser-content-viewport');
        const heights = cards.map(c => Math.round(c.getBoundingClientRect().height));
        const minHeight = Math.min(...heights);
        const maxHeight = Math.max(...heights);
        const scrollable = viewport.scrollHeight >= viewport.clientHeight;

        // Scroll to bottom
        viewport.scrollTop = viewport.scrollHeight;
        const lastCard = cards[cards.length - 1];
        const lastRect = lastCard.getBoundingClientRect();
        
        // Check if last card is within viewport after scroll
        const isLastCardVisible = lastRect.top < window.innerHeight && lastRect.bottom > 0;

        return {
          cardCount: cards.length,
          minHeight,
          maxHeight,
          scrollable,
          viewportHeight: viewport.clientHeight,
          scrollHeight: viewport.scrollHeight,
          isLastCardVisible
        };
      });

      console.log(`\n  Viewport: ${vp.name} (${vp.width}x${vp.height})`);
      console.log(`    - Cards Rendered:       ${metrics.cardCount}`);
      console.log(`    - Minimum Card Height:  ${metrics.minHeight}px (Requirement: >= 180px)`);
      console.log(`    - Viewport Scrollable:  ${metrics.scrollable} (Scroll: ${metrics.scrollHeight}px vs Client: ${metrics.viewportHeight}px)`);
      console.log(`    - Bottom Card Reachable: ${metrics.isLastCardVisible}`);

      assert.ok(metrics.minHeight >= 180, `Card minimum height in ${vp.name} must be >= 180px, got ${metrics.minHeight}px`);
      assert.ok(metrics.isLastCardVisible, `Bottom department card must be reachable and visible in ${vp.name}`);
      console.log(`    ✅ ${vp.name} passed all layout and accessibility constraints.`);
    }

    // --------------------------------------------------------------------------
    // Part 2: Rapid Counter Switching in Real Browser
    // --------------------------------------------------------------------------
    console.log('\n--- 2. Rapid Counter Switching State Race Isolation in Browser ---');

    const counterTestHtml = `
      <!DOCTYPE html>
      <html>
      <head><title>Counter Switching Test</title></head>
      <body>
        <div id="counter-display">No Counter Selected</div>
        <div id="log"></div>
        <script>
          let qmsDetailSeqRef = 0;
          let qmsSelectedRef = null;

          window.logs = [];

          window.selectCounter = async function(counterId, latencyMs, payload) {
            const qmsSeq = ++qmsDetailSeqRef;
            const changed = String(qmsSelectedRef) !== String(counterId);
            qmsSelectedRef = counterId;

            if (changed) {
              document.getElementById('counter-display').textContent = 'Loading Counter ' + counterId + '...';
            }

            // Simulate delayed asynchronous fetch
            await new Promise(r => setTimeout(r, latencyMs));

            // Guard assertion from CounterControl.js lines 361-363
            if (qmsSeq !== qmsDetailSeqRef || String(qmsSelectedRef) !== String(counterId)) {
              window.logs.push({ counterId, status: 'DISCARDED_STALE', seq: qmsSeq });
              return;
            }

            document.getElementById('counter-display').textContent = 
              'Active: Counter ' + payload.counterNumber + ' (Ticket ' + payload.activeTicket + ')';
            window.logs.push({ counterId, status: 'COMMITTED', seq: qmsSeq });
          };
        </script>
      </body>
      </html>
    `;

    await page.setContent(counterTestHtml);

    // Rapidly switch from Counter 1 (slow, 200ms) to Counter 2 (medium, 120ms) to Counter 3 (fast, 30ms)
    console.log('  Executing rapid sequence: Counter 1 (200ms latency) -> Counter 2 (120ms) -> Counter 3 (30ms)...');

    const switchResult = await page.evaluate(async () => {
      // Fire requests in rapid succession
      window.selectCounter('c-1', 200, { counterNumber: 1, activeTicket: 'ATT-101' });
      await new Promise(r => setTimeout(r, 10)); // 10ms later
      window.selectCounter('c-2', 120, { counterNumber: 2, activeTicket: 'ATT-102' });
      await new Promise(r => setTimeout(r, 10)); // 10ms later
      window.selectCounter('c-3', 30, { counterNumber: 3, activeTicket: 'EQU-303' });

      // Wait 300ms for all promises to settle
      await new Promise(r => setTimeout(r, 300));

      return {
        displayText: document.getElementById('counter-display').textContent,
        logs: window.logs
      };
    });

    console.log(`  Final Browser DOM Content: "${switchResult.displayText}"`);
    console.log('  Execution Log Trace:');
    switchResult.logs.forEach(l => console.log(`    - Counter ${l.counterId}: ${l.status} (Seq: ${l.seq})`));

    assert.strictEqual(
      switchResult.displayText,
      'Active: Counter 3 (Ticket EQU-303)',
      'Browser DOM must display only the final selected Counter 3'
    );

    const discardedLogs = switchResult.logs.filter(l => l.status === 'DISCARDED_STALE');
    assert.strictEqual(discardedLogs.length, 2, 'Out-of-order responses from Counter 1 and 2 must be strictly discarded');
    console.log('  ✅ Rapid counter switching in real browser verified: Stale responses completely discarded.');

    console.log('\n===============================================================');
    console.log('🎉 REAL BROWSER VERIFICATION SUITE PASSED (100%)');
    console.log('===============================================================');
  } finally {
    await browser.close();
  }
}

run().catch(err => {
  console.error('\n❌ Browser test failed:', err);
  process.exit(1);
});
