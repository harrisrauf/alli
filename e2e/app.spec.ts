import { expect, test, type Page } from "@playwright/test";

// UI-flow tests against the production build with the mock backend (`?mock=1`).
// These drive the real DOM/UX; the Rust core is covered by cargo tests and the
// app shell by tauri-driver in a later phase.

async function addProvider(page: Page): Promise<void> {
  await page.getByTestId("setup-card-expanded-add").click();
  await page.getByTestId("provider-preset").selectOption("commandcode");
  await page.getByTestId("provider-save").click();
  await expect(page.getByTestId("setup-card-expanded")).toBeHidden();
  // Close the settings modal to return to the conversation.
  await page.getByTestId("settings-close").click();
  await expect(page.getByTestId("settings-overlay")).toBeHidden();
}

test.describe("Alli UI flows (mock backend)", () => {
  test("first run → provider → model → chat stream → sessions → search → settings", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?mock=1");
    await expect(page.getByTestId("expanded-chrome")).toBeVisible();
    await expect(page.getByTestId("expanded-wordmark")).toBeVisible();

    // Sidebar collapse toggle in the chrome bar.
    await page.getByTestId("sidebar-toggle").click();
    await expect(page.getByTestId("expanded-new-chat")).toBeHidden();
    await page.getByTestId("sidebar-toggle").click();
    await expect(page.getByTestId("expanded-new-chat")).toBeVisible();

    // First-run banner announces itself until a provider exists.
    await expect(page.getByTestId("setup-card-expanded")).toBeVisible();
    await addProvider(page);

    // Model menu: flat grouped list with slug search.
    await page.getByTestId("expanded-model").click();
    await page.getByTestId("model-search").fill("smart");
    await expect(page.getByTestId("model-mock-smart")).toBeVisible();
    await expect(page.getByTestId("model-mock-fast")).toBeHidden();
    await page.getByTestId("model-search").fill("");
    await page.getByTestId("model-mock-fast").click();
    await expect(page.getByTestId("expanded-model")).toHaveText("mock-fast");

    // New chat + streaming reply.
    await page.getByTestId("expanded-new-chat").click();
    await page.getByTestId("expanded-input").fill("hello there");
    await page.getByTestId("expanded-input").press("Enter");

    const messages = page.getByTestId("expanded-messages");
    await expect(messages.getByText("hello there")).toBeVisible();
    await expect(messages.getByText("Hello from the mock backend!")).toBeVisible();

    // Thinking streams into a block that settles to "Thought" and toggles.
    const thinking = messages.locator(".msg-thinking").first();
    await expect(thinking.locator(".thinking-toggle")).toHaveText("Thought");
    await expect(thinking).toHaveClass(/collapsed/);
    await expect(thinking.locator(".thinking-text")).toBeHidden();
    await thinking.locator(".thinking-toggle").click();
    await expect(thinking).not.toHaveClass(/collapsed/);
    await expect(thinking.locator(".thinking-text")).toBeVisible();
    await expect(thinking.locator(".thinking-text")).toContainText("Weighing");

    // Code arrives as a CLI-style pane with a language badge.
    await expect(messages.locator('.code-block[data-lang="bash"] .code-lang')).toHaveText("bash");

    // The session title derives from the first message.
    await expect(
      page.getByTestId("expanded-session-list").getByText("hello there"),
    ).toBeVisible();

    // Full-text search surfaces a hit.
    await page.getByTestId("expanded-search").fill("mock backend");
    await expect(page.locator('[data-testid^="hit-"]')).toHaveCount(1);

    // Settings modal: tabs, staged profile, appearance, explicit Save.
    await page.getByTestId("expanded-settings").click();
    await expect(page.getByTestId("settings-page")).toBeVisible();
    // The Save bar exists only while an edit is staged.
    await expect(page.getByTestId("settings-save")).toBeHidden();
    await page.getByTestId("settings-tab-about").click();
    await page.getByTestId("profile-name").fill("Ada");
    await expect(page.getByTestId("settings-save")).toBeVisible();
    await page.getByTestId("settings-tab-advanced").click();
    await page.getByTestId("theme-dark").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    // Body-font swap applies instantly (Settings -> Advanced -> Body font).
    await page.getByTestId("mono-font").selectOption("jetbrains");
    await expect(page.locator("html")).toHaveAttribute("data-mono", "jetbrains");
    // Palette matrix (R28): dark defaults to Noir; picking Slate swaps live.
    await expect(page.locator("html")).toHaveAttribute("data-palette", "noir");
    await page.getByTestId("palette-select").selectOption("slate");
    await expect(page.locator("html")).toHaveAttribute("data-palette", "slate");
    // Shortcuts tab: the map renders and the summon chord rebinds live.
    await page.getByTestId("settings-tab-shortcuts").click();
    await expect(page.getByTestId("summon-chord-value")).toHaveText("Alt+Shift+A");
    await page.getByTestId("summon-chord-change").click();
    await page.keyboard.press("Control+Alt+K");
    await expect(page.getByTestId("summon-chord-value")).toHaveText("Ctrl+Alt+K");
    await page.getByTestId("settings-tab-app").click();
    await expect(page.getByTestId("about-version")).toHaveText("Version 0.1.0");
    await page.getByTestId("settings-save").click();
    await expect(page.getByTestId("settings-save")).toBeHidden();
    await page.getByTestId("settings-close").click();
    await expect(page.getByTestId("settings-overlay")).toBeHidden();

    // `/export_transcript` (R34) exports through the backend and confirms with
    // a neutral notice instead of sending a chat message.
    await page.getByTestId("expanded-input").fill("/export_transcript");
    await page.getByTestId("expanded-input").press("Enter");
    await expect(page.getByTestId("expanded-notice")).toBeVisible();
    await expect(page.getByTestId("expanded-notice")).toContainText("mock-transcript.md");
  });

  test("first-run model selector routes to settings instead of dead-ending", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?mock=1");

    await page.getByTestId("expanded-model").click();
    await expect(page.getByTestId("model-add-provider")).toBeVisible();
    await page.getByTestId("model-add-provider").click();

    await expect(page.getByTestId("settings-page")).toBeVisible();
    await expect(page.getByTestId("model-menu")).toBeHidden();
  });

  test("compact window: monogram, chat, library, summon focus", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?mock=1");
    await addProvider(page);

    // Switch to the compact window size.
    await page.setViewportSize({ width: 500, height: 600 });
    await expect(page.getByTestId("compact-window")).toBeVisible();
    await expect(page.getByTestId("compact-monogram")).toBeVisible();

    // Create a session from the library panel.
    await page.getByTestId("compact-library").click();
    await expect(page.getByTestId("library-panel")).toBeVisible();
    await page.getByTestId("library-new-chat").click();
    await expect(page.getByTestId("library-panel")).toBeHidden();

    // Chat from the compact composer; the mic hides while typing.
    await page.getByTestId("compact-input").fill("compact hello");
    await expect(page.getByTestId("compact-mic")).toBeHidden();
    await page.getByTestId("compact-input").press("Enter");
    const messages = page.getByTestId("compact-messages");
    await expect(messages.getByText("Hello from the mock backend!")).toBeVisible();
    await expect(page.getByTestId("compact-monogram")).toBeHidden();
    await expect(page.getByTestId("compact-header-logo")).toBeVisible();

    // Opening/closing the left-side panel must not disturb the conversation.
    const library = page.getByTestId("compact-library");
    await library.click();
    await expect(page.getByTestId("library-panel")).toBeVisible();
    const panelBox = await page.getByTestId("library-panel").boundingBox();
    expect(panelBox?.x ?? 999).toBeLessThan(50);
    await library.click();
    await expect(page.getByTestId("library-panel")).toBeHidden();
    await expect(messages.getByText("Hello from the mock backend!")).toBeVisible();

    // Manual capture (M4a): the chip shows the window title, then clears.
    await page.getByTestId("compact-capture").click();
    await expect(page.getByTestId("compact-capture-chip")).toBeVisible();
    await expect(page.getByTestId("compact-capture-chip")).toContainText("Mock Document");
    await page.getByTestId("compact-capture-remove").click();
    await expect(page.getByTestId("compact-capture-chip")).toBeHidden();

    // Model-requested capture (ask mode): consent appears for the last real
    // assistant message, decline clears it.
    const assistantId = await page
      .locator('[data-testid="compact-messages"] .msg-assistant')
      .last()
      .getAttribute("data-testid");
    await page.evaluate(
      (id) =>
        (
          window as unknown as { __emitMockCaptureRequest: (id: string) => void }
        ).__emitMockCaptureRequest(id.replace("message-", "")),
      assistantId,
    );
    await expect(page.getByTestId("compact-capture-ask")).toBeVisible();
    await page.getByTestId("compact-capture-ask-decline").click();
    await expect(page.getByTestId("compact-capture-ask")).toBeHidden();

    // Summon focuses the composer (mock replaces the global hook).
    await page.evaluate(() => {
      (window as unknown as { __emitMockSummon: () => void }).__emitMockSummon();
    });
    await expect(page.getByTestId("compact-input")).toBeFocused();

    // Voice input (M4c): record with the fake device, stop, review the text.
    await page.getByTestId("compact-mic").click();
    await expect(page.getByTestId("compact-mic")).toHaveAttribute("aria-pressed", "true");
    await page.waitForTimeout(700);
    await page.getByTestId("compact-mic").click();
    await expect(page.getByTestId("compact-input")).toHaveValue(/Hello from voice input\./);
    // Review only: the transcript sits in the composer, unsent.
    await expect(messages.getByText("Hello from voice input.")).toHaveCount(0);
  });

  test("layout polish: pin, composer height, settings cog, panel header, edit bubble", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?mock=1");
    await addProvider(page);

    // Settings button carries a cog icon.
    await expect(page.locator('[data-testid="expanded-settings"] .cog svg')).toBeVisible();

    // Send a message so both composers have been programmatically cleared.
    await page.getByTestId("expanded-new-chat").click();
    await page.getByTestId("expanded-input").fill("first");
    await page.getByTestId("expanded-input").press("Enter");
    await expect(
      page.getByTestId("expanded-messages").getByText("Hello from the mock backend!"),
    ).toBeVisible();

    // The compact composer is not collapsed after the layout switch.
    await page.setViewportSize({ width: 500, height: 600 });
    await expect(page.getByTestId("compact-window")).toBeVisible();
    let box = await page.getByTestId("compact-input").boundingBox();
    expect(box?.height ?? 0).toBeGreaterThan(20);

    // A multi-line draft grows, and survives switching back (no collapse).
    await page.getByTestId("compact-input").fill("line one\nline two\nline three");
    box = await page.getByTestId("compact-input").boundingBox();
    expect(box?.height ?? 0).toBeGreaterThan(40);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByTestId("expanded-window")).toBeVisible();
    box = await page.getByTestId("expanded-input").boundingBox();
    expect(box?.height ?? 0).toBeGreaterThan(20);

    // New chat: the expanded composer stays pinned to the bottom.
    await page.getByTestId("expanded-new-chat").click();
    const composerBox = await page.getByTestId("expanded-input").boundingBox();
    expect(composerBox?.y ?? 0).toBeGreaterThan(300);

    // Editing a prompt shows a bubble-styled editor (same fill as the bubble).
    const messages = page.getByTestId("expanded-messages");
    await page.getByTestId("expanded-input").fill("edit me");
    await page.getByTestId("expanded-input").press("Enter");
    await expect(messages.getByText("Hello from the mock backend!")).toBeVisible();
    const bubbleBg = await messages
      .locator(".msg-user .msg-content")
      .first()
      .evaluate((node) => getComputedStyle(node).backgroundColor);
    const bubbleBox = await messages.locator(".msg-user .msg-content").first().boundingBox();
    await messages.locator('[data-testid^="edit-"]').first().click();
    const edit = page.getByTestId("edit-area");
    await expect(edit).toBeVisible();
    const editBg = await edit.evaluate((node) => getComputedStyle(node).backgroundColor);
    expect(editBg).toBe(bubbleBg);
    // The editor matches the bubble's size, not a fixed tall box.
    const editBox = await edit.boundingBox();
    if (bubbleBox && editBox) {
      expect(Math.abs(editBox.height - bubbleBox.height)).toBeLessThan(8);
    }

    // The pin stays visible in the compact header without hovering.
    await page.setViewportSize({ width: 500, height: 600 });
    const pinOpacity = await page
      .getByTestId("compact-pin")
      .evaluate((node) => getComputedStyle(node).opacity);
    expect(pinOpacity).toBe("1");

    // Panel header: New chat sits directly next to the close X.
    await page.getByTestId("compact-library").click();
    const newChat = await page.getByTestId("library-new-chat").boundingBox();
    const close = await page.getByTestId("library-close").boundingBox();
    if (newChat && close) {
      const gap = close.x - (newChat.x + newChat.width);
      expect(gap).toBeLessThan(12);
    }
  });

  test("a staged update offers a restart chip only while idle", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?mock=1");
    await addProvider(page);
    await expect(page.getByTestId("expanded-update")).toBeHidden();

    await page.evaluate(() =>
      (
        window as unknown as {
          __emitMockUpdateReady: (payload: { version: string }) => void;
        }
      ).__emitMockUpdateReady({ version: "0.1.1" }),
    );
    await expect(page.getByTestId("expanded-update")).toBeVisible();
    await expect(page.getByTestId("expanded-update")).toContainText("Alli 0.1.1 is ready");

    // Mid-stream the chip withdraws; it returns when the turn settles.
    await page.getByTestId("expanded-new-chat").click();
    await page.getByTestId("expanded-input").fill("hello");
    await page.getByTestId("expanded-input").press("Enter");
    await expect(page.getByTestId("expanded-send")).toHaveAttribute("aria-label", "Stop");
    await expect(page.getByTestId("expanded-update")).toBeHidden();
    await expect(page.getByTestId("expanded-send")).toHaveAttribute("aria-label", "Send");
    await expect(page.getByTestId("expanded-update")).toBeVisible();
  });

  test("quick-copy prefills the composer with a quoted selection", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?mock=1");
    await addProvider(page);

    await page.evaluate(() =>
      (
        window as unknown as {
          __emitMockSelectionPrefill: (payload: { text: string }) => void;
        }
      ).__emitMockSelectionPrefill({ text: "Quoted line one\nQuoted line two" }),
    );

    const input = page.getByTestId("expanded-input");
    await expect(input).toHaveValue('"""\nQuoted line one\nQuoted line two\n"""\n');
    await expect(input).toBeFocused();
  });

  test("stopping a stream settles the UI with the partial text", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?mock=1");
    await addProvider(page);
    await page.getByTestId("expanded-new-chat").click();
    await page.getByTestId("expanded-input").fill("stop me");
    await page.getByTestId("expanded-input").press("Enter");

    const messages = page.getByTestId("expanded-messages");
    await expect(messages.getByText("Hello")).toBeVisible();
    await page.getByTestId("expanded-send").click(); // currently the Stop control
    await expect(page.getByTestId("expanded-send")).toHaveAttribute("aria-label", "Send");
    await expect(messages.getByText("Hello")).toBeVisible();
    await expect(messages.getByText("User interrupted")).toBeVisible();
  });

  test("deleting a session asks first with the custom card", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?mock=1");
    await addProvider(page);
    // Typing a URL must keep every character (ligature/rendering regressions).
    const urlInput = page.getByTestId("expanded-input");
    await urlInput.click();
    await urlInput.pressSequentially("https://", { delay: 40 });
    await expect(urlInput).toHaveValue("https://");
    await urlInput.fill("");

    await page.getByTestId("expanded-new-chat").click();
    const sessionList = page.getByTestId("expanded-session-list");
    await expect(sessionList.locator('[data-testid^="library-item-"]').first()).toBeVisible();

    // Row actions stay hidden until the row is hovered (no clutter).
    const deleteButton = sessionList.locator('[data-testid^="library-delete-"]').first();
    await expect(deleteButton).toHaveCSS("opacity", "0");
    await sessionList.locator('[data-testid^="library-item-"]').first().hover();
    await expect(deleteButton).toHaveCSS("opacity", "1");

    await deleteButton.click();
    await expect(page.getByTestId("confirm-card")).toBeVisible();

    await page.getByTestId("confirm-accept").click();
    await expect(sessionList.locator('[data-testid^="library-item-"]')).toHaveCount(0);
  });

  test("skills: built-ins, paste import, and a slash send that strips the command", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?mock=1");
    await addProvider(page);

    // Manager: four built-ins, import by paste, no error.
    await page.getByTestId("expanded-settings").click();
    await page.getByTestId("settings-tab-skills").click();
    await expect(page.locator('[data-testid^="skill-row-"]')).toHaveCount(4);
    await expect(page.getByTestId("skill-import-box")).toBeHidden();
    await page.getByTestId("skill-add-toggle").click();
    await expect(page.getByTestId("skill-import-box")).toBeVisible();
    await page
      .getByTestId("skill-paste")
      .fill("---\nname: Grocery list\ndescription: Turn a mess into a tidy list.\n---\nSort it.");
    await page.getByTestId("skill-import-paste").click();
    await expect(page.locator('[data-testid^="skill-row-"]')).toHaveCount(5);
    await expect(page.getByTestId("skills-error")).toBeHidden();
    await expect(page.getByTestId("skill-import-box")).toBeHidden();
    await page.getByTestId("settings-close").click();

    // Slash picker: `/sum` offers Summarize; Enter inserts `/Summarize `.
    await page.getByTestId("expanded-new-chat").click();
    const input = page.getByTestId("expanded-input");
    await input.fill("/sum");
    await expect(page.getByTestId("expanded-skill-menu")).toBeVisible();
    await input.press("Enter");
    await expect(input).toHaveValue("/Summarize ");

    // Sending strips the command and rides the skill id to the backend.
    await input.fill("/Summarize tidy this up");
    await input.press("Enter");
    await expect(page.getByTestId("expanded-messages").getByText("tidy this up")).toBeVisible();
    // Let the mock stream settle: Enter during a stream means Stop.
    await expect(page.getByTestId("expanded-send")).toHaveAttribute("aria-label", "Send");
    // The directive pauses the turn but must never appear in the chat; the
    // continuation lands in the same message after the strip.
    await expect(page.getByTestId("expanded-messages")).toContainText(
      "Here is your answer from the skill.",
    );
    await expect(page.getByTestId("expanded-messages")).not.toContainText("[[skill:");
    const skillId = await page.evaluate(
      () => (window as unknown as { __mockLastSkillId?: string }).__mockLastSkillId,
    );
    expect(skillId).toBe("builtin-summarize");

    // Names with spaces work too (longest-name prefix match, command stripped).
    await input.fill("/Explain");
    await expect(page.getByTestId("expanded-skill-menu")).toBeVisible();
    await input.press("Enter");
    await expect(input).toHaveValue("/Explain simply ");
    await input.fill("/Explain simply what a lever is");
    await input.press("Enter");
    await expect(
      page.getByTestId("expanded-messages").getByText("what a lever is"),
    ).toBeVisible();
    const spacedSkillId = await page.evaluate(
      () => (window as unknown as { __mockLastSkillId?: string }).__mockLastSkillId,
    );
    expect(spacedSkillId).toBe("builtin-explain-simply");
  });
});
