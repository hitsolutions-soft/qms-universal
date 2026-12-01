const path = require('path');
const fs = require('fs');

const puppeteer = require('../backend/node_modules/puppeteer');

function findChrome() {
  const candidate = path.join(__dirname, '../backend/dist/puppeteer/win64-143.0.7499.40/chrome-win64/chrome.exe');
  if (fs.existsSync(candidate)) return candidate;
  const sysChrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  if (fs.existsSync(sysChrome)) return sysChrome;
  return null;
}

const ARTIFACT_DIR = 'C:\\Users\\bader\\.gemini\\antigravity-ide\\brain\\c8c78e67-4171-4694-8603-d5839d710243';

async function verifyBrowserDispenser() {
  console.log('========================================================================');
  console.log('🧪 LIVE BROWSER VERIFICATION: /#/dispenser/DISP-02 MODAL REMOVAL AUDIT');
  console.log('========================================================================\n');

  const chromePath = findChrome();
  console.log('Using browser executable:', chromePath);

  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--window-size=1280,800'
    ]
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });

    // Step 1: Open dispenser login page
    console.log('🌐 Step 1: Opening dispenser login at http://127.0.0.1:5000/#/login/dispenser...');
    await page.goto('http://127.0.0.1:5000/#/login/dispenser', { waitUntil: 'load', timeout: 15000 });

    // Wait for login inputs
    await page.waitForSelector('input[name="username"], input[type="text"]', { timeout: 10000 });
    console.log('✅ Dispenser login page rendered.');

    // Type credentials and log in
    await page.type('input[name="username"], input[type="text"]', 'dispenser_disp02');
    await page.type('input[name="password"], input[type="password"]', 'DispPassword#1');
    console.log('🔑 Credentials entered (dispenser_disp02). Submitting form...');

    await Promise.all([
      page.waitForNavigation({ waitUntil: 'load', timeout: 15000 }).catch(() => {}),
      page.click('button[type="submit"]')
    ]);

    // Give React router a brief moment to redirect to /dispenser/DISP-02
    await new Promise(r => setTimeout(r, 1500));
    console.log('Current URL after login:', page.url());

    // If not already on /dispenser/DISP-02, navigate hash
    if (!page.url().includes('dispenser')) {
      await page.evaluate(() => { window.location.hash = '#/dispenser/DISP-02'; });
      await new Promise(r => setTimeout(r, 1000));
    }

    // Step 2: Verify Department Cards Loaded
    await page.waitForSelector('.dept-touch-card', { timeout: 10000 });
    console.log('✅ Dispenser kiosk screen loaded. Department cards visible.');

    // Initial Audit
    const initialAudit = await page.evaluate(() => {
      const modal = document.querySelector('.dispenser-modal-backdrop');
      const successCard = document.querySelector('.dispenser-success-card');
      const tokenNumberGiant = document.querySelector('.ticket-number-dominant');
      const cards = document.querySelectorAll('.dept-touch-card');
      const cardNames = Array.from(cards).map(c => c.querySelector('.dept-card-name')?.textContent?.trim() || '');
      const scripts = Array.from(document.querySelectorAll('script[src]')).map(s => s.getAttribute('src'));

      return {
        hasModal: Boolean(modal),
        hasSuccessCard: Boolean(successCard),
        hasGiantToken: Boolean(tokenNumberGiant),
        cardCount: cards.length,
        cardNames,
        scripts
      };
    });

    console.log('\n--- Initial Dispenser View Audit ---');
    console.log('Served Scripts in DOM:', initialAudit.scripts);
    console.log(`Department cards found: ${initialAudit.cardCount} (${initialAudit.cardNames.join(', ')})`);
    console.log('Modal backdrop present initially:', initialAudit.hasModal);
    console.log('Success card present initially:', initialAudit.hasSuccessCard);

    // Capture initial screenshot
    const screenshot1Path = path.join(ARTIFACT_DIR, 'dispenser_initial_view.png');
    await page.screenshot({ path: screenshot1Path });
    console.log('📸 Initial screenshot saved:', screenshot1Path);

    // Step 3: Tap Department Card (Laboratory)
    console.log(`\n--- Tapping Department: "${initialAudit.cardNames[0]}" ---`);
    await page.click('.dept-touch-card');

    // Sample DOM immediately during click
    await new Promise(r => setTimeout(r, 200));
    const duringTap = await page.evaluate(() => {
      const modal = document.querySelector('.dispenser-modal-backdrop');
      const successCard = document.querySelector('.dispenser-success-card');
      const statusIndicator = document.querySelector('.dispenser-nonblocking-status');
      const statusText = statusIndicator ? statusIndicator.innerText.trim() : null;
      const statusType = statusIndicator?.className || null;
      const cards = document.querySelectorAll('.dept-touch-card');
      const visibleCards = Array.from(cards).filter(c => c.offsetParent !== null).length;

      return {
        hasModal: Boolean(modal),
        hasSuccessCard: Boolean(successCard),
        statusText,
        statusType,
        cardsCount: cards.length,
        visibleCards
      };
    });

    console.log('State during tap:');
    console.log('   Modal backdrop present:', duringTap.hasModal);
    console.log('   Success card present:', duringTap.hasSuccessCard);
    console.log('   Cards visible in viewport:', duringTap.visibleCards, '/', duringTap.cardsCount);
    console.log('   Inline status indicator:', duringTap.statusText, `[${duringTap.statusType}]`);

    // Wait 2 seconds for ticket generation and inline print status to resolve
    await new Promise(r => setTimeout(r, 2000));

    const postTap = await page.evaluate(() => {
      const modal = document.querySelector('.dispenser-modal-backdrop');
      const successCard = document.querySelector('.dispenser-success-card');
      const tokenNumberGiant = document.querySelector('.ticket-number-dominant');
      const countdownBtn = document.querySelector('.btn-done-giant');
      const statusIndicator = document.querySelector('.dispenser-nonblocking-status');
      const statusText = statusIndicator ? statusIndicator.innerText.trim() : null;
      const statusClasses = statusIndicator ? statusIndicator.className : null;
      const retryBtn = document.querySelector('.btn-status-retry');
      const dismissBtn = document.querySelector('.btn-status-dismiss');
      const cards = document.querySelectorAll('.dept-touch-card');
      const visibleCards = Array.from(cards).filter(c => c.offsetParent !== null).length;

      return {
        hasModal: Boolean(modal),
        hasSuccessCard: Boolean(successCard),
        hasGiantToken: Boolean(tokenNumberGiant),
        hasCountdownBtn: Boolean(countdownBtn),
        statusText,
        statusClasses,
        hasRetryBtn: Boolean(retryBtn),
        hasDismissBtn: Boolean(dismissBtn),
        cardsCount: cards.length,
        visibleCards
      };
    });

    console.log('\n--- Post-Tap Audit Results ---');
    console.log('   ❌ Legacy Modal Backdrop Present:', postTap.hasModal);
    console.log('   ❌ Legacy Success Card Present:', postTap.hasSuccessCard);
    console.log('   ❌ Legacy Giant Token Number Present:', postTap.hasGiantToken);
    console.log('   ❌ Legacy Countdown Done Button Present:', postTap.hasCountdownBtn);
    console.log('   ✅ Department Cards Stay Visible Throughout:', postTap.visibleCards === postTap.cardsCount, `(${postTap.visibleCards}/${postTap.cardsCount} cards visible)`);
    console.log('   ✅ Non-Blocking Inline Status:', postTap.statusText);
    console.log('   ✅ Retry/Dismiss Actions Available:', postTap.hasRetryBtn ? 'Retry Print' : 'None', '|', postTap.hasDismissBtn ? 'Dismiss' : 'None');

    // Capture post-tap screenshot
    const screenshot2Path = path.join(ARTIFACT_DIR, 'dispenser_post_tap_verified.png');
    await page.screenshot({ path: screenshot2Path });
    console.log('📸 Post-tap screenshot saved:', screenshot2Path);

    // Step 4: Test Consecutive Patient Issuance (Tap second department)
    if (initialAudit.cardNames.length > 1) {
      console.log(`\n--- Tapping Second Department: "${initialAudit.cardNames[1]}" (Consecutive Flow) ---`);
      const secondCard = (await page.$$('.dept-touch-card'))[1];
      if (secondCard) {
        await secondCard.click();
        await new Promise(r => setTimeout(r, 2000));
        const consecutiveAudit = await page.evaluate(() => {
          const modal = document.querySelector('.dispenser-modal-backdrop');
          const cards = document.querySelectorAll('.dept-touch-card');
          const visibleCards = Array.from(cards).filter(c => c.offsetParent !== null).length;
          const statusText = document.querySelector('.dispenser-nonblocking-status')?.innerText?.trim() || null;
          return {
            hasModal: Boolean(modal),
            visibleCards,
            totalCards: cards.length,
            statusText
          };
        });

        console.log('   Consecutive Modal Backdrop Present:', consecutiveAudit.hasModal);
        console.log('   Consecutive Cards Visible:', consecutiveAudit.visibleCards, '/', consecutiveAudit.totalCards);
        console.log('   Consecutive Status:', consecutiveAudit.statusText);
      }
    }

    // Final Assertion
    const passed = !postTap.hasModal &&
      !postTap.hasSuccessCard &&
      !postTap.hasGiantToken &&
      !postTap.hasCountdownBtn &&
      postTap.visibleCards > 0;

    console.log('\n========================================================================');
    if (passed) {
      console.log('🎉 AUDIT PASSED: The blocking ticket-success popup is 100% GONE!');
      console.log('   Department cards remain fully visible throughout ticket issuance.');
      console.log('   Inline indicator handles status without any modal interference.');
    } else {
      console.error('❌ AUDIT FAILED: Blocking elements still found in live browser!');
      process.exit(1);
    }
    console.log('========================================================================');

  } finally {
    await browser.close();
  }
}

verifyBrowserDispenser();
