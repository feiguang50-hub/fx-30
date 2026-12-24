# AGENTS.md

Guidelines and local verification commands for contributors and coding agents working on `fx-30`.

## Architecture Guardrails

- **Single-file offline runtime**: `index.html` must remain a self-contained static HTML application that opens directly from disk in a browser with zero build step and zero external runtime dependencies.
- **Dev tooling only**: `package.json` and `package-lock.json` exist strictly for local and CI verification (`devDependencies` only; do not add runtime `dependencies` or require a bundler).

## Local Setup

Install the pinned `devDependencies`:

```bash
npm ci
```

If Chromium is not already installed on your machine for Playwright, install it once:

```bash
npx playwright install --with-deps chromium
```

> Note: `tests/smoke.mjs` automatically uses Playwright's installed Chromium binary and falls back to a local `/usr/bin/google-chrome` or `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` when available.

## Verification Commands (Matching CI)

Run the full CI verification suite locally before committing or opening a pull request:

```bash
npm test
```

(`npm run check` is an alias for `npm test`.)

You can also run each CI check individually:

```bash
npm run lint:html   # Validate index.html markup, tags, IDs, and attributes (html-validate)
npm run lint:css    # Lint the inline <style> block in index.html (stylelint + postcss-html)
npm run lint:js     # Lint both inline <script> blocks in index.html (eslint + eslint-plugin-html)
npm run test:smoke  # Boot index.html offline in headless Chromium and verify UI/canvases (Playwright)
```

All commands exit non-zero on any error and match `.github/workflows/ci.yml` step for step.
