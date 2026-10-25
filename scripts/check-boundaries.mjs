#!/usr/bin/env node
/**
 * Deterministic boundary checks for Alli's sanctioned seams.
 * These enforce the app's security invariants where a full SAST
 * engine is weak or noisy (Rust). Keep each check narrow and explainable.
 *
 * Usage: node scripts/check-boundaries.mjs
 * Exit code 1 with a file:line report on any violation.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1").replaceAll("/", process.platform === "win32" ? "\\" : "/");

const checks = [
  {
    name: "F1 secrets: keyring used outside src-tauri/src/secrets",
    roots: ["src-tauri/src"],
    include: (p) => p.endsWith(".rs"),
    allow: (p) => p.includes("secrets"),
    regex: /\bkeyring\b/,
    hint: "API keys live only in src-tauri/src/secrets (Windows Credential Manager).",
  },
  {
    name: "F7 egress: reqwest used outside src-tauri/src/providers|search|reader|http",
    roots: ["src-tauri/src"],
    include: (p) => p.endsWith(".rs"),
    allow: (p) =>
      ["providers", "search", "reader"].some(
        (m) => p.includes(`\\${m}\\`) || p.includes(`/${m}/`),
      ) ||
      p.endsWith("\\reader.rs") ||
      p.endsWith("/reader.rs") ||
      p.endsWith("\\http.rs") ||
      p.endsWith("/http.rs"),
    regex: /\breqwest\b/,
    hint: "Outbound requests live in providers/search/reader; http.rs only builds the shared clients.",
  },
  {
    name: "F5 hook: process spawning anywhere in Rust",
    roots: ["src-tauri/src"],
    include: (p) => p.endsWith(".rs"),
    allow: () => false,
    regex: /std::process::Command|Command::new\s*\(/,
    hint: "Alli must never spawn processes.",
  },
  {
    name: "F4 capture: filesystem access in the capture seam",
    roots: ["src-tauri/src"],
    include: (p) => p.includes("capture"),
    allow: () => false,
    regex: /\b(std::fs|File::|OpenOptions|tempfile)\b/,
    hint: "Captures are memory-only: no filesystem access in src-tauri/src/capture.",
  },
  {
    name: "F2 rendering: raw HTML injection outside src/markdown",
    roots: ["src"],
    include: (p) => p.endsWith(".ts") || p.endsWith(".tsx"),
    allow: (p) => p.includes("markdown"),
    regex: /\.innerHTML\s*=|insertAdjacentHTML\s*\(/,
    hint: "Render markdown only through src/markdown (DOMPurify-sanitized).",
  },
  {
    name: "F1 storage: webview storage used for secrets/state",
    roots: ["src"],
    include: (p) => p.endsWith(".ts") || p.endsWith(".tsx"),
    allow: () => false,
    regex: /localStorage\.|sessionStorage\./,
    hint: "No webview storage in v1; secrets never touch the webview.",
  },
];

function* walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return; // directory may not exist yet
  }
  for (const entry of entries) {
    if (entry === "node_modules" || entry === "target" || entry === "dist" || entry === "gen") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) yield* walk(full);
    else yield full;
  }
}

let violations = 0;
for (const check of checks) {
  for (const rel of check.roots) {
    for (const file of walk(join(root, rel))) {
      if (!check.include(file) || check.allow(file)) continue;
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, i) => {
        if (check.regex.test(line)) {
          violations++;
          console.error(`FAIL [${check.name}] ${file}:${i + 1}: ${line.trim()}`);
          console.error(`      ${check.hint}`);
        }
      });
    }
  }
}

if (violations > 0) {
  console.error(`\nBoundary check failed with ${violations} violation(s).`);
  process.exit(1);
}
console.log("Boundary checks: OK");
