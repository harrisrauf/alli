# Why Alli exists

## The tax nobody invoices you for

Every question to an LLM costs a tab switch. Select the text. Take a screenshot. Open a browser. Type a URL. Wait for a chat UI to load. Paste. Type. Wait. Switch back.

That routine has been measured, and it costs more than it feels like it does.

- **Interrupted work takes 23 minutes and 15 seconds to resume.** Gloria Mark, Daniela Gudith, and Ulrich Klocke tracked knowledge workers and measured the average time to return to an interrupted task: 23 minutes and 15 seconds (CHI 2008). The same study found people speed up to compensate, and finish under more stress.
- **The switching is the workday.** The same research group found information workers switch activities every 3 minutes and 5 seconds on average (CHI 2005). A tool that demands a new screen for every question manufactures the switches it claims to save you from.
- **Switching leaves residue.** Sophie Leroy showed that moving to a new task before finishing the last one keeps part of your attention on the old task, and the next task performs worse (Organizational Behavior and Human Decision Processes, 2009). The cause is structural, not a discipline problem.
- **Every switch has a cost, even with preparation.** Stephen Monsell's review of task switching found responses are slower and more error prone right after a switch. Preparation reduces the cost. It never removes it (Trends in Cognitive Sciences, 2003).

Alli's design is a direct answer to each one.

| The finding | The design |
|---|---|
| 23 minutes to resume | The answer arrives where the question was asked. You never leave. |
| A switch every 3 minutes | No tab, no URL, no new screen. |
| Attention residue | Alli renders in the palette you chose, over the app you were using. No new colors, no new layout to re-learn. |
| Switch costs persist | One chord replaces navigation. There is nowhere to go. |

## One chord, zero navigation

Alt+Shift+A summons the window over your current work, 0.04 seconds from keypress to focused. The text you were reading is already in the composer (Alt+Shift+C). The region of the screen that matters is already attached (Alt+Shift+S). Ctrl+J and Ctrl+L walk your history.

There is no page to load and no state to rebuild. Ask, read, dismiss. The work underneath is exactly where you left it.

## Seconds, measured

Release build, this repository, re-measured whenever something changes.

| Moment | Measured |
|---|---|
| Cold start, process start to real window (p50) | 1.85 s |
| Summon, chord to focused window (p50) | 0.04 s (42 ms) |
| Snipping overlay on screen | 0.06 s (55 ms) |
| Snip preview on screen | 0.17 s (171 ms) |
| Idle CPU | 0.03 to 0.17% of one core |
| Installer | 4.91 MB |
| The whole app | 13 MB |

A claim without a measurement does not go in this document.

## Scope is a safety feature

Alli is not an agent. It cannot run commands, cannot read your files unless you hand one over, does not watch your screen, and does not chain tools on its own.

That restraint is the point. An assistant with no ambient access is an assistant you can leave running while you work on something that matters. It answers when called. It does not act while you are not looking.

## Trust is architecture

- Your API keys live in Windows Credential Manager and are read inside the Rust process, only when a request is made. They never enter the interface, the database, or a log.
- Screenshots exist in memory for one model call. They are never written to disk and never stored in the database.
- The interface cannot reach the internet. A strict content security policy leaves the webview with the app's own channels and nothing else.
- Updates are signed. A manifest and bundle from GitHub are verified against a key embedded in the app before anything is staged.
- There is no telemetry. The app makes zero external connections at idle.

You always know what is going out and what is coming in.

## 13 MB, on purpose

Alli is built with Rust and TypeScript and rides the rendering engine Windows already ships. The whole app is 13 MB, the installer 4.91 MB. Nothing is bundled twice, no framework sits between you and the window, and there is no updater daemon or service to babysit.

Lightweight is not a slogan here. It is the reason the app can stay open all day without asking for anything.

## Built by its own user

Alli started as a personal tool. I was studying, switching tabs between notes and chat windows, losing the thread every time. The fix was not a better model. It was putting the model where the question was.

What began as a local utility became an app small enough to leave running, fast enough to summon mid-sentence, and careful enough to hand to someone else.

## What stays true

The numbers get re-measured, the palette may change, the feature list will grow. Three things will not: no telemetry, no ambient access to your machine, and no waiting for a new screen to load before you can ask a question.

## Sources

- Mark, G., Gudith, D., & Klocke, U. (2008). The Cost of Interrupted Work: More Speed and Stress. CHI 2008.
- Mark, G., González, V. M., & Harris, J. (2005). No Task Left Behind? Examining the Nature of Fragmented Work. CHI 2005.
- Leroy, S. (2009). Why is it so hard to do my work? The challenge of attention residue when switching between work tasks. Organizational Behavior and Human Decision Processes, 109(2), 168-181.
- Monsell, S. (2003). Task switching. Trends in Cognitive Sciences, 7(3), 134-140.
- Rogers, R. D., & Monsell, S. (1995). Costs of a predictable switch between simple cognitive tasks. Journal of Experimental Psychology: General, 124(2), 207-231.
