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

    // 2. Verify first-run guided setup opens as native <dialog open> with presets & 6 checkpoints
    const setupOpen = await page.locator('#modal-setup').evaluate((el) => el.tagName === 'DIALOG' && el.open);
    assert.equal(setupOpen, true, 'Expected native <dialog id="modal-setup"> to open on first run');

    const presetCount = await page.locator('.setup-preset-opt').count();
    assert.equal(presetCount, 3, `Expected 3 quick-start presets in setup modal, got ${presetCount}`);

    const cpCellCount = await page.locator('#setup-checkpoints-grid .cp-cell').count();
    assert.equal(cpCellCount, 6, `Expected 6 checkpoint schedule cells in challenge mode, got ${cpCellCount}`);

    const warningHiddenOnFirstVisit = await page.locator('#setup-reset-warning').evaluate((el) => el.classList.contains('hidden'));
    assert.equal(warningHiddenOnFirstVisit, true, 'Expected reset warning banner hidden during first-run onboarding');

    await page.click('#btn-setup-start');
    const setupClosedAfterStart = await page.locator('#modal-setup').evaluate((el) => !el.open);
    assert.equal(setupClosedAfterStart, true, 'Expected #modal-setup to close after confirming start');
    const onboardedFlag = await page.evaluate(() => localStorage.getItem('fx_minimal_sim_v2_onboarded'));
    assert.equal(onboardedFlag, '1', 'Expected onboarding completion flag to be persisted');

    // 3. Verify initMarkets() and renderAll() populated instruments, quotes, and daily brief
    const instTabCount = await page.locator('#inst-tabs button').count();
    assert.equal(instTabCount, 3, `Expected 3 instrument tabs from initMarkets(), got ${instTabCount}`);

    const briefCount = await page.locator('#daily-brief-list > *').count();
    assert.ok(briefCount > 0, `Expected daily market brief items to render, got ${briefCount}`);

    const midPrice = (await page.locator('#chart-mid-price').textContent())?.trim() || '';
    assert.ok(midPrice.length > 0 && midPrice !== '-', `Expected rendered mid price, got "${midPrice}"`);

    // 4. Verify key controls mount cleanly (#hdr-mode-tag replaced #sel-mode)
    const selModeCount = await page.locator('#sel-mode').count();
    assert.equal(selModeCount, 0, 'Expected legacy #sel-mode dropdown to be removed');
    for (const selector of ['#btn-pause', '#btn-long', '#btn-short', '#hdr-mode-tag', '#btn-new-run', '#btn-help', '#btn-export-save', '#btn-import-save']) {
      await page.waitForSelector(selector, { state: 'visible', timeout: 5000 });
    }

    // 5. Verify K-line canvas mounted and rendered with non-zero dimensions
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

    // 6. Verify shortcuts default ON, toggle persistence, and Space guard on focused button
    const shortcutsDefault = await page.locator('#btn-shortcuts-toggle').getAttribute('aria-pressed');
    assert.equal(shortcutsDefault, 'true', 'Expected #btn-shortcuts-toggle to default to aria-pressed="true"');

    await page.focus('#btn-theme-offline');
    await page.keyboard.press('Space');
    const pausedAfterFocusedBtnSpace = await page.locator('#chart-paused').evaluate((el) => !el.classList.contains('hidden'));
    assert.equal(pausedAfterFocusedBtnSpace, false, 'Expected Space on focused button not to pause simulation');

    await page.click('#btn-shortcuts-toggle');
    assert.equal(await page.locator('#btn-shortcuts-toggle').getAttribute('aria-pressed'), 'false', 'Expected shortcuts toggle to turn OFF');
    await page.click('#btn-shortcuts-toggle');
    assert.equal(await page.locator('#btn-shortcuts-toggle').getAttribute('aria-pressed'), 'true', 'Expected shortcuts toggle to turn back ON');

    // Pause button flow
    await page.click('#btn-pause');
    const isPausedVisible = await page.locator('#chart-paused').evaluate((el) => !el.classList.contains('hidden'));
    assert.equal(isPausedVisible, true, 'Expected #chart-paused overlay to appear after clicking #btn-pause');
    await page.click('#btn-pause');

    // 7. Verify open position, scale-in preview, breakeven guard, close position & CSV enablement
    const csvDisabledBefore = await page.locator('#btn-export-csv-report').evaluate((el) => el.disabled);
    assert.equal(csvDisabledBefore, true, 'Expected CSV export button disabled before any closed trade');

    // Pause before opening so spread keeps immediate PnL negative for breakeven guard check
    await page.click('#btn-pause');
    await page.click('#btn-long');
    const isActiveVisible = await page.locator('#panel-active').evaluate((el) => !el.classList.contains('hidden'));
    assert.equal(isActiveVisible, true, 'Expected #panel-active to appear after opening a long position');
    await page.waitForSelector('#active-alloc-pills', { state: 'visible', timeout: 5000 });
    const scalePreview = (await page.locator('#scale-amount-label').textContent())?.trim() || '';
    assert.ok(scalePreview.includes('¥'), `Expected scale-in yen preview, got "${scalePreview}"`);
    const breakevenDisabled = await page.locator('#btn-breakeven').evaluate((el) => el.disabled);
    assert.equal(breakevenDisabled, true, 'Expected #btn-breakeven disabled when position is not profitable');
    assert.equal((await page.locator('#cnt-pos').textContent())?.trim(), '1', 'Expected #cnt-pos to be "1" after opening a position');

    await page.click('#btn-close-full');
    assert.equal((await page.locator('#cnt-pos').textContent())?.trim(), '0', 'Expected #cnt-pos to return to "0" after closing position');
    assert.equal((await page.locator('#cnt-hist').textContent())?.trim(), '1', 'Expected #cnt-hist to be "1" after closing position');
    const csvDisabledAfter = await page.locator('#btn-export-csv-report').evaluate((el) => el.disabled);
    assert.equal(csvDisabledAfter, false, 'Expected CSV export button enabled after closing a trade');

    // 8. Verify manual end-of-day overnight <dialog> is cancellable with open position
    await page.click('#btn-long');
    await page.click('#btn-end-day');
    const ovOpen = await page.locator('#modal-overnight').evaluate((el) => el.tagName === 'DIALOG' && el.open);
    assert.equal(ovOpen, true, 'Expected native <dialog id="modal-overnight"> to open on manual end-of-day with open position');
    await page.waitForSelector('#btn-ov-cancel', { state: 'visible', timeout: 5000 });
    await page.click('#btn-ov-cancel');
    assert.equal(await page.locator('#modal-overnight').evaluate((el) => !el.open), true, 'Expected #modal-overnight to close on #btn-ov-cancel');
    assert.equal((await page.locator('#cnt-pos').textContent())?.trim(), '1', 'Expected position to stay open after cancelling manual end-of-day');

    // 9. Verify Help & Hotkeys native <dialog> & Escape close, plus accessible tooltip popover
    await page.click('#btn-help');
    const helpOpen = await page.locator('#modal-help').evaluate((el) => el.tagName === 'DIALOG' && el.open);
    assert.equal(helpOpen, true, 'Expected native <dialog id="modal-help"> to open on #btn-help click');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#modal-help').evaluate((el) => !el.open), true, 'Expected Escape to close #modal-help');

    // Verify collapsible header briefing drawer starts collapsed, expands on toggle, and closes on Escape
    assert.equal(await page.locator('#btn-toggle-goal').getAttribute('aria-expanded'), 'false', 'Expected #hdr-brief-drawer to start collapsed');
    await page.click('#btn-toggle-goal');
    assert.equal(await page.locator('#btn-toggle-goal').getAttribute('aria-expanded'), 'true', 'Expected #hdr-brief-drawer to expand on #btn-toggle-goal click');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#btn-toggle-goal').getAttribute('aria-expanded'), 'false', 'Expected Escape to collapse #hdr-brief-drawer');

    await page.hover('.kpi-grid .tip-term');
    const tipVisible = await page.locator('#app-tooltip').evaluate((el) => !el.classList.contains('hidden') && Boolean(el.textContent?.trim()));
    assert.equal(tipVisible, true, 'Expected #app-tooltip to display on hovering .kpi-grid .tip-term');

    // 10. Switch to analytics tab and verify #equity-canvas mounts cleanly
    await page.click('button.bottom-tab[data-tab="analytics"]');
    await page.waitForSelector('#equity-canvas', { state: 'visible', timeout: 5000 });
    const equityRect = await page.locator('#equity-canvas').evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { width: el.width, height: el.height, cssWidth: rect.width, cssHeight: rect.height };
    });
    assert.ok(equityRect.width > 0 && equityRect.height > 0, `Expected #equity-canvas non-zero bitmap size, got ${JSON.stringify(equityRect)}`);
    assert.ok(equityRect.cssWidth > 0 && equityRect.cssHeight > 0, `Expected #equity-canvas non-zero layout size, got ${JSON.stringify(equityRect)}`);

    // 11. Verify autosave & preference persistence across reload (with open position auto-paused)
    await page.click('.speed-btn[data-speed="2"]');
    const stored = await page.evaluate(() => ({
      run: localStorage.getItem('fx_minimal_sim_v2_run'),
      prefs: localStorage.getItem('fx_minimal_sim_v2_prefs'),
    }));
    assert.ok(stored.run, 'Expected fx_minimal_sim_v2_run snapshot in localStorage');
    assert.ok(stored.prefs, 'Expected fx_minimal_sim_v2_prefs in localStorage');

    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('#app', { state: 'visible', timeout: 10000 });
    assert.equal(await page.locator('#modal-setup').evaluate((el) => el.open), false, 'Expected #modal-setup not to reopen when restoring saved run');
    assert.equal((await page.locator('#cnt-pos').textContent())?.trim(), '1', 'Expected open position restored after reload');
    assert.equal(await page.locator('#chart-paused').evaluate((el) => !el.classList.contains('hidden')), true, 'Expected restored run with open position to be auto-paused');
    const speed2Active = await page.locator('.speed-btn[data-speed="2"]').evaluate((el) => el.classList.contains('btn-primary'));
    assert.equal(speed2Active, true, 'Expected 2x speed preference to persist across reload');

    assert.deepEqual(pageErrors, [], `Unexpected pageerror events:\n${pageErrors.join('\n')}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console.error messages:\n${consoleErrors.join('\n')}`);
    assert.deepEqual(failedRequests, [], `Unexpected failed network requests:\n${failedRequests.join('\n')}`);

    console.log('Smoke test passed: integrated index.html verified offline with zero errors across onboarding, shortcuts, safeguards, native dialogs, tooltips, CSV/autosave, and canvases.');
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error('Smoke test failed:', err);
  process.exit(1);
});
