# AGENTS.md

Guidelines for contributors and coding agents working on `fx-30`.

## Architecture Constraint: Zero Runtime Dependencies

- `index.html` **must remain a standalone single-file static HTML page** that opens directly from disk in any modern browser offline, with **zero runtime dependencies** and **no build or bundling step**.
- Do **not** split `index.html` into external JS/CSS bundles or add runtime `dependencies` to `package.json`.
- All Node.js packages in `package.json` are **dev-only** (`devDependencies`) used strictly for local linting, formatting, and pre-commit hooks.

## Setup

Install dev-only tooling and register the `lefthook` pre-commit hook:

```bash
npm install
```

Running `npm install` automatically executes the `prepare` script (`lefthook install`) to configure Git's `pre-commit` hook.

## Local Verification Commands

Run the full verification suite before committing or opening a pull request:

```bash
npm run check
```

`npm run check` runs all linters and the formatter check in strict mode and exits non-zero on any error. Individual check commands:

- **HTML structure (`htmlhint`)**:

  ```bash
  npm run lint:html
  ```

- **Inline CSS (`stylelint` with `postcss-html`)**:

  ```bash
  npm run lint:css
  ```

- **Inline JavaScript (`eslint` with `eslint-plugin-html`)**:

  ```bash
  npm run lint:js
  ```

- **Formatting check (`prettier`)**:

  ```bash
  npm run format:check
  ```

- **Auto-format files (`prettier`)**:

  ```bash
  npm run format
  ```

## Pre-Commit Hooks

`lefthook.yml` runs strict checks automatically on staged files during `git commit`:

- `htmlhint` on staged `*.html` files
- `stylelint` on staged `*.html` files
- `eslint` on staged `*.{html,mjs,js}` files
- `prettier --check` on staged `*.{html,mjs,js,json,yml,yaml,md}` files

If any check fails, the commit is aborted with a non-zero exit code. Fix the reported issues instead of bypassing hooks.

## Code Conventions

- Follow `.editorconfig` (UTF-8, LF line endings, final newline, 2-space indentation).
- Use `const`/`let` (no `var`) and strict equality (`===`/`!==`) across all inline `<script>` blocks in `index.html`.
- After editing `index.html`, verify it still opens and runs cleanly directly from disk in a browser without any dev server or `node_modules`.
