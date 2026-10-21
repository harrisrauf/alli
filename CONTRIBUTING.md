# Contributing to Alli

Alli is a desktop AI app for Windows, built to stay small, fast, and safe. Contributions that respect that shape are welcome.

## Before you start

- Read the [README](README.md) and [Why Alli exists](PHILOSOPHY.md). They define what the product is and what it refuses to be.
- For security-sensitive work (keys, capture, rendering, input, network), read [SECURITY.md](SECURITY.md) first.
- By contributing, you agree your work is licensed under the [MIT license](LICENSE).

## Setup

```bash
git clone https://github.com/harrisrauf/ally.git
cd ally
git config core.hooksPath .githooks
npm ci
npm run tauri dev
```

Node.js 20 or newer, Rust stable, and the WebView2 runtime are required. Quit a running Alli first: the app is single-instance, so a second launch hands off instead of starting a new process.

## The gate

Every change must pass the canonical gate before it lands:

```bash
node scripts/verify.mjs
```

It builds the frontend, runs the Vitest suite, runs Rust format, clippy, and tests, checks the security boundaries, and drives the Playwright UI flows. A red gate is not a merge candidate.

## How to make a change

1. **Open an issue first** for anything larger than a small fix. Say what you want to change and why.
2. **Keep the seams thin.** Pure logic in small modules with unit tests. OS and IPC glue stays minimal. Invariants have one sanctioned path: secrets, outbound requests, the database, rendered HTML, screen capture, and IPC each have a single module to go through. Do not route around them.
3. **Add evidence with the change.** A bug fix comes with the test that failed first. A feature comes with tests and, for interface work, a rendered check.
4. **Keep the voice.** Match the README: short, plain, specific. No em dashes, no marketing filler, no exclamation marks.
5. **Commits:** imperative, one logical change each, for example `Quick-copy: tolerate held modifiers`. Put the verification in the pull request, not the commit body.
6. **Pull requests:** describe the problem, the approach, and the verification. Screenshots for visual changes. The maintainer lands changes on `main` after a green gate.

## Good first issues

Look for issues labelled `good first issue`. They are scoped, real, and come with pointers. If nothing fits, documentation fixes and small interface polish are always welcome.

## Reporting bugs

Include what you expected, what happened, steps to reproduce, your Windows version, and whether a local model or a hosted provider was in use. Never include an API key.

## Security

Do not open a public issue for a vulnerability. Follow [SECURITY.md](SECURITY.md) and use GitHub's private advisory flow.

## Conduct

Be direct, be kind, assume good intent, and critique the work rather than the person. Harassment and exclusionary behavior are not welcome.
