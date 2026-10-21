# Security policy

Alli is a local-first app that holds your API keys and, for a single model call, your screen. Security reports are taken seriously.

## Supported versions

Alli is pre-1.0. Security fixes land on the latest published release. Older versions are not supported.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: go to the **Security** tab of this repository and choose **Report a vulnerability**. Do not open a public issue.

Please include:

- The Alli version and Windows version.
- What you expected and what happened.
- Reproduction steps or a proof of concept.
- Relevant logs, with keys and personal data removed.

Never include API keys, screenshots of your desktop, or private conversations. If a proof of concept needs a key, use a throwaway one.

## What to expect

- Acknowledgement within 72 hours.
- A triage decision and a timeline, or a clear explanation if the report is out of scope.
- Credit in the release notes if you want it.

## Scope

In scope:

- Secret handling and the Windows Credential Manager boundary.
- The memory-only screenshot invariant and the capture indicator.
- IPC validation and the webview content security policy.
- Update signing and the release manifest.
- Dependency and supply-chain issues in the shipped app.

Out of scope:

- Attacks that require physical access to an unlocked machine.
- Vulnerabilities in third-party model providers.
- Issues in unsupported Windows versions.
- Social engineering.
- The development-only `tools/stt-server` (it binds to localhost and is not bundled).

## Ground rules

Alli never sends telemetry. It never reads the clipboard in the background. It never writes captures to disk. Any report that contradicts one of those guarantees is a serious bug and should be sent privately, immediately.
