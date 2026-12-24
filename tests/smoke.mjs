import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const indexPath = path.join(repoRoot, 'index.html');

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  try {
    const defaultExecutable = chromium.executablePath();
    if (defaultExecutable && fs.existsSync(defaultExecutable)) {
      return defaultExecutable;
    }
  } catch {
    // Fall back to system Chromium/Chrome if Playwright's default binary is not installed locally.
  }
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function run() {
  assert.ok(fs.existsSync(indexPath), `Expected index.html at ${indexPath}`);

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();

    page.on('pageerror', (err) => {
      pageErrors.push(err.stack || err.message || String(err));
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('requestfailed', (req) => {
      failedRequests.push(`${req.method()} ${req.url()}: ${req.failure()?.errorText || 'failed'}`);
    });

    const fileUrl = pathToFileURL(indexPath).href;
    await page.goto(fileUrl, { waitUntil: 'load' });
    await page.waitForSelector('#app', { state: 'visible', timeout: 10000 });

    assert.deepEqual(pageErrors, [], `Unexpected pageerror events during boot:\n${pageErrors.join('\n')}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console.error messages during boot:\n${consoleErrors.join('\n')}`);
    assert.deepEqual(failedRequests, [], `Unexpected failed network requests during boot:\n${failedRequests.join('\n')}`);

    // 1. Verify first inline <script> initialized theme before first paint
    const theme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    assert.ok(theme === 'dark' || theme === 'light', `Expected data-theme to be dark or light, got: ${theme}`);

    // 2. Verify initMarkets() and renderAll() populated instruments, quotes, and daily brief
    const instTabCount = await page.locator('#inst-tabs button').count();
    assert.equal(instTabCount, 3, `Expected 3 instrument tabs from initMarkets(), got ${instTabCount}`);

    const briefCount = await page.locator('#daily-brief-list > *').count();
    assert.ok(briefCount > 0, `Expected daily market brief items to render, got ${briefCount}`);

    const midPrice = (await page.locator('#chart-mid-price').textContent())?.trim() || '';
    assert.ok(midPrice.length > 0 && midPrice !== '-', `Expected rendered mid price, got "${midPrice}"`);

    // 3. Verify key controls mount cleanly
    for (const selector of ['#btn-pause', '#btn-long', '#btn-short', '#sel-mode', '#btn-new-run']) {
      await page.waitForSelector(selector, { state: 'visible', timeout: 5000 });
    }

    // 4. Verify K-line canvas mounted and rendered with non-zero dimensions
    const klineRect = await page.locator('#kline-canvas').evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { width: el.width, height: el.height, cssWidth: rect.width, cssHeight: rect.height };
    });
    assert.ok(klineRect.width > 0 && klineRect.height > 0, `Expected #kline-canvas non-zero bitmap size, got ${JSON.stringify(klineRect)}`);
    assert.ok(klineRect.cssWidth > 0 && klineRect.cssHeight > 0, `Expected #kline-canvas non-zero layout size, got ${JSON.stringify(klineRect)}`);

    // Optionally capture verification screenshot before mutating UI state
    if (process.env.SMOKE_SCREENSHOT_PATH) {
      await page.screenshot({ path: process.env.SMOKE_SCREENSHOT_PATH, fullPage: false });
    }

    // 5. Verify bindEvents() interactive flows: pause toggle, open/close position, analytics equity canvas
    await page.click('#btn-pause');
    const isPausedVisible = await page.locator('#chart-paused').evaluate((el) => !el.classList.contains('hidden'));
    assert.equal(isPausedVisible, true, 'Expected #chart-paused overlay to appear after clicking #btn-pause');
    await page.click('#btn-pause');

    await page.click('#btn-long');
    const isActiveVisible = await page.locator('#panel-active').evaluate((el) => !el.classList.contains('hidden'));
    assert.equal(isActiveVisible, true, 'Expected #panel-active to appear after opening a long position');
    const posCount = (await page.locator('#cnt-pos').textContent())?.trim();
    assert.equal(posCount, '1', `Expected #cnt-pos to be "1" after opening a position, got "${posCount}"`);

    await page.click('#btn-close-full');
    const posCountAfterClose = (await page.locator('#cnt-pos').textContent())?.trim();
    assert.equal(posCountAfterClose, '0', `Expected #cnt-pos to return to "0" after closing position, got "${posCountAfterClose}"`);

    // 6. Switch to analytics tab and verify #equity-canvas mounts cleanly
    await page.click('button.bottom-tab[data-tab="analytics"]');
    await page.waitForSelector('#equity-canvas', { state: 'visible', timeout: 5000 });
    const equityRect = await page.locator('#equity-canvas').evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { width: el.width, height: el.height, cssWidth: rect.width, cssHeight: rect.height };
    });
    assert.ok(equityRect.width > 0 && equityRect.height > 0, `Expected #equity-canvas non-zero bitmap size, got ${JSON.stringify(equityRect)}`);
    assert.ok(equityRect.cssWidth > 0 && equityRect.cssHeight > 0, `Expected #equity-canvas non-zero layout size, got ${JSON.stringify(equityRect)}`);

    assert.deepEqual(pageErrors, [], `Unexpected pageerror events:\n${pageErrors.join('\n')}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console.error messages:\n${consoleErrors.join('\n')}`);
    assert.deepEqual(failedRequests, [], `Unexpected failed network requests:\n${failedRequests.join('\n')}`);

    console.log('Smoke test passed: index.html booted offline with zero errors, all controls and canvases verified.');
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error('Smoke test failed:', err);
  process.exit(1);
});
