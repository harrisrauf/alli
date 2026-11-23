#!/usr/bin/env node
/**
 * Frontend size budget. The shipped asset set is reviewed; this gate makes
 * growth visible before it lands (a dependency or grammar set can add 100 KB
 * without a test failing). Fonts are already compressed and are counted in the
 * total, so keep the budgets tied to a measured build.
 */
import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const budgets = {
  js: 360 * 1024,
  css: 48 * 1024,
  total: 800 * 1024,
};

let js = 0;
let css = 0;
let total = 0;
const maps = [];

function walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      walk(path);
      continue;
    }
    const size = statSync(path).size;
    total += size;
    if (entry.name.endsWith(".js")) js += size;
    if (entry.name.endsWith(".css")) css += size;
    if (entry.name.endsWith(".map")) maps.push(path);
  }
}

walk(dist);

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
const failures = [];
if (js > budgets.js) failures.push(`JS ${kb(js)} exceeds ${kb(budgets.js)}`);
if (css > budgets.css) failures.push(`CSS ${kb(css)} exceeds ${kb(budgets.css)}`);
if (total > budgets.total) failures.push(`total ${kb(total)} exceeds ${kb(budgets.total)}`);
if (maps.length > 0) failures.push(`${maps.length} source map file(s) in dist`);

if (failures.length > 0) {
  console.error(`Frontend size budget: FAILED\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log(`Frontend size budget: OK (JS ${kb(js)}, CSS ${kb(css)}, total ${kb(total)})`);
