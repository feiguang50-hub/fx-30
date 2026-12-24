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

## GitHub Pages Deployment Verification (CI Parity)

Non-runtime repository files (`README.md`, `LICENSE`, `docs/`, etc.) must not be published in the GitHub Pages artifact.
The `verify` job in `.github/workflows/deploy-pages.yml` validates `index.html` before staging strictly `index.html` and `.nojekyll` into `_site/`.
Run the exact same validation command locally before committing changes to `index.html`:

```bash
node - <<'EOF'
const fs = require('fs');
const vm = require('vm');

const html = fs.readFileSync('index.html', 'utf8');
if (!html.trim()) {
  throw new Error('index.html is empty');
}

const requiredMarkers = [
  '<!DOCTYPE html>',
  '<html',
  '<head>',
  '</head>',
  '<title>',
  '</title>',
  '<style>',
  '</style>',
  '<body>',
  '</body>',
  '</html>',
];

for (const marker of requiredMarkers) {
  if (!html.includes(marker)) {
    throw new Error(`Missing required marker in index.html: ${marker}`);
  }
}

const openScriptCount = (html.match(/<script(?:\s[^>]*)?>/gi) || []).length;
const closeScriptCount = (html.match(/<\/script>/gi) || []).length;
if (openScriptCount !== closeScriptCount || openScriptCount < 2) {
  throw new Error(
    `Unexpected <script> tag count in index.html: open=${openScriptCount}, close=${closeScriptCount}`
  );
}

const scriptBlocks = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
if (scriptBlocks.length !== openScriptCount) {
  throw new Error('Malformed or nested <script> tags detected in index.html');
}

scriptBlocks.forEach((match, index) => {
  const code = match[1];
  if (!code.trim()) {
    throw new Error(`Empty <script> block #${index + 1} in index.html`);
  }
  new vm.Script(code, { filename: `index.html#script-${index + 1}` });
});

console.log(
  `Validated index.html (${Buffer.byteLength(html, 'utf8')} bytes, ${scriptBlocks.length} script blocks)`
);
EOF
```

### Local Staging and Checksum Check

To verify the scoped Pages staging directory (`_site/`) and SHA-256 checksum manifest locally:

```bash
rm -rf _site SHA256SUMS.txt
mkdir -p _site
cp index.html _site/index.html
: > _site/.nojekyll
sha256sum _site/index.html > SHA256SUMS.txt
sha256sum -c SHA256SUMS.txt
rm -rf _site SHA256SUMS.txt
```

## GitHub Pages Deployment Settings

This repository deploys via `.github/workflows/deploy-pages.yml` rather than legacy branch mode (`main /`).
In GitHub repository settings, ensure **Settings -> Pages -> Build and deployment -> Source** is set to **GitHub Actions** (`build_type: workflow`).
