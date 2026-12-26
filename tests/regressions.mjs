import assert from 'node:assert/strict';

const RUN_KEY = 'fx_minimal_sim_v2_run';
const snapshot = page => page.evaluate(key => JSON.parse(localStorage.getItem(key)), RUN_KEY);
const frame = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const count = async (page, id) => Number((await page.locator(id).textContent()).trim());

export async function runRegressions(browser, fileUrl) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  let page = await context.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  try {
    await page.goto(fileUrl, { waitUntil: 'load' });
    await page.click('.setup-preset-opt[data-preset-mandate="swing"]');
    await page.click('#btn-setup-start');
    await page.click('#btn-pause');
    await page.click('.lev-btn[data-lev="25"]');
    await page.click('.sl-btn[data-sl="0.01"]');
    await frame(page);

    // The rendered chart must update on leverage change even without a tick.
    const pixels = () => page.locator('#kline-canvas').evaluate(el => el.toDataURL());
    const before = await pixels();
    await page.click('.lev-btn[data-lev="100"]');
    await frame(page);
    const tightened = await pixels();
    assert.notEqual(tightened, before, 'Paused chart must redraw when leverage tightens SL');
    assert.equal((await snapshot(page)).data.slPct, 0.005);
    await page.click('.sl-btn[data-sl="0.005"]');
    await frame(page);
    assert.equal(await pixels(), tightened, 'Explicit redraw must match the already-tightened preview');
    console.log('Regression passed: paused chart redraw');

    // Test real malformed number inputs, not programmatic .value assignment.
    await page.click('.lev-btn[data-lev="25"]');
    await page.click('#btn-sltp-mode');
    for (const type of ['limit', 'stop']) {
      await page.click(`button.order-type-btn[data-order-type="${type}"]`);
      const ask = Number(await page.locator('#quote-ask').textContent());
      const trigger = (ask * (type === 'limit' ? 0.99 : 1.01)).toFixed(3);
      await page.fill('#inp-trigger-price', trigger);
      for (const field of ['#inp-custom-sl', '#inp-custom-tp']) {
        await page.locator(field).fill('');
        await page.locator(field).pressSequentially('1e');
        assert.equal(await page.locator(field).evaluate(el => el.validity.badInput), true, 'Chromium must expose malformed numeric input');
        // Rendering while focus changes must not erase invalidity.
        await page.locator('#inp-trigger-price').focus();
        await page.fill('#inp-trigger-price', trigger);
        assert.equal(await page.locator(field).evaluate(el => el.validity.badInput), true);
        await page.click('#btn-long');
        assert.equal(await count(page, '#cnt-pending'), 0, `${type} must reject malformed ${field}`);
        assert.equal(await page.locator(field).getAttribute('aria-invalid'), 'true');
        await page.locator(field).fill('');
        assert.equal(await page.locator(field).evaluate(el => el.validity.badInput), false);
      }
      // Optional, intentionally empty custom fields remain legal.
      await page.click('#btn-long');
      assert.equal(await count(page, '#cnt-pending'), 1);
      const order = (await snapshot(page)).data.pendingOrders[0];
      assert.equal(order.customSl, null);
      assert.equal(order.customTp, null);
      await page.click('#tab-btn-pending');
      await page.click('#btn-cancel-all-pending');
    }
    console.log('Regression passed: malformed SL/TP on both pending order types and optional blanks');

    // Create a genuine saved overnight position and an opening-gap stop order.
    await page.click('#btn-sltp-mode');
    await page.click('button.order-type-btn[data-order-type="market"]');
    await page.click('.sl-btn[data-sl="0.01"]');
    await page.click('#btn-long');
    await page.click('.inst-tab[data-sym="XAU/USD"]');
    await page.click('button.order-type-btn[data-order-type="stop"]');
    const goldAsk = Number(await page.locator('#quote-ask').textContent());
    await page.fill('#inp-trigger-price', (goldAsk * 1.0008).toFixed(2));
    await page.click('#btn-long');
    const seed = await snapshot(page);
    assert.equal(seed.data.pendingOrders.length, 1);
    assert.ok(seed.data.positions['USD/JPY']);
    // Use the production localStorage restore path for deterministic edge cases.
    async function loadFixture(fixture) {
      // Isolate each fixture in a new page, after the old page's unload
      // autosave. The init script writes the save before application boot.
      await page.close();
      page = await context.newPage();
      page.on('pageerror', err => errors.push(err.message));
      await page.addInitScript(({ key, fixture }) => {
        localStorage.setItem(key, JSON.stringify(fixture));
      }, { key: RUN_KEY, fixture });
      await page.goto(fileUrl, { waitUntil: 'load' });
      await page.waitForSelector('#app', { state: 'visible' });
      await page.evaluate(() => { Math.random = () => 0.25; }); // positive, deterministic 0.19% gap
    }
    async function prepare(day, entries, extra = {}) {
      const fixture = structuredClone(seed);
      Object.assign(fixture.data, {
        day, dailyEntries: entries, lastCheckpointDay: Math.floor((day - 1) / 5) * 5,
        ...extra
      });
      await loadFixture(fixture);
      const restored = await snapshot(page);
      assert.equal(restored.data.day, day);
      assert.equal(restored.data.dailyEntries, entries);
    }
    async function holdOvernight() {
      await page.click('#btn-end-day');
      await page.waitForSelector('#modal-overnight[open]');
      await page.click('#btn-ov-hold');
    }
    for (const entries of [2, 3]) {
      await prepare(1, entries);
      await holdOvernight();
      const next = (await snapshot(page)).data;
      assert.equal(next.day, 2);
      assert.equal(next.dailyEntries, 1, 'Opening fill must count exactly once on new day');
      assert.equal(next.positions['XAU/USD']?.openDay, 2);
      assert.equal(next.pendingOrders.length, 0);
    }
    await prepare(5, 3);
    // The seeded balance is below the checkpoint target; still sufficient for the fill.
    await holdOvernight();
    await page.waitForSelector('#modal-checkpoint[open]');
    const checkpointSave = await snapshot(page);
    const checkpoint = checkpointSave.data;
    assert.equal(checkpoint.day, 5);
    assert.equal(checkpoint.pendingOrders.length, 1, 'No new-day entry before checkpoint confirmation');
    await page.click('#btn-cp-next');
    const afterCheckpoint = (await snapshot(page)).data;
    assert.equal(afterCheckpoint.day, 6);
    assert.equal(afterCheckpoint.dailyEntries, 1);
    assert.equal(afterCheckpoint.positions['XAU/USD']?.openDay, 6);
    // A reload/import during the checkpoint must not replay the paid night.
    await loadFixture(checkpointSave);
    const restoredCheckpoint = (await snapshot(page)).data;
    assert.equal(restoredCheckpoint.day, 6);
    assert.equal(restoredCheckpoint.dailyEntries, 1);
    assert.equal(restoredCheckpoint.positions['XAU/USD']?.openDay, 6);
    assert.equal(restoredCheckpoint.totalSwapCost, checkpoint.totalSwapCost);
    assert.equal(restoredCheckpoint.totalCheckpointFee, checkpoint.totalCheckpointFee);
    await prepare(30, 2);
    await holdOvernight();
    await page.waitForSelector('#modal-report[open]');
    assert.equal(await count(page, '#cnt-pos'), 0, 'Final report must not open an extra position');
    assert.equal(await count(page, '#cnt-hist'), seed.data.history.length + 1, 'Only carried position may close at final settlement');
    console.log('Regression passed: overnight quota, checkpoint confirmation, final-day termination');

    // Test actual debit, including partial/zero cash, without any pending order.
    const pos = seed.data.positions['USD/JPY'];
    const expectedSwap = Math.round(pos.margin * pos.leverage * 0.00008 * 0.5);
    assert.ok(expectedSwap > 40);
    for (const cash of [0, 40, expectedSwap + 100]) {
      await prepare(1, 1, { cash, pendingOrders: [], totalSwapCost: 7 });
      await holdOvernight();
      const result = (await snapshot(page)).data;
      assert.equal(result.totalSwapCost, 7 + Math.min(cash, expectedSwap));
      assert.equal(result.cash, cash - Math.min(cash, expectedSwap));
    }
    console.log('Regression passed: overnight swap ledger (zero, partial, full funding)');
    assert.deepEqual(errors, [], 'No browser errors in regressions');
  } finally {
    await context.close();
  }
}
