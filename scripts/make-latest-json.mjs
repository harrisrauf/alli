#!/usr/bin/env node
/**
 * Builds the Tauri updater manifest (`latest.json`) from the NSIS bundle so a
 * release can be uploaded to GitHub without the CI action (CI stays off).
 *
 * Prereqs: `npx tauri build --bundles nsis` with TAURI_SIGNING_PRIVATE_KEY set
 * and `bundle.createUpdaterArtifacts` enabled — Tauri signs the NSIS payload
 * in place and emits:
 *   src-tauri/target/release/bundle/nsis/Alli_<version>_x64-setup.exe
 *   src-tauri/target/release/bundle/nsis/Alli_<version>_x64-setup.exe.sig
 * (Newer Tauri versions may emit a separate `.nsis.zip` payload instead; this
 * script accepts either.)
 *
 * Usage: node scripts/make-latest-json.mjs [--notes "what changed"] [--repo owner/name]
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const argValue = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const repo = argValue("--repo") ?? "harrisrauf/alli";
const notes = argValue("--notes") ?? "";

const bundleDir = fileURLToPath(new URL("../src-tauri/target/release/bundle/nsis/", import.meta.url));
const config = JSON.parse(
  readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
);
const version = config.version;

const files = readdirSync(bundleDir);
const updaterPayload =
  files.find((name) => name.endsWith(".nsis.zip")) ??
  files.find((name) => name.endsWith("-setup.exe") && files.includes(`${name}.sig`));
if (!updaterPayload) {
  console.error(`No signed updater bundle in ${bundleDir}.`);
  console.error("Build with createUpdaterArtifacts + TAURI_SIGNING_PRIVATE_KEY first.");
  process.exit(1);
}
const signature = readFileSync(join(bundleDir, `${updaterPayload}.sig`), "utf8").trim();

const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    "windows-x86_64": {
      signature,
      url: `https://github.com/${repo}/releases/download/v${version}/${updaterPayload}`,
    },
  },
};

const out = join(bundleDir, "latest.json");
writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Wrote ${out}`);
console.log(
  `Release v${version}: upload ${updaterPayload}, ${updaterPayload}.sig, latest.json` +
    (updaterPayload.endsWith(".zip") ? " (and the setup .exe)." : "."),
);
