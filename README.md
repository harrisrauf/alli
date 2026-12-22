# Alli

**One chord. Your machine. An answer.**

<div align="center">

<img src="assets/hero.png" alt="Alli open over a chat in the Noir dark palette" width="880">

</div>

[![Platform](https://img.shields.io/badge/platform-Windows%2011%20%7C%2010-2f6fdf?style=flat-square)](#install)
[![Built with Tauri](https://img.shields.io/badge/built%20with-Tauri%20v2-24c8db?style=flat-square)](https://tauri.app)
[![Rust](https://img.shields.io/badge/backend-Rust-dea584?style=flat-square)](#stack)
[![TypeScript](https://img.shields.io/badge/frontend-TypeScript-3178c6?style=flat-square)](#stack)
[![No telemetry](https://img.shields.io/badge/telemetry-none-3c9a5f?style=flat-square)](#security-is-architecture)
[![License: MIT](https://img.shields.io/badge/license-MIT-2f6fdf?style=flat-square)](LICENSE)

[The problem](#the-problem) · [Features](#what-it-does) · [Speed](#speed-measured) · [Security](#security-is-architecture) · [FAQ](#faq) · [Install](#install) · [Philosophy](PHILOSOPHY.md) · [Website](https://alli-site.up.railway.app)

## The problem

Every question to an LLM costs a tab switch. Select. Screenshot. Open a browser. Type a URL. Wait for a chat UI to load. Paste. Type. Wait. Switch back.

That tax compounds. Interrupted work takes about 23 minutes to resume (CHI 2008), and a tool that makes you open a new screen for every question is where those minutes go.

## What Alli does about it

Alli is a desktop AI app for Windows that you summon over your work. Alt+Shift+A and it is in front of you 0.04 seconds later, running on your own API key or a local model. The text you were reading is already in the composer. The region of the screen that matters is already attached. Ctrl+J and Ctrl+L walk your history.

Ask, read, dismiss. When you are done, it hides, and the work underneath is exactly where you left it.

<img src="assets/palettes.gif" alt="Alli cycling through its six palettes: Paper, Mist, Sand, Noir, Slate, and Ember" width="880">

*Six palettes, light and dark. The dark ones wear gold.*

## The chords

| Chord | What it does |
|---|---|
| Alt+Shift+A | Summon Alli over any app, or hide it. Rebindable in Settings. |
| Alt+Shift+C | Copy the selection under your cursor into the composer. |
| Alt+Shift+S | Snip a region of the screen into the chat. |
| Ctrl+J / Ctrl+L | Walk older and newer chats. |
| Enter / Shift+Enter | Send, or start a new line. |
| Esc | Close panels and dialogs. |

## What it does

- **Ask anywhere.** Streamed answers with a typewriter pace, collapsible thinking, and a stop button that never loses the partial reply. Sessions persist, and Ctrl+J and Ctrl+L walk your timeline.
- **Quick-copy (Alt+Shift+C).** Highlight text anywhere, press the chord, and it arrives in the composer as a quoted block with the caret waiting for your question. The grabbed text is used once and never logged.
- **Snip and ask (Alt+Shift+S).** Drag a region over any app. The crop lands in the chat before your hand leaves the mouse, mapped one source pixel to one device pixel at any display scale. One Backspace clears the untouched prompt.
- **Hand it a file.** Pick images or text and code files with the + in the composer, or paste an image straight from the clipboard. Up to three per message. The content rides one request, is never stored, and the transcript keeps a small attached marker.
- **Screen awareness, on your terms.** Off, ask, or auto. Captures live in memory for a single model call, always show the indicator, and are declined while the window is hidden.
- **Skills without the scripts.** Instructions-only skills in the agentskills.io format. Import by paste, folder, or repository URL; bundled scripts are stripped and never run. Four ship in the box: Summarize, Explain simply, Draft reply, Translate.
- **Bring your own provider.** Presets for OpenAI, Anthropic (Claude), Google Gemini, DeepSeek, xAI (Grok), Mistral AI, Together AI, Cerebras, OpenCode, and Command Code, or any OpenAI-compatible base URL. Ollama, LM Studio, and llama.cpp are detected on their common ports.
- **Search and read.** Web search through your Brave, Tavily, or SearXNG backend. Shared links are fetched with plain HTTP, framed as untrusted data, and answered from.
- **Voice, local if you want it.** Click the mic, speak, review. The bundled development server transcribes on your own machine; any OpenAI-compatible speech endpoint works too.
- **Memory with receipts.** Automatic condensation at 256k tokens, with a visible marker and the raw transcript never deleted. Name, work, and instructions travel with every request if you want them to.
- **Signed updates.** Alli checks the latest GitHub release, verifies a minisign signature, stages the download, and offers a restart chip only while idle. It never restarts mid-conversation.

## Speed, measured

Release-build numbers from this repository, not adjectives.

| Moment | Measured |
|---|---|
| Cold start, process start to real window (p50) | **1.85 s** |
| Summon, chord to focused window (p50) | **0.04 s** (42 ms) |
| Snipping overlay on screen | **0.06 s** (55 ms) |
| Snip preview on screen | **0.17 s** (171 ms) |
| Idle CPU | **0.03 to 0.17% of one core** |
| Idle memory, whole WebView2 process tree | **~209 MB private** |
| Installer | **4.91 MB** |
| The whole app | **13 MB** |

## Security is architecture

- **Your keys never leave the vault.** API keys live in Windows Credential Manager, are read in Rust at call time, and never touch the interface, the database, or a log line.
- **Screenshots are memories, not files.** A capture exists only in memory for one model call, with the indicator pulse and chip always shown.
- **The interface cannot reach the internet.** A strict content security policy allows the app's own channels and nothing else. Every outbound request lives in a narrow, reviewed Rust seam.
- **Updates are signed.** The manifest and bundle come from GitHub, and a minisign signature is checked before anything is staged. A tampered download is refused.
- **No telemetry. Not a byte.** The app process makes zero external connections at idle. The boundaries are enforced by an automated gate on every change.

## Accessible by default

- Every action is reachable by keyboard, and focus is always visible.
- The interface stays usable at **400 px wide** and scales to a full desktop.
- Motion honors **reduced-motion preferences**, and interface transitions stay within 120 to 160 ms. Status indicators keep their meaning, never their noise.
- Body text and code panes are contrast-tuned across all six palettes, so you can pick the one your eyes prefer.

## How Alli compares

| | Browser AI sidebar | Desktop AI agents | Alli |
|---|---|---|---|
| Where it lives | A tab you switch to | A process watching your work | Over any app, one chord away |
| Context | Copies and pastes | Reads your files and screen | Only what you hand it |
| Autonomy | None | Runs tool loops on its own | None, by design |
| Your data | Account and cloud | Varies by vendor | Your key, your disk, no telemetry |
| Captures | Uploaded | Often retained | Memory only, one call |
| Updates | Automatic and opaque | Vendor-controlled | Signed GitHub releases |

## FAQ

**Is Alli an AI agent?**  
No. Alli is deliberately non-agentic: it cannot run commands, chain tools, or read a file you did not hand it. It answers when called and gets out of the way.

**Does Alli work with local models?**  
Yes. Configure any OpenAI-compatible endpoint, including Ollama, LM Studio, and llama.cpp, which Alli detects on their common ports. With a local model, nothing leaves the machine at all.

**Is Alli free?**  
Yes. Alli is MIT licensed. Model usage is billed by the provider you choose, and a local model costs nothing to run.

**What leaves my machine?**  
Only traffic you cause: requests to your provider, your chosen search backend, links you share, images or files you attach to a message, and the update manifest check. There is no analytics, no telemetry, and the interface itself cannot make network calls.

**Does Alli store my screenshots?**  
No. Captures exist in memory for one model call, are never written to disk or the database, and always show a visible indicator.

**What files can I attach?**  
Images (png, jpg, webp, gif) and text or code files. Up to three per message. Attachments ride one request and are never stored; the transcript keeps a small marker with their names.

**Which Windows versions are supported?**  
Windows 11 is the primary target. Windows 10 works on a best-effort basis, without native rounded corners.

**How is this different from a browser AI sidebar?**  
There is no tab, no login, and no lost context. Alli rides over every app with one chord, uses your own key, and keeps its history local.

## Install

**Released builds:** download the latest Windows installer from [Releases](https://github.com/harrisrauf/alli/releases/latest), or visit [alli-site.up.railway.app](https://alli-site.up.railway.app).

**From source:** Node.js 20 or newer, Rust stable, and the WebView2 runtime (preinstalled on Windows 11).

```bash
git clone https://github.com/harrisrauf/alli.git
cd alli
git config core.hooksPath .githooks   # secret-scanning pre-commit hook
npm ci
npm run tauri dev                     # first Rust build takes a few minutes
```

Run the canonical gate before any commit:

```bash
node scripts/verify.mjs
```

## Stack

Tauri v2 with a Rust backend, a vanilla TypeScript frontend built by Vite, and SQLite with full-text search. Local-first by design: no backend service, no accounts, no server-side state. Windows 11 primary, Windows 10 best effort. The whole app is 13 MB.

## Philosophy and docs

- [Why Alli exists](PHILOSOPHY.md): the research behind the tab tax, and the design that answers it
- [Security policy](SECURITY.md): how to report a vulnerability
- [Contributing](CONTRIBUTING.md): setup, the gate, and how changes land
- [MIT license](LICENSE)

## Contributing

Ideas, bug reports, and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md), keep the gate green, and be kind. Security reports belong in the private advisory flow described in [SECURITY.md](SECURITY.md).

If Alli earns a place on your machine, **star the repository**. Stars are how the next person finds it.

## License

MIT. See [LICENSE](LICENSE).
