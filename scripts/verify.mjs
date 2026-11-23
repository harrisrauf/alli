#!/usr/bin/env node
/**
 * Canonical verification for Alli. Runs the full non-UI gate stack:
 *   1. frontend build (tsc + vite)
 *   2. frontend tests (vitest)
 *   3. Rust formatting check
 *   4. Rust lints (clippy, warnings denied)
 *   5. Rust tests
 *   6. security boundary greps
 *
 * Usage: node scripts/verify.mjs
 * Exit code 0 = all gates passed.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const steps = [
  { label: "Frontend build (tsc + vite)", cmd: "npm run build", cwd: root },
  { label: "Frontend size budget", cmd: "node scripts/check-size.mjs", cwd: root },
  { label: "Frontend tests (vitest)", cmd: "npm test", cwd: root },
  { label: "Rust format", cmd: "cargo fmt --check", cwd: join(root, "src-tauri") },
  { label: "Rust clippy", cmd: "cargo clippy --all-targets -- -D warnings", cwd: join(root, "src-tauri") },
  { label: "Rust tests", cmd: "cargo test --all", cwd: join(root, "src-tauri") },
  { label: "Security boundary checks", cmd: "node scripts/check-boundaries.mjs", cwd: root },
  { label: "UI flows (Playwright, production build + mock backend)", cmd: "npm run e2e", cwd: root },
];

let failed = false;
for (const { label, cmd, cwd } of steps) {
  console.log(`\n=== ${label} ===`);
  const result = spawnSync(cmd, { cwd, stdio: "inherit", shell: true });
  if (result.status !== 0) {
    console.error(`\nFAILED: ${label}`);
    failed = true;
    break;
  }
}

console.log(failed ? "\nVERIFY: FAILED" : "\nVERIFY: OK");
process.exit(failed ? 1 : 0);
