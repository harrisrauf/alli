// Dev utility: capture UI screenshots of the production build with the mock
// backend. Usage: node scripts/screenshots.mjs   (dist must be built)
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const PORT = 4174;
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = process.argv[2] ?? join(tmpdir(), "alli-shots");

async function waitForServer(url, timeoutMs = 30_000) {
  const start = Date.now();
  for (;;) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() - start > timeoutMs) throw new Error("preview server did not start");
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

mkdirSync(OUT, { recursive: true });

const server = spawn(
  "npx",
  ["vite", "preview", "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"],
  { shell: true, stdio: "ignore" },
);

try {
  await waitForServer(BASE);
  const browser = await chromium.launch();

  // --- compact idle, light + dark -----------------------------------------
  const compact = await browser.newPage({ viewport: { width: 500, height: 500 } });
  await compact.goto(`${BASE}/?mock=1`);
  await compact.getByTestId("compact-monogram").waitFor();
  await compact.screenshot({ path: `${OUT}/compact-idle-light.png` });

  await compact.emulateMedia({ colorScheme: "dark" });
  await compact.waitForTimeout(300);
  await compact.screenshot({ path: `${OUT}/compact-idle-dark.png` });
  await compact.emulateMedia({ colorScheme: "light" });

  // --- add a provider, then capture the model menu ------------------------
  const wide = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await wide.goto(`${BASE}/?mock=1`);
  await wide.getByTestId("setup-card-expanded-add").click();
  await wide.screenshot({ path: `${OUT}/settings-modal-light.png` });
  await wide.emulateMedia({ colorScheme: "dark" });
  await wide.waitForTimeout(200);
  await wide.screenshot({ path: `${OUT}/settings-modal-dark.png` });
  await wide.emulateMedia({ colorScheme: "light" });
  await wide.getByTestId("provider-preset").selectOption("commandcode");
  await wide.getByTestId("provider-save").click();
  await wide.getByTestId("settings-close").click();
  await wide.getByTestId("expanded-model").click();
  await wide.getByTestId("model-mock-fast").waitFor();
  await wide.screenshot({ path: `${OUT}/model-menu.png` });
  await wide.getByTestId("model-mock-fast").click();
  await wide.screenshot({ path: `${OUT}/expanded-light.png` });

  await browser.close();
  console.log("shots written to", OUT);
} finally {
  server.kill();
}
