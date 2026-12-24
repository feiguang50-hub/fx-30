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

    // 10. Wave 2 checks: Landmarks, Progressbars, ARIA tablist ArrowRight, Step Candle, Calendar Drawer
    const hasSkipLink = await page.locator('.skip-link[href="#main-content"]').count();
    assert.equal(hasSkipLink, 1, 'Expected skip link pointing to #main-content');
    const hasMain = await page.locator('main#main-content').count();
    assert.equal(hasMain, 1, 'Expected <main id="main-content"> landmark');
    const hasH1 = await page.locator('h1').count();
    assert.ok(hasH1 >= 1, 'Expected semantic <h1> heading');
    for (const sel of ['#hdr-day-progress', '#goal-bar', '#kpi-dd-bar', '#kpi-comp-bar']) {
      assert.equal(await page.locator(sel).getAttribute('role'), 'progressbar', `Expected ${sel} to have role="progressbar"`);
    }

    // Ensure paused before deterministic stepping, tablist, risk & pending checks
    const isAlreadyPaused = await page.locator('#chart-paused').evaluate((el) => !el.classList.contains('hidden'));
    if (!isAlreadyPaused) await page.click('#btn-pause');

    const tickBeforeTabArrow = (await page.locator('#chart-tick-label').textContent())?.trim() || '';
    await page.focus('#tab-btn-positions');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#tab-btn-pending').getAttribute('aria-selected'), 'true', 'Expected ArrowRight on #bottom-tabs to select #tab-btn-pending');
    const tickAfterTabArrow = (await page.locator('#chart-tick-label').textContent())?.trim() || '';
    assert.equal(tickAfterTabArrow, tickBeforeTabArrow, 'Expected ArrowRight on #bottom-tabs not to step candle');

    // Step 1 candle button advances tick count
    const parseTick = (txt) => Number((txt.match(/#(\d+)/) || [])[1] || 0);
    await page.click('#btn-step-candle');
    const tickAfterStep = (await page.locator('#chart-tick-label').textContent())?.trim() || '';
    assert.ok(parseTick(tickAfterStep) > parseTick(tickBeforeTabArrow), `Expected #btn-step-candle to advance tick from "${tickBeforeTabArrow}" to "${tickAfterStep}"`);

    // Macro calendar drawer opens inside #hdr-brief-drawer without collapsing <details> and closes on Escape
    await page.click('#btn-toggle-brief');
    await page.waitForSelector('#btn-cal-drawer', { state: 'visible', timeout: 5000 });
    await page.click('#btn-cal-drawer');
    assert.equal(await page.locator('#macro-calendar-drawer').evaluate((el) => !el.classList.contains('hidden')), true, 'Expected #macro-calendar-drawer to open');
    assert.equal(await page.locator('#daily-brief-details').evaluate((el) => el.open), true, 'Expected #daily-brief-details to remain open when opening calendar drawer');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#macro-calendar-drawer').evaluate((el) => el.classList.contains('hidden')), true, 'Expected Escape to close #macro-calendar-drawer');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#hdr-brief-drawer').evaluate((el) => !el.classList.contains('is-open')), true, 'Expected second Escape to close #hdr-brief-drawer');

    // Chart data table toggle & wheel zoom + hover crosshair
    await page.click('#btn-kline-table');
    assert.equal(await page.locator('#kline-table-wrap').evaluate((el) => !el.classList.contains('hidden')), true, 'Expected #kline-table-wrap visible after toggle');
    const klineRowCount = await page.locator('#kline-table-body tr').count();
    assert.ok(klineRowCount > 0, `Expected populated K-line table rows, got ${klineRowCount}`);
    await page.click('#btn-kline-table');
    assert.equal(await page.locator('#kline-canvas').evaluate((el) => !el.classList.contains('hidden')), true, 'Expected #kline-canvas visible after toggling back');

    const klineBox = await page.locator('#kline-canvas').boundingBox();
    assert.ok(klineBox && klineBox.width > 0 && klineBox.height > 0, 'Expected valid #kline-canvas bounding box');
    const parseVisibleCount = (label) => Number(((label || '').match(/显示最近\s+(\d+)\s+根K线/) || [])[1] || 0);
    const countBeforeZoom = parseVisibleCount(await page.locator('#kline-canvas').getAttribute('aria-label'));
    await page.mouse.move(klineBox.x + klineBox.width * 0.4, klineBox.y + klineBox.height * 0.4);
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.mouse.wheel(0, -300);
    const countAfterZoom = parseVisibleCount(await page.locator('#kline-canvas').getAttribute('aria-label'));
    assert.ok(countBeforeZoom > 0 && countAfterZoom > 0 && countAfterZoom < countBeforeZoom, `Expected wheel zoom-in to decrease visible candles (${countBeforeZoom} -> ${countAfterZoom})`);

    // Close existing position to test flat-ticket controls (100x guard, % risk sizing, custom draft isolation, inline error, pending order)
    await page.click('#btn-close-full');
    assert.equal((await page.locator('#cnt-pos').textContent())?.trim(), '0', 'Expected flat state before order-ticket checks');

    // 100x leverage disables 1.0% / 2.0% SL presets (>= 0.92% liq distance) while keeping 0.5% enabled
    await page.click('.lev-btn[data-lev="100"]');
    assert.equal(await page.locator('.sl-btn[data-sl="0.01"]').evaluate((el) => el.disabled), true, 'Expected 1.0% SL preset disabled at 100x');
    assert.equal(await page.locator('.sl-btn[data-sl="0.02"]').evaluate((el) => el.disabled), true, 'Expected 2.0% SL preset disabled at 100x');
    assert.equal(await page.locator('.sl-btn[data-sl="0.005"]').evaluate((el) => el.disabled), false, 'Expected 0.5% SL preset enabled at 100x');
    await page.click('.lev-btn[data-lev="25"]');

    // % equity risk sizing toggle
    await page.click('#btn-sizing-mode');
    assert.equal(await page.locator('#risk-pills').evaluate((el) => !el.classList.contains('hidden')), true, 'Expected #risk-pills visible in % equity risk mode');
    await page.click('#btn-sizing-mode');
    assert.equal(await page.locator('#alloc-pills').evaluate((el) => !el.classList.contains('hidden')), true, 'Expected #alloc-pills visible in cash mode');

    // Inline SL/TP validation + #live-alert + per-symbol custom SL/TP draft isolation
    await page.click('#btn-sltp-mode');
    const askText = (await page.locator('#quote-ask').textContent())?.trim() || '152.000';
    const invalidLongSl = (parseFloat(askText) + 5).toFixed(3);
    await page.fill('#inp-custom-sl', invalidLongSl);
    await page.click('#btn-long');
    assert.equal(await page.locator('#inp-custom-sl').getAttribute('aria-invalid'), 'true', 'Expected #inp-custom-sl marked aria-invalid="true"');
    const describedBy = (await page.locator('#inp-custom-sl').getAttribute('aria-describedby')) || '';
    assert.ok(describedBy.includes('err-custom-sl'), `Expected aria-describedby to reference err-custom-sl, got "${describedBy}"`);
    const inlineErrText = (await page.locator('#err-custom-sl').textContent())?.trim() || '';
    assert.ok(inlineErrText.length > 0, 'Expected #err-custom-sl to display inline validation error');

    await page.click('.inst-tab[data-sym="XAU/USD"]');
    assert.equal(await page.locator('#inp-custom-sl').inputValue(), '', 'Expected custom SL draft isolated per symbol for XAU/USD');
    await page.click('.inst-tab[data-sym="USD/JPY"]');
    assert.equal(await page.locator('#inp-custom-sl').inputValue(), invalidLongSl, 'Expected USD/JPY custom SL draft preserved when switching back');
    await page.fill('#inp-custom-sl', '');
    await page.click('#btn-sltp-mode');

    // Limit pending order validation (#live-alert), staging & cancellation
    await page.click('button.order-type-btn[data-order-type="limit"]');
    await page.fill('#inp-trigger-price', '');
    await page.click('#btn-long');
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const alertText = (await page.locator('#live-alert').textContent())?.trim() || '';
    assert.ok(alertText.length > 0, 'Expected #live-alert to announce error toast for missing Limit trigger price');
    const validLimitBuy = (parseFloat(askText) - 1.5).toFixed(3);
    await page.fill('#inp-trigger-price', validLimitBuy);
    await page.click('#btn-long');
    assert.equal((await page.locator('#cnt-pending').textContent())?.trim(), '1', 'Expected #cnt-pending to be "1" after placing Limit order');
    await page.click('#tab-btn-pending');
    await page.waitForSelector('#btn-cancel-all-pending', { state: 'visible', timeout: 5000 });
    await page.click('#btn-cancel-all-pending');
    assert.equal((await page.locator('#cnt-pending').textContent())?.trim(), '0', 'Expected #cnt-pending to return to "0" after cancelling all pending orders');
    await page.click('button.order-type-btn[data-order-type="market"]');

    // History filters & symbol/cost analytics (#37)
    await page.click('button.bottom-tab[data-tab="history"]');
    assert.ok((await page.locator('#hist-sym-filters button').count()) === 4, 'Expected 4 symbol filter buttons (全部 + 3 symbols)');
    assert.equal(await page.locator('#hist-outcome-filters button').count(), 3, 'Expected 3 outcome filter buttons');
    await page.click('.hist-sym-btn[data-hist-sym="USD/JPY"]');
    assert.equal(await page.locator('.hist-sym-btn[data-hist-sym="USD/JPY"]').getAttribute('aria-pressed'), 'true', 'Expected USD/JPY filter active');
    await page.click('.hist-sym-btn[data-hist-sym="ALL"]');

    // Reopen a long position so .inst-pos-badge shows 多仓 and reload test still restores open position
    await page.click('#btn-long');
    const posBadgeText = (await page.locator('.inst-tab[data-sym="USD/JPY"] .inst-pos-badge').textContent())?.trim() || '';
    assert.equal(posBadgeText, '多仓', `Expected .inst-pos-badge to show "多仓", got "${posBadgeText}"`);

    // 11. Switch to analytics tab and verify #equity-canvas, table toggle, cost breakdown & symbol table
    await page.click('button.bottom-tab[data-tab="analytics"]');
    await page.waitForSelector('#equity-canvas', { state: 'visible', timeout: 5000 });
    const equityRect = await page.locator('#equity-canvas').evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { width: el.width, height: el.height, cssWidth: rect.width, cssHeight: rect.height };
    });
    assert.ok(equityRect.width > 0 && equityRect.height > 0, `Expected #equity-canvas non-zero bitmap size, got ${JSON.stringify(equityRect)}`);
    assert.ok(equityRect.cssWidth > 0 && equityRect.cssHeight > 0, `Expected #equity-canvas non-zero layout size, got ${JSON.stringify(equityRect)}`);
    assert.ok((await page.locator('#an-by-symbol tr').count()) === 3, 'Expected 3 rows in #an-by-symbol');
    assert.ok(((await page.locator('#an-cost-spread').textContent())?.trim() || '').includes('¥'), 'Expected #an-cost-spread populated');
    assert.ok(((await page.locator('#an-cost-net').textContent())?.trim() || '').includes('¥'), 'Expected #an-cost-net populated');
    await page.click('#btn-equity-table');
    assert.equal(await page.locator('#equity-table-wrap').evaluate((el) => !el.classList.contains('hidden')), true, 'Expected #equity-table-wrap visible after toggle');
    await page.click('#btn-equity-table');

    // 12. Verify autosave & preference persistence across reload (with open position auto-paused)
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
