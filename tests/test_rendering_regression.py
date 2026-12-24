#!/usr/bin/env python3
"""Automated browser regression checks for fx-30 scoped dirty-flag rendering and batched closes."""
import http.server
import os
import socketserver
import threading
import time
from playwright.sync_api import sync_playwright

REPO_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=REPO_DIR, **kwargs)

    def log_message(self, format, *args):
        pass


def start_server():
    httpd = socketserver.TCPServer(("127.0.0.1", 0), QuietHandler)
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    return httpd, port


def instrument_page(page):
    page.evaluate("""() => {
      window.__reg = {
        briefsAdded: 0, briefsRemoved: 0,
        histAdded: 0, histRemoved: 0,
        ohlcAdded: 0, ohlcRemoved: 0,
        equityDraws: 0, klineDraws: 0
      };
      function watch(id, addKey, remKey) {
        const el = document.getElementById(id);
        if (!el) return;
        const mo = new MutationObserver(muts => {
          for (const m of muts) {
            for (const n of m.addedNodes) {
              if (n.nodeType === 1) window.__reg[addKey] += 1 + n.querySelectorAll('*').length;
            }
            for (const n of m.removedNodes) {
              if (n.nodeType === 1) window.__reg[remKey] += 1 + n.querySelectorAll('*').length;
            }
          }
        });
        mo.observe(el, { childList: true, subtree: true });
      }
      watch('daily-brief-list', 'briefsAdded', 'briefsRemoved');
      watch('hist-list', 'histAdded', 'histRemoved');
      watch('chart-ohlc', 'ohlcAdded', 'ohlcRemoved');

      const wrapped = new WeakSet();
      function wrapCanvas(id, key) {
        const c = document.getElementById(id);
        if (!c) return;
        const ctx = c.getContext('2d');
        if (!ctx || wrapped.has(ctx)) return;
        wrapped.add(ctx);
        const origFillRect = ctx.fillRect.bind(ctx);
        ctx.fillRect = function(...args) {
          if (args[0] === 0 && args[1] === 0 && args[2] > 100 && args[3] > 50) {
            window.__reg[key] += 1;
          }
          return origFillRect(...args);
        };
      }
      wrapCanvas('equity-canvas', 'equityDraws');
      wrapCanvas('kline-canvas', 'klineDraws');
    }""")


def reset_reg(page):
    page.evaluate("""() => {
      for (const k of Object.keys(window.__reg)) window.__reg[k] = 0;
    }""")


def read_reg(page):
    return page.evaluate("() => ({ ...window.__reg })")


def ensure_paused(page, want_paused):
    is_paused = page.locator("#btn-pause").text_content().strip() == "继续"
    if is_paused != want_paused:
        page.click("#btn-pause")


def run_regression_suite(save_screenshots=False):
    httpd, port = start_server()
    url = f"http://127.0.0.1:{port}/index.html"
    errors = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                executable_path="/usr/bin/google-chrome",
                args=["--no-sandbox", "--disable-gpu"],
            )
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()
            page.on("pageerror", lambda err: errors.append(str(err)))
            page.goto(url, wait_until="load")
            page.wait_for_selector("#kline-canvas")

            # Use practice mode so checkpoints don't interrupt test flow
            page.select_option("#sel-mode", "practice")
            ensure_paused(page, True)
            page.click('.alloc-btn[data-alloc="0.1"]')
            page.click('.lev-btn[data-lev="5"]')
            page.click('.speed-btn[data-speed="4"]')
            instrument_page(page)

            # 1. History cards update immediately after a trade close
            page.click('.bottom-tab[data-tab="history"]')
            assert page.locator("#hist-list .subcard").count() == 0
            page.click("#btn-long")
            page.click("#btn-close-full")
            assert page.locator("#hist-list .subcard").count() == 1, "History card did not appear immediately after trade close"
            assert int(page.locator("#cnt-hist").text_content().strip()) == 1

            # Seed a few more trades for steady-state & analytics checks
            for _ in range(4):
                page.click("#btn-long")
                page.click("#btn-close-full")
            assert page.locator("#hist-list .subcard").count() == 5

            if save_screenshots:
                page.screenshot(path="/tmp/fx30-history.png")

            # 2. Steady-state 40+ ticks on history tab: 0 briefs/hist/ohlc element churn
            reset_reg(page)
            ensure_paused(page, False)
            time.sleep(3.1)
            ensure_paused(page, True)
            r_hist = read_reg(page)
            assert r_hist["klineDraws"] >= 35, f"Expected >=35 ticks, got {r_hist['klineDraws']}"
            assert r_hist["briefsAdded"] == 0 and r_hist["briefsRemoved"] == 0, f"Briefs churned on history tab: {r_hist}"
            assert r_hist["histAdded"] == 0 and r_hist["histRemoved"] == 0, f"History churned during steady ticks: {r_hist}"
            assert r_hist["ohlcAdded"] == 0 and r_hist["ohlcRemoved"] == 0, f"OHLC churned during steady ticks: {r_hist}"
            # Verify OHLC text values are populated
            assert page.locator("#ohlc-o").text_content().strip() != "-"
            assert page.locator("#ohlc-c").text_content().strip() != "-"

            # 3. Equity curve redraws on tab switch (including after background trade closes)
            reset_reg(page)
            page.click('.bottom-tab[data-tab="analytics"]')
            r_switch = read_reg(page)
            assert r_switch["equityDraws"] >= 1, f"Expected equity redraw on tab switch to analytics: {r_switch}"
            assert int(page.locator("#an-cnt").text_content().strip()) == 5

            if save_screenshots:
                page.screenshot(path="/tmp/fx30-analytics.png")

            # 4. Steady-state 40+ ticks on analytics tab: 0 equity canvas redraws & 0 briefs/ohlc churn
            reset_reg(page)
            ensure_paused(page, False)
            time.sleep(3.1)
            ensure_paused(page, True)
            r_an = read_reg(page)
            assert r_an["klineDraws"] >= 35, f"Expected >=35 ticks, got {r_an['klineDraws']}"
            assert r_an["equityDraws"] == 0, f"Expected 0 equity redraws during steady analytics ticks: {r_an}"
            assert r_an["briefsAdded"] == 0 and r_an["briefsRemoved"] == 0, f"Briefs churned on analytics tab: {r_an}"
            assert r_an["ohlcAdded"] == 0 and r_an["ohlcRemoved"] == 0, f"OHLC churned on analytics tab: {r_an}"

            # 5. Equity curve redraws on theme toggle & color convention toggle
            reset_reg(page)
            page.click("#btn-theme-offline")
            r_theme = read_reg(page)
            assert r_theme["equityDraws"] == 1, f"Expected 1 equity redraw on theme toggle: {r_theme}"
            # Toggle back to original theme
            page.click("#btn-theme-offline")

            reset_reg(page)
            page.click("#btn-color-conv")
            r_color = read_reg(page)
            assert r_color["equityDraws"] == 1, f"Expected 1 equity redraw on color convention toggle: {r_color}"
            # Toggle back
            page.click("#btn-color-conv")

            # 6. Background trade close while on positions tab -> switch to analytics triggers redraw & updates count
            page.click('.bottom-tab[data-tab="positions"]')
            page.click("#btn-long")
            page.click("#btn-close-full")
            reset_reg(page)
            page.click('.bottom-tab[data-tab="analytics"]')
            r_bg = read_reg(page)
            assert r_bg["equityDraws"] >= 1, f"Expected equity redraw after background close + tab switch: {r_bg}"
            assert int(page.locator("#an-cnt").text_content().strip()) == 6

            # 7. Daily briefs update on day change
            page.click('.bottom-tab[data-tab="positions"]')
            reset_reg(page)
            day_before = page.locator("#hdr-day-badge").text_content().strip()
            page.click("#btn-end-day")
            day_after = page.locator("#hdr-day-badge").text_content().strip()
            r_day = read_reg(page)
            assert day_before != day_after, f"Day did not advance: {day_before} -> {day_after}"
            assert r_day["briefsAdded"] > 0, f"Expected daily briefs to update on day change: {r_day}"
            assert page.locator("#daily-brief-list .brief-item").count() == 2

            # 8. Bulk close (#btn-close-all) with 3 open positions: 1 kline redraw, 0 briefs churn, all panels updated
            for sym in ["USD/JPY", "XAU/USD", "GBP/JPY"]:
                page.click(f'.inst-tab[data-sym="{sym}"]')
                page.click("#btn-long")
            assert int(page.locator("#cnt-pos").text_content().strip()) == 3

            if save_screenshots:
                page.screenshot(path="/tmp/fx30-positions.png")

            reset_reg(page)
            page.click("#btn-close-all")
            r_bulk = read_reg(page)
            assert r_bulk["klineDraws"] == 1, f"Expected 1 kline redraw on close-all, got {r_bulk}"
            assert r_bulk["briefsAdded"] == 0 and r_bulk["briefsRemoved"] == 0, f"Expected 0 briefs churn on close-all: {r_bulk}"
            assert int(page.locator("#cnt-pos").text_content().strip()) == 0
            assert int(page.locator("#cnt-hist").text_content().strip()) == 9

            # Verify history tab immediately reflects all 3 newly closed positions
            page.click('.bottom-tab[data-tab="history"]')
            assert page.locator("#hist-list .subcard").count() == 9

            # 9. Overnight modal bulk close (#btn-ov-close) with 3 open positions
            page.click('.bottom-tab[data-tab="positions"]')
            for sym in ["USD/JPY", "XAU/USD", "GBP/JPY"]:
                page.click(f'.inst-tab[data-sym="{sym}"]')
                page.click("#btn-long")
            assert int(page.locator("#cnt-pos").text_content().strip()) == 3
            page.click("#btn-end-day")
            page.wait_for_selector("#modal-overnight:not(.hidden)")
            page.click("#btn-ov-close")
            assert int(page.locator("#cnt-pos").text_content().strip()) == 0
            assert int(page.locator("#cnt-hist").text_content().strip()) == 12

            assert not errors, f"Uncaught page errors: {errors}"
            print("ALL REGRESSION CHECKS PASSED!")
            browser.close()
    finally:
        httpd.shutdown()


if __name__ == "__main__":
    run_regression_suite(save_screenshots=os.environ.get("SAVE_SCREENSHOTS") == "1")
