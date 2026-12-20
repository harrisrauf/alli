// App controller: owns the store, builds both layouts (compact + expanded), and
// wires every interaction to the backend. Views never call `invoke` directly.

import { chordFromEvent } from "./chords";
import { pickGreeting } from "./greeting";
import { applyMarkdown } from "./markdown";
import { matchesModelQuery } from "./model-search";
import { marqueeShift } from "./marquee";
import { formatSelectionQuote } from "./selection";
import { peekDelta, shouldOfferJump } from "./scroll-jump";
import { filterSkills, matchBareSkill, parseSkillCommand, slashToken, type SkillOption } from "./skill-menu";
import { directiveHoldStart, revealEnd, revealStep } from "./stream-reveal";
import { Store } from "./store";
import type {
  AutostartStatus,
  Backend,
  CaptureInfo,
  ChatNotice,
  Message,
  SearchHit,
  SearchSource,
  SearchSourcesEvent,
  SearchStateEvent,
  SelectionPrefill,
  Session,
  Skill,
  SkillImportKind,
  StreamReplace,
} from "./types";
import { PROVIDER_PRESETS } from "./types";
import wordmarkBlack from "./assets/wordmark-black.png";
import wordmarkWhite from "./assets/wordmark-white.png";

const SVG_NS = "http://www.w3.org/2000/svg";

const PATHS = {
  library:
    "M12 4l8 4-8 4-8-4 8-4zM5.5 12.2L12 15.4l6.5-3.2M5.5 15.6L12 18.8l6.5-3.2",
  pin: "M12 7a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 13v8",
  expand: ["M4 9V4h5M4 4l6 6", "M20 15v5h-5M20 20l-6-6"],
  compact: ["M20 10H14V4M20 4L14 10", "M4 14H10V20M4 20L10 14"],
  sidebar: "M4 5h16v14H4zM9 5v14",
  cog: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
  close: "M6 6l12 12M18 6L6 18",
  mic: "M12 4a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V7a3 3 0 0 0-3-3zM6 11a6 6 0 0 0 12 0M12 17v4M9 21h6",
  camera:
    "M4 8h16v11H4zM12 17.3a3.6 3.6 0 1 0 0-7.2 3.6 3.6 0 0 0 0 7.2M9.2 8L10.6 5.5h2.8L14.8 8",
  send: "M5 12h13M13 6l6 6-6 6",
  stop: "M7 7h10v10H7z",
  chevronDown: "M6 9l6 6 6-6",
  plus: "M12 5v14M5 12h14",
  file: "M7 4h7l4 4v12H7zM14 4v4h4",
  image: "M4 5h16v14H4zM4 15l4-4 4 4 3-3 5 5",
  search: "M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM20 20l-4.2-4.2",
} as const;

/** Voice recordings auto-stop after two minutes (R24): bounded memory, bounded
 * upload, and no forgotten microphone. */
const MAX_RECORDING_MS = 120_000;

function icon(pathData: string | readonly string[]): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");

  const parts = Array.isArray(pathData) ? pathData : [pathData];
  parts.forEach((d, index) => {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    if (parts.length > 1) {
      // Split glyphs (expand/compact) expose their arrows for independent motion.
      path.classList.add(index === 0 ? "arrow-a" : "arrow-b");
    }
    svg.appendChild(path);
  });

  return svg;
}

/** The pin glyph with its head as a separate disc: pinned fills the head,
 * unpinned leaves the whole glyph as an outline. The outline path draws over
 * the disc, so the pinned state stays crisp at any size. */
function pinIcon(): SVGSVGElement {
  const svg = icon(PATHS.pin);
  const head = document.createElementNS(SVG_NS, "circle");
  head.setAttribute("cx", "12");
  head.setAttribute("cy", "10");
  head.setAttribute("r", "3");
  head.classList.add("pin-head-fill");
  svg.insertBefore(head, svg.firstChild);
  return svg;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  testId?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (testId) node.dataset.testid = testId;
  return node;
}

function button(
  testId: string,
  label: string,
  pathData: string | readonly string[],
  className = "icon-button",
): HTMLButtonElement {
  const node = el("button", className, testId);
  node.type = "button";
  node.setAttribute("aria-label", label);
  node.title = label;
  node.appendChild(icon(pathData));
  return node;
}

function formatDate(ms: number): string {
  const date = new Date(ms);
  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${day}/${month}`;
}

/** Cheap content hash for row-diffing (collisions only cost one redundant rebuild). */
function hashText(value: string): number {
  let hash = 5381;
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) + hash + value.charCodeAt(index)) | 0;
  }
  return hash;
}

/** Base64 for binary IPC payloads: sending bytes as a JSON number array costs
 * roughly four times the wire size and stalls the UI thread on large images.
 * FileReader converts natively, off the JavaScript loop. */
async function base64FromBlob(blob: Blob): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("the file could not be read"));
    reader.readAsDataURL(blob);
  });
  const comma = dataUrl.indexOf(",");
  return comma >= 0 ? dataUrl.slice(comma + 1) : "";
}

/** Typewriter paint cadence: fast for short text, slower once the backlog is
 * large, because each repaint re-renders the whole visible reply. */
const REVEAL_PAINT_FAST_MS = 45;
const REVEAL_PAINT_SLOW_MS = 120;
const REVEAL_PAINT_SLOW_AFTER = 8 * 1024;

const REASONING_LEVELS = ["default", "low", "medium", "high"] as const;
const BODY_FONTS = [
  "commit",
  "jetbrains",
  "plex",
  "source-code",
  "system",
  "inter",
  "plex-sans",
  "source-sans",
  "system-sans",
] as const;

/** Palette matrix (R28): three light and three dark palettes; the theme mode
 * resolves which set the Palette selector offers. Gold exists only in the
 * dark sets (token `--accent`). */
const LIGHT_PALETTES: ReadonlyArray<readonly [string, string]> = [
  ["paper", "Paper"],
  ["mist", "Mist"],
  ["sand", "Sand"],
];
const DARK_PALETTES: ReadonlyArray<readonly [string, string]> = [
  ["noir", "Noir"],
  ["slate", "Slate"],
  ["ember", "Ember"],
];

function reasoningLabel(value: string): string {
  return value === "default" ? "Default" : value.charAt(0).toUpperCase() + value.slice(1);
}

export class App {
  readonly store = new Store();

  private readonly streamBuffers = new Map<string, string>();
  private readonly reasoningBuffers = new Map<string, string>();
  private readonly messageNodes = new Map<string, HTMLElement[]>();
  private readonly rowNodes = new WeakMap<HTMLElement, Map<string, HTMLElement>>();
  private readonly rowKeys = new WeakMap<HTMLElement, string>();
  /** UI-only assistant loader rows per transcript surface while messageSend is in flight. */
  private readonly pendingRows = new WeakMap<HTMLElement, HTMLElement>();
  private renderedPendingId: string | null = null;
  private readonly revealedCounts = new Map<string, number>();
  private readonly pendingCompletions = new Map<
    string,
    { content: string; reasoning: string; cancelled: boolean }
  >();
  private readonly errors = new Map<string, string>();
  private readonly modelMenuCache = new Map<string, string[]>();

  private streamingId: string | null = null;
  private pinned = true;
  private greeting!: HTMLParagraphElement;
  private monogramWrap!: HTMLElement;
  private wordmarkImg!: HTMLImageElement;
  private headerLogo!: HTMLImageElement;
  private chromeLogo!: HTMLImageElement;
  private confirmOverlay!: HTMLElement;
  private confirmTitleEl!: HTMLElement;
  private confirmMessageEl!: HTMLElement;
  private confirmInput!: HTMLInputElement;
  private confirmAccept!: HTMLButtonElement;
  private confirmResolve: ((result: { confirmed: boolean; value?: string }) => void) | null = null;
  private confirmLastFocused: HTMLElement | null = null;
  private errorBars: HTMLElement[] = [];
  private themeButtons: HTMLButtonElement[] = [];
  private modelMenuLoading = new Set<string>();
  private modelMenuErrors = new Map<string, string>();
  private modelMenuSearch: HTMLInputElement | null = null;
  private modelMenuList!: HTMLElement;
  private modelMenuQuery = "";
  private sidebarToggle!: HTMLButtonElement;
  private sidebarCollapsed = false;
  private affinityMinutes = 15;
  private lastUserActionAt = Date.now();
  /** When the app was last hidden (R13 affinity gate): a fresh chat after an
   * idle stretch only starts when the window actually went away. */
  private lastHiddenAt = 0;
  private compactThresholdTokens = 256_000;
  private compactEnabled = true;
  /** Launch-at-sign-in state (R2) loaded from the backend. */
  private autostartStatus: AutostartStatus | null = null;
  private autostartToggle!: HTMLInputElement;
  private autostartNote!: HTMLElement;
  private messageLimit = 60;
  private loadMoreNodes = new Map<HTMLElement, HTMLElement>();
  private noticeBars: HTMLElement[] = [];
  private noticeTimer: number | null = null;
  private captureChips: Array<{ root: HTMLElement; label: HTMLElement }> = [];
  private captureAskBars: HTMLElement[] = [];
  /** The effective default target. A fresh chat (no session yet) sends with
   * these, so the model chip must show the same instead of "No model". */
  private defaultProviderId = "";
  private defaultModelId = "";
  /** One chips container per composer (compact + expanded), rebuilt from the
   * store; content lives in Rust memory (R37). */
  private attachChipContainers: HTMLElement[] = [];
  private screenAwareness = "ask";
  private screenAwarenessSelect!: HTMLSelectElement;
  private manualCaptureActive = false;
  private mediaRecorder: MediaRecorder | null = null;
  private recordingPending = false;
  private recordingTimer: number | null = null;
  private sttBaseUrl = "";
  private sttModel = "";
  private sttKeyStored = false;
  private micDevice = "";
  private micDeviceSelect!: HTMLSelectElement;
  private settingsFooter!: HTMLElement;
  private settingsDirty = false;
  /** True while the composer holds the snipping prefill untouched, so one
   * Backspace can clear the whole prompt instead of editing it. */
  private capturePrefill = false;
  private sttKeyActions!: HTMLElement;
  private searchKeyActions!: HTMLElement;
  private summonChord = "Alt+Shift+A";
  private shortcutCaptureActive = false;
  private shortcutCaptureHandler: ((event: KeyboardEvent) => void) | null = null;
  private summonChordValue!: HTMLElement;
  private summonChordButton!: HTMLButtonElement;
  private aboutLogo!: HTMLImageElement;
  private aboutVersion!: HTMLElement;
  private monoFont = "commit";
  private paletteLight = "paper";
  private paletteDark = "noir";
  private paletteSelect!: HTMLSelectElement;
  private sttUrlInput!: HTMLInputElement;
  private skills: Skill[] = [];
  private skillImportBox: HTMLElement | null = null;
  private skillImportToggle: HTMLButtonElement | null = null;
  private skillPasteInput: HTMLTextAreaElement | null = null;
  private skillsListRoot: HTMLElement | null = null;
  private skillsError: HTMLElement | null = null;
  private skillsImportBusy = false;
  private searchBackend = "off";
  private searxngUrl = "";
  private searchKeyStored = false;
  private searchBackendSelect!: HTMLSelectElement;
  private searchKeyInput!: HTMLInputElement;
  private searchKeyRemove!: HTMLButtonElement;
  private searxngUrlInput!: HTMLInputElement;
  private sttModelInput!: HTMLInputElement;
  private sttKeyInput!: HTMLInputElement;
  private sttKeyRemove!: HTMLButtonElement;
  private profileName = "";
  private profileWork = "";
  private profileInstructions = "";
  private profileNameInput!: HTMLInputElement;
  private profileWorkInput!: HTMLInputElement;
  private profileInstructionsInput!: HTMLTextAreaElement;
  private affinitySelect!: HTMLSelectElement;
  private thresholdSelect!: HTMLSelectElement;
  private compactToggle!: HTMLInputElement;
  private settingsTabs = new Map<string, HTMLButtonElement>();
  private settingsPanels = new Map<string, HTMLElement>();
  private settingsTab: "providers" | "about" | "advanced" | "skills" | "shortcuts" | "app" =
    "providers";
  private lastActiveSurface: HTMLElement | null = null;
  private micByInput = new Map<HTMLTextAreaElement, HTMLButtonElement>();
  private compactRoot!: HTMLElement;
  private expandedRoot!: HTMLElement;
  private lastFocused: HTMLElement | null = null;
  private finishedStreams = new Set<string>();
  private revealFrame: number | null = null;
  private lastRevealPaint = 0;
  private lastProgrammaticScrollTop = -1;
  private renderedMessages: Message[] | null = null;
  private renderedStreamingId: string | null = null;
  private renderedErrorsKey = "";
  private renderedSessions: Session[] | null = null;
  private renderedSessionId: string | null = null;
  private renderedSearchHits: SearchHit[] | null = null;
  private contentStarted = false;
  /** Optimistic assistant row shown with the three-dot loader while messageSend
   * is in flight (shared links, provider setup). Cleared when the real row lands. */
  private pendingAssistantId: string | null = null;
  /** Latched for a turn as soon as the reader scrolls the transcript themselves:
   * no automatic nudge or bottom-snap for the rest of that reply. */
  private userControlsScroll = false;
  /** Two one-shot nudges per reply: reveal the thinking header, then the bubble. */
  private peekedThinking = false;
  private peekedContent = false;
  private userScrolledAway = false;
  /** Live search progress for the streaming assistant row (transient). */
  private liveSearch: {
    messageId: string;
    phase: string;
    query: string;
    sources: SearchSource[];
  } | null = null;
  private renderedLiveKey = "";
  private programmaticScrollAt = 0;
  private compactJump!: HTMLButtonElement;
  private expandedJump!: HTMLButtonElement;
  private expandedMonogram!: HTMLElement;
  private expandedWordmark!: HTMLImageElement;
  private expandedGreeting!: HTMLParagraphElement;

  private compactMessages!: HTMLElement;
  private expandedMessages!: HTMLElement;
  private setupCards: HTMLElement[] = [];
  private modelChips: HTMLButtonElement[] = [];
  private thinkChips: HTMLButtonElement[] = [];
  private modelMenu!: HTMLElement;
  private sendButtons: HTMLButtonElement[] = [];
  private updateChips: HTMLElement[] = [];
  private inputs: Array<HTMLInputElement | HTMLTextAreaElement> = [];
  private libraryPanel!: HTMLElement;
  private libraryList!: HTMLElement;
  private librarySearch!: HTMLInputElement;
  private libraryHits!: HTMLElement;
  private settingsOverlay!: HTMLElement;
  private settingsModal!: HTMLElement;
  private providersList!: HTMLElement;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;

  private unsubscribes: Array<() => void> = [];

  constructor(
    private readonly root: HTMLElement,
    private readonly backend: Backend,
  ) {}

  async init(): Promise<void> {
    // One round trip for the whole settings table: startup used to pay one
    // sequential IPC call per key (plus two keyring lookups that the Settings
    // panel alone needs, now deferred to openSettings).
    const settings = await this.backend.settingsAll();
    const setting = (key: string): string | null => settings[key] ?? null;

    // The About-you fields feed the settings form, which buildDom creates.
    this.profileName = (setting("profile.name")) ?? "";
    this.profileWork = (setting("profile.what_you_do")) ?? "";
    this.profileInstructions = (setting("profile.instructions")) ?? "";
    this.defaultProviderId = setting("default.provider_id") ?? "";
    this.defaultModelId = setting("default.model_id") ?? "";

    // The body font is part of the first paint (buildDom picks it up).
    const storedFont = setting("appearance.mono_font");
    this.monoFont = BODY_FONTS.includes(storedFont as (typeof BODY_FONTS)[number])
      ? (storedFont as string)
      : "commit";
    this.applyMonoFont(this.monoFont);

    this.buildDom();
    this.store.subscribe(() => this.render());
    this.wireGlobals();
    void this.backend.appVersion().then((version) => {
      if (this.aboutVersion) this.aboutVersion.textContent = `Version ${version}`;
    });
    void this.backend.updateReady().then((version) => {
      // The background check may have staged an update before the webview
      // registered its listener.
      if (version) this.store.set({ updateReady: version });
    });

    this.pinned = (setting("window.pin")) !== "false";
    this.applyPin(this.pinned);

    const storedLightPalette = setting("appearance.palette_light");
    this.paletteLight = LIGHT_PALETTES.some(([id]) => id === storedLightPalette)
      ? (storedLightPalette as string)
      : "paper";
    const storedDarkPalette = setting("appearance.palette_dark");
    this.paletteDark = DARK_PALETTES.some(([id]) => id === storedDarkPalette)
      ? (storedDarkPalette as string)
      : "noir";
    this.summonChord =
      (setting("window.summon_chord")) ?? "Alt+Shift+A";

    const theme = (setting("appearance.mode")) ?? "auto";
    this.store.set({ themeMode: theme });
    this.applyTheme(theme);
    if (typeof window.matchMedia === "function") {
      window.matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => {
        if (this.store.get().themeMode === "auto") this.applyTheme("auto");
      });
    }

    this.sidebarCollapsed =
      (setting("layout.sidebar_collapsed")) === "true";
    this.applySidebarState();

    const storedEffort = setting("chat.reasoning_effort");
    const effort = REASONING_LEVELS.includes(storedEffort as (typeof REASONING_LEVELS)[number])
      ? (storedEffort as string)
      : "default";
    this.store.set({ reasoningEffort: effort });

    const storedAffinity = Number(setting("chat.affinity_minutes"));
    this.affinityMinutes =
      Number.isFinite(storedAffinity) && storedAffinity >= 5 && storedAffinity <= 60
        ? storedAffinity
        : 15;

    const storedThreshold = Number(
      setting("chat.compact_threshold_tokens"),
    );
    this.compactThresholdTokens =
      Number.isFinite(storedThreshold) && storedThreshold >= 32_000 && storedThreshold <= 2_000_000
        ? storedThreshold
        : 256_000;
    this.compactEnabled = (setting("chat.compact_enabled")) !== "false";
    this.autostartStatus = await this.backend.autostartGet();
    // buildDom ran before these loads, so paint the row now that the state is in.
    this.renderAutostart();

    const storedAwareness = setting("screen.awareness");
    this.screenAwareness = ["off", "ask", "auto"].includes(storedAwareness ?? "")
      ? (storedAwareness as string)
      : "ask";

    this.sttBaseUrl = (setting("stt.base_url")) ?? "";
    this.sttModel = (setting("stt.model")) ?? "";
    this.micDevice = (setting("stt.mic_device")) ?? "";
    this.searchBackend = (setting("search.backend")) ?? "off";
    this.searxngUrl = (setting("search.searxng_url")) ?? "";

    // Independent refreshes run in parallel; the recent session depends on the
    // session list, so it follows them.
    await Promise.all([this.refreshProviders(), this.refreshSkills(), this.refreshSessions()]);
    await this.openMostRecentSession();
    this.render();
    // Show the launch window only now: the first frame is painted, so the
    // transparent window never flashes empty (the backend has a fallback).
    void this.backend.uiReady();
  }

  /** Credential presence only drives the Settings "Remove" buttons, so the two
   * keyring lookups happen when Settings opens, not on the startup path. */
  /** Bumped by any save/remove so an in-flight hint lookup cannot clobber a
   * fresher credential state. */
  private credentialHintsToken = 0;

  private async refreshCredentialHints(): Promise<void> {
    const token = ++this.credentialHintsToken;
    const backend = this.searchBackend;
    const [stt, search] = await Promise.all([
      this.backend.sttKeyHas().catch(() => false),
      ["brave", "tavily"].includes(backend)
        ? this.backend.searchKeyHas(backend).catch(() => false)
        : Promise.resolve(false),
    ]);
    if (token !== this.credentialHintsToken) return;
    this.sttKeyStored = stt;
    this.searchKeyStored = search;
    this.syncSettingsInputs();
  }

  // --- DOM construction ---------------------------------------------------

  private buildDom(): void {
    this.root.replaceChildren();

    const compact = el("section", "compact-window compact-only", "compact-window");
    const header = el("header", "compact-header");
    header.setAttribute("data-tauri-drag-region", "");

    const library = button("compact-library", "Session library", PATHS.library);
    library.addEventListener("click", () => this.toggleLibrary());

    this.headerLogo = el("img", "header-logo", "compact-header-logo");
    this.headerLogo.alt = "Alli";
    this.headerLogo.src = wordmarkBlack;
    this.headerLogo.hidden = true;

    const spacer = el("div", "header-spacer");
    spacer.setAttribute("data-tauri-drag-region", "");

    const pin = button("compact-pin", "Pin on top", PATHS.pin);
    pin.replaceChildren(pinIcon());
    pin.classList.add("pin-toggle");
    pin.setAttribute("aria-pressed", "true");
    pin.addEventListener("click", () => {
      this.pinned = !this.pinned;
      this.applyPin(this.pinned);
      void this.backend.windowPinSet(this.pinned);
    });
    const expand = button("compact-expand", "Expand", PATHS.expand);
    expand.classList.add("expand-button");
    expand.addEventListener("click", () => this.expand());
    const close = button("compact-close", "Hide", PATHS.close);
    close.classList.add("close-button");
    close.addEventListener("click", () => void this.backend.windowHide());

    header.append(library, this.headerLogo, spacer, pin, expand, close);

    const body = el("main", "compact-body");
    this.monogramWrap = el("div", "monogram", "compact-monogram");
    this.wordmarkImg = el("img", "wordmark-img", "compact-wordmark");
    this.wordmarkImg.alt = "Alli";
    this.wordmarkImg.src = wordmarkBlack; // before the async theme load settles
    this.greeting = el("p", "greeting", "compact-greeting");
    this.greeting.textContent = pickGreeting();
    this.monogramWrap.append(this.wordmarkImg, this.greeting);

    const compactSetup = this.buildSetupCard("setup-card");

    this.compactMessages = el("div", "messages", "compact-messages");
    this.attachLoadMore(this.compactMessages, "compact-load-more");
    this.compactJump = button("compact-jump", "Jump to the current reply", PATHS.chevronDown);
    this.compactJump.classList.add("jump-button");
    this.compactJump.hidden = true;
    this.compactJump.addEventListener("click", () => this.jumpToStreamingMessage());
    body.append(
      this.monogramWrap,
      this.compactMessages,
      compactSetup,
      this.buildErrorBar("compact-error"),
      this.buildNoticeBar("compact-notice"),
      this.compactJump,
    );

    const composer = this.buildComposer("compact");
    compact.append(header, body, composer);
    compact.append(this.buildLibraryPanel());
    this.compactRoot = compact;
    this.root.append(compact);

    const expanded = el("section", "expanded-window expanded-only", "expanded-window");
    const expandedBody = el("div", "expanded-body");
    expandedBody.append(this.buildSidebar(), this.buildExpandedMain());
    expanded.append(this.buildChromeBar(), expandedBody);
    this.expandedRoot = expanded;
    this.root.append(expanded);

    this.modelMenu = el("div", "model-menu", "model-menu");
    this.modelMenu.hidden = true;
    this.root.append(this.modelMenu);

    this.settingsOverlay = el("div", "modal-overlay", "settings-overlay");
    this.settingsOverlay.hidden = true;
    this.settingsOverlay.setAttribute("role", "dialog");
    this.settingsOverlay.setAttribute("aria-modal", "true");
    this.settingsOverlay.setAttribute("aria-label", "Settings");
    this.settingsOverlay.addEventListener("click", (event) => {
      if (event.target === this.settingsOverlay) this.closeSettings();
    });
    this.settingsOverlay.addEventListener("keydown", (event) => {
      if (event.key === "Tab") this.trapFocus(this.settingsModal, event);
    });
    this.settingsModal = this.buildSettingsModal();
    this.settingsOverlay.append(this.settingsModal);
    this.root.append(this.settingsOverlay);

    this.confirmOverlay = el("div", "modal-overlay", "confirm-overlay");
    this.confirmOverlay.hidden = true;
    this.confirmOverlay.setAttribute("role", "dialog");
    this.confirmOverlay.setAttribute("aria-modal", "true");
    this.confirmOverlay.addEventListener("click", (event) => {
      if (event.target === this.confirmOverlay) this.settleConfirm(false);
    });
    this.confirmOverlay.addEventListener("keydown", (event) => {
      if (event.key === "Tab") this.trapFocus(this.confirmOverlay, event);
    });
    this.confirmOverlay.append(this.buildConfirmCard());
    this.root.append(this.confirmOverlay);
  }

  private buildChromeBar(): HTMLElement {
    const bar = el("header", "app-chrome", "expanded-chrome");
    bar.setAttribute("data-tauri-drag-region", "");

    this.chromeLogo = el("img", "chrome-logo", "expanded-wordmark");
    this.chromeLogo.alt = "Alli";
    this.chromeLogo.src = wordmarkBlack;

    const spacer = el("div", "chrome-spacer");
    spacer.setAttribute("data-tauri-drag-region", "");

    this.sidebarToggle = button("sidebar-toggle", "Toggle sidebar", PATHS.sidebar);
    this.sidebarToggle.setAttribute("aria-pressed", "false");
    this.sidebarToggle.addEventListener("click", () => this.toggleSidebar());

    const compact = button("expanded-compact", "Compact view", PATHS.compact);
    compact.classList.add("compact-button");
    compact.addEventListener("click", () => void this.backend.windowToggleSize());

    const hide = button("expanded-close", "Hide", PATHS.close);
    hide.classList.add("close-button");
    hide.addEventListener("click", () => void this.backend.windowHide());

    bar.append(this.chromeLogo, this.sidebarToggle, spacer, compact, hide);
    return bar;
  }

  private toggleSidebar(): void {
    this.sidebarCollapsed = !this.sidebarCollapsed;
    this.applySidebarState();
    void this.backend.settingsSet("layout.sidebar_collapsed", String(this.sidebarCollapsed));
  }

  private applySidebarState(): void {
    const body = this.expandedRoot?.querySelector(".expanded-body");
    body?.classList.toggle("sidebar-collapsed", this.sidebarCollapsed);
    const sidebar = this.expandedRoot?.querySelector<HTMLElement>(".sidebar");
    // The sidebar slides out instead of unmounting; keep it out of the a11y
    // tree and tab order while hidden.
    if (sidebar) sidebar.inert = this.sidebarCollapsed;
    this.sidebarToggle?.setAttribute("aria-pressed", String(this.sidebarCollapsed));
  }

  private buildConfirmCard(): HTMLElement {
    const card = el("section", "confirm-card", "confirm-card");

    this.confirmTitleEl = el("h2", "confirm-title", "confirm-title");
    this.confirmMessageEl = el("p", "confirm-message", "confirm-message");
    this.confirmInput = el("input", "confirm-input", "confirm-input");
    this.confirmInput.type = "text";

    const actions = el("div", "confirm-actions");
    const cancel = el("button", "ghost-button", "confirm-cancel");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => this.settleConfirm(false));

    this.confirmAccept = el("button", "primary-button", "confirm-accept");
    this.confirmAccept.type = "button";
    this.confirmAccept.textContent = "Confirm";
    this.confirmAccept.addEventListener("click", () => this.settleConfirm(true));

    actions.append(cancel, this.confirmAccept);
    card.append(this.confirmTitleEl, this.confirmMessageEl, this.confirmInput, actions);
    return card;
  }

  /** Small in-app confirmation card (replaces window.confirm/prompt). */
  private askConfirm(options: {
    title: string;
    message?: string;
    input?: { value: string; placeholder?: string };
    confirmLabel?: string;
  }): Promise<{ confirmed: boolean; value?: string }> {
    return new Promise((resolve) => {
      this.confirmResolve = resolve;
      this.confirmLastFocused = document.activeElement as HTMLElement | null;
      this.confirmTitleEl.textContent = options.title;
      this.confirmMessageEl.textContent = options.message ?? "";
      this.confirmMessageEl.hidden = !options.message;
      if (options.input) {
        this.confirmInput.hidden = false;
        this.confirmInput.value = options.input.value;
        this.confirmInput.placeholder = options.input.placeholder ?? "";
      } else {
        this.confirmInput.hidden = true;
        this.confirmInput.value = "";
      }
      this.confirmAccept.textContent = options.confirmLabel ?? "Confirm";
      this.confirmOverlay.hidden = false;
      (options.input ? this.confirmInput : this.confirmAccept).focus();
    });
  }

  private settleConfirm(confirmed: boolean): void {
    const resolve = this.confirmResolve;
    this.confirmResolve = null;
    const value = this.confirmInput.value || undefined;
    this.confirmOverlay.hidden = true;
    this.confirmLastFocused?.focus?.();
    this.confirmLastFocused = null;
    resolve?.({ confirmed, value });
  }

  private trapFocus(container: HTMLElement, event: KeyboardEvent): void {
    const focusables = container.querySelectorAll<HTMLElement>(
      'button, input, select, textarea, [tabindex]:not([tabindex="-1"])',
    );
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  private buildModelPill(testId: string): HTMLButtonElement {
    const pill = el("button", "model-pill", testId);
    pill.type = "button";
    pill.title = "Switch model";
    pill.setAttribute("aria-haspopup", "menu");
    pill.setAttribute("aria-expanded", "false");
    pill.addEventListener("click", (event) => {
      event.stopPropagation();
      this.toggleModelMenu();
    });
    this.modelChips.push(pill);
    return pill;
  }

  private syncComposer(input: HTMLTextAreaElement): void {
    const mic = this.micByInput.get(input);
    if (mic) {
      // While recording (or waiting for the prompt) the stop control must stay
      // reachable even if the user types.
      const busy = this.mediaRecorder !== null || this.recordingPending;
      mic.hidden = !busy && input.value.trim().length > 0;
    }
  }

  /** Both layouts share one draft: mirror the text into the other composer so
   * switching views never loses what was typed. */
  private mirrorComposer(source: HTMLTextAreaElement): void {
    for (const other of this.inputs) {
      if (other === source || other.value === source.value) continue;
      other.value = source.value;
      if (other instanceof HTMLTextAreaElement) {
        this.autoResize(other);
        this.syncComposer(other);
      }
    }
  }

  private buildSetupCard(testId: string): HTMLElement {
    const card = el("div", "setup-card", testId);
    const text = el("p", "setup-text");
    text.textContent = "Add a model to start.";
    const button = el("button", "primary-button", `${testId}-add`);
    button.type = "button";
    button.textContent = "Add a model";
    button.addEventListener("click", () => this.openSettings());
    card.append(text, button);
    card.hidden = true;
    this.setupCards.push(card);
    return card;
  }

  private buildErrorBar(testId: string): HTMLElement {
    const bar = el("div", "error-bar", testId);
    const text = el("span", "error-text");
    const dismiss = el("button", "ghost-button tiny", `${testId}-dismiss`);
    dismiss.type = "button";
    dismiss.textContent = "Dismiss";
    dismiss.addEventListener("click", () => this.store.set({ error: null }));
    bar.append(text, dismiss);
    bar.hidden = true;
    this.errorBars.push(bar);
    return bar;
  }

  /** Neutral transient bar (export confirmations, ...). */
  private buildNoticeBar(testId: string): HTMLElement {
    const bar = el("div", "notice-bar", testId);
    const text = el("span", "notice-text");
    const dismiss = el("button", "ghost-button tiny", `${testId}-dismiss`);
    dismiss.type = "button";
    dismiss.textContent = "Dismiss";
    dismiss.addEventListener("click", () => this.store.set({ notice: null }));
    bar.append(text, dismiss);
    bar.hidden = true;
    this.noticeBars.push(bar);
    return bar;
  }

  /** Top-of-transcript "Load more" control (R33); synced outside the rows. */
  private attachLoadMore(container: HTMLElement, testId: string): void {
    const wrap = el("div", "load-more-row");
    const load = el("button", "load-more", testId);
    load.type = "button";
    load.textContent = "Load more";
    load.addEventListener("click", () => void this.loadOlderMessages());
    wrap.append(load);
    wrap.hidden = true;
    container.append(wrap);
    this.loadMoreNodes.set(container, wrap);
  }

  private autoResize(input: HTMLTextAreaElement): void {
    // Measuring a hidden (display:none) textarea yields 0, which would collapse
    // it in the other layout until the next keystroke.
    if (input.offsetParent === null) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 120)}px`;
  }

  private buildComposer(prefix: "compact" | "expanded"): HTMLFormElement {
    const form = el("form", prefix === "compact" ? "composer" : "composer expanded-composer");
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (this.streamingId) {
        void this.backend.messageStop(this.streamingId);
        return;
      }
      void this.sendFromInput(input);
    });

    const input = el("textarea", "composer-input", `${prefix}-input`);
    input.rows = 1;
    input.placeholder = "State your wish…";
    input.setAttribute("autocomplete", "off");
    input.setAttribute("spellcheck", "false");

    // Slash picker (R25): typing `/` offers the enabled skills; picking one
    // rewrites the input to `/Name ` and the send path forces that skill.
    const skillMenu = el("div", "skill-menu", `${prefix}-skill-menu`);
    skillMenu.hidden = true;
    let skillMatches: SkillOption[] = [];
    let skillIndex = 0;
    const closeSkillMenu = (): void => {
      skillMenu.hidden = true;
      skillMatches = [];
    };
    const applySkillOption = (skill: SkillOption): void => {
      input.value = `/${skill.name} `;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
      closeSkillMenu();
    };
    const paintSkillMenu = (): void => {
      skillMenu.replaceChildren();
      skillMatches.forEach((skill, index) => {
        const item = el("button", "skill-menu-item", `${prefix}-skill-option-${index}`);
        item.type = "button";
        if (index === skillIndex) item.classList.add("active");
        item.textContent = skill.name;
        item.addEventListener("mousedown", (event) => {
          event.preventDefault();
          applySkillOption(skill);
        });
        skillMenu.append(item);
      });
      skillMenu.hidden = skillMatches.length === 0;
    };
    const syncSkillMenu = (): void => {
      const token = slashToken(input.value);
      if (token === null) {
        closeSkillMenu();
        return;
      }
      skillMatches = filterSkills(this.enabledSkillOptions(), token);
      skillIndex = 0;
      paintSkillMenu();
    };

    input.addEventListener("keydown", (event) => {
      // IME composition owns Enter/arrows until it commits.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Backspace" && this.capturePrefill && input.value === "What's this?") {
        // The snipping prefill is one unit: a single Backspace clears it
        // rather than leaving "What's this" to edit around.
        event.preventDefault();
        this.capturePrefill = false;
        input.value = "";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return;
      }
      if (!skillMenu.hidden && skillMatches.length > 0) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const delta = event.key === "ArrowDown" ? 1 : -1;
          skillIndex = (skillIndex + delta + skillMatches.length) % skillMatches.length;
          paintSkillMenu();
          return;
        }
        if (event.key === "Enter" || event.key === "Tab") {
          event.preventDefault();
          applySkillOption(skillMatches[skillIndex]);
          return;
        }
      }
      if (event.key === "Escape" && !skillMenu.hidden) {
        event.preventDefault();
        closeSkillMenu();
        return;
      }
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        if (this.streamingId) {
          void this.backend.messageStop(this.streamingId);
        } else {
          void this.sendFromInput(input);
        }
      }
    });

    const mic = button(`${prefix}-mic`, "Voice input", PATHS.mic);
    mic.title = "Voice input";
    mic.classList.add("mic-button");
    mic.addEventListener("click", () => void this.toggleRecording());
    this.micByInput.set(input, mic);

    const capture = button(`${prefix}-capture`, "Capture the active window", PATHS.camera);
    capture.classList.add("capture-button");
    capture.addEventListener("click", () => void this.captureScreen());

    const attach = button(`${prefix}-attach`, "Attach files", PATHS.plus);
    attach.classList.add("attach-button");
    attach.addEventListener("click", () => void this.pickAttachments());

    const attachChips = el("div", "attach-chips", `${prefix}-attach-chips`);
    attachChips.hidden = true;
    this.attachChipContainers.push(attachChips);

    // Model-requested capture consent (ask mode, R21).
    const askBar = el("div", "capture-chip capture-ask", `${prefix}-capture-ask`);
    askBar.hidden = true;
    const askLabel = el("span", "capture-chip-label");
    askLabel.textContent = "Alli wants to see your screen";
    const allow = el("button", "ghost-button tiny", `${prefix}-capture-ask-allow`);
    allow.type = "button";
    allow.textContent = "Allow";
    allow.addEventListener("click", () => void this.answerCaptureRequest(true));
    const decline = el("button", "ghost-button tiny", `${prefix}-capture-ask-decline`);
    decline.type = "button";
    decline.textContent = "Decline";
    decline.addEventListener("click", () => void this.answerCaptureRequest(false));
    askBar.append(icon(PATHS.camera), askLabel, allow, decline);
    this.captureAskBars.push(askBar);

    // The pending-capture chip: title only; the image never reaches the UI (F4).
    const captureChip = el("div", "capture-chip", `${prefix}-capture-chip`);
    captureChip.hidden = true;
    const captureChipLabel = el("span", "capture-chip-label");
    const captureRemove = el("button", "capture-chip-remove", `${prefix}-capture-remove`);
    captureRemove.type = "button";
    captureRemove.title = "Remove the pending capture";
    captureRemove.append(icon(PATHS.close));
    captureRemove.addEventListener("click", () => void this.clearCapture());
    captureChip.append(icon(PATHS.camera), captureChipLabel, captureRemove);
    this.captureChips.push({ root: captureChip, label: captureChipLabel });

    input.addEventListener("input", () => {
      this.autoResize(input);
      // Any real edit ends the "prefill as one unit" behavior.
      if (input.value !== "What's this?") this.capturePrefill = false;
      // Claude-style: the mic disappears the moment you start typing.
      this.syncComposer(input);
      this.mirrorComposer(input);
      syncSkillMenu();
    });
    // Image paste attaches to the pending set (R37); text pastes flow through
    // completely untouched.
    input.addEventListener("paste", (event) => void this.handleImagePaste(event));
    this.inputs.push(input);

    const model = this.buildModelPill(`${prefix}-model`);

    const think = el("button", "model-pill think-pill", `${prefix}-think`);
    think.type = "button";
    think.title = "Thinking effort";
    think.addEventListener("click", (event) => {
      event.stopPropagation();
      void this.cycleReasoningEffort();
    });
    this.thinkChips.push(think);

    const send = button(`${prefix}-send`, "Send", PATHS.send);
    send.type = "submit";
    this.sendButtons.push(send);

    const controls = el("div", "composer-controls");
    controls.append(model, think, el("div", "composer-spacer"), attach, capture, mic, send);

    const updateChip = el("button", "update-chip", `${prefix}-update`);
    updateChip.type = "button";
    updateChip.hidden = true;
    updateChip.addEventListener("click", () => void this.backend.updateInstall());
    this.updateChips.push(updateChip);

    form.append(skillMenu, captureChip, attachChips, askBar, updateChip, input, controls);
    return form;
  }

  private buildLibraryPanel(): HTMLElement {
    this.libraryPanel = el("aside", "library-panel", "library-panel");
    this.libraryPanel.hidden = true;

    const header = el("div", "panel-header");
    const title = el("h2", "panel-title");
    title.textContent = "Sessions";
    const newChat = el("button", "primary-button small", "library-new-chat");
    newChat.type = "button";
    newChat.textContent = "New chat";
    newChat.addEventListener("click", () => void this.newChat());
    const close = button("library-close", "Close panel", PATHS.close);
    close.classList.add("close-button");
    close.addEventListener("click", () => this.toggleLibrary(false));
    header.append(title, newChat, close);

    this.librarySearch = el("input", "library-search", "library-search");
    this.librarySearch.placeholder = "Search all messages…";
    this.librarySearch.addEventListener("input", () => this.onSearchInput());

    this.libraryHits = el("div", "library-hits", "library-hits");
    this.libraryList = el("div", "library-list", "library-list");

    this.libraryPanel.append(header, this.librarySearch, this.libraryHits, this.libraryList);
    return this.libraryPanel;
  }

  private buildSidebar(): HTMLElement {
    const sidebar = el("aside", "sidebar");
    const newChat = el("button", "primary-button", "expanded-new-chat");
    newChat.type = "button";
    newChat.textContent = "New chat";
    newChat.addEventListener("click", () => void this.newChat());

    const search = el("input", "library-search", "expanded-search");
    search.placeholder = "Search all messages…";
    search.addEventListener("input", () => {
      this.librarySearch.value = search.value;
      this.onSearchInput();
    });

    const list = el("div", "library-list sidebar-list", "expanded-session-list");
    list.addEventListener("click", () => void 0);

    const settings = el("button", "ghost-button sidebar-settings", "expanded-settings");
    settings.type = "button";
    const cog = el("span", "cog");
    cog.appendChild(icon(PATHS.cog));
    const settingsLabel = el("span");
    settingsLabel.textContent = "Settings";
    settings.append(cog, settingsLabel);
    settings.addEventListener("click", () => this.toggleSettings());

    const settingsFooter = el("div", "sidebar-footer");
    settingsFooter.append(settings);
    sidebar.append(newChat, search, list, settingsFooter);
    return sidebar;
  }

  private buildExpandedMain(): HTMLElement {
    const main = el("main", "expanded-main");
    this.expandedMonogram = el("div", "monogram expanded-monogram", "expanded-monogram");
    this.expandedWordmark = el("img", "wordmark-img", "expanded-idle-wordmark");
    this.expandedWordmark.alt = "Alli";
    this.expandedWordmark.src = wordmarkBlack;
    this.expandedGreeting = el("p", "greeting", "expanded-greeting");
    this.expandedGreeting.textContent = pickGreeting();
    this.expandedMonogram.append(this.expandedWordmark, this.expandedGreeting);

    this.expandedMessages = el("div", "messages", "expanded-messages");
    this.attachLoadMore(this.expandedMessages, "expanded-load-more");
    const expandedSetup = this.buildSetupCard("setup-card-expanded");
    this.expandedJump = button("expanded-jump", "Jump to the current reply", PATHS.chevronDown);
    this.expandedJump.classList.add("jump-button");
    this.expandedJump.hidden = true;
    this.expandedJump.addEventListener("click", () => this.jumpToStreamingMessage());
    main.append(
      this.expandedMonogram,
      this.expandedMessages,
      expandedSetup,
      this.buildErrorBar("expanded-error"),
      this.buildNoticeBar("expanded-notice"),
      this.buildComposer("expanded"),
      this.expandedJump,
    );
    return main;
  }

  private buildSettingsModal(): HTMLElement {
    const card = el("section", "settings-modal", "settings-page");

    const header = el("div", "settings-header");
    const heading = el("h2");
    heading.textContent = "Settings";
    const close = button("settings-close", "Close settings", PATHS.close);
    close.classList.add("close-button");
    close.addEventListener("click", () => this.closeSettings());
    header.append(heading, close);

    const tabs = el("div", "settings-tabs", "settings-tabs");
    const tabDefs: Array<
      ["providers" | "about" | "advanced" | "skills" | "shortcuts" | "app", string]
    > = [
      ["providers", "Providers"],
      ["about", "About you"],
      ["advanced", "Advanced"],
      ["skills", "Skills"],
      ["shortcuts", "Shortcuts"],
      ["app", "About"],
    ];
    for (const [id, label] of tabDefs) {
      const tab = el("button", "settings-tab", `settings-tab-${id}`);
      tab.type = "button";
      tab.setAttribute("role", "tab");
      tab.textContent = label;
      tab.addEventListener("click", () => this.selectSettingsTab(id));
      this.settingsTabs.set(id, tab);
      tabs.append(tab);
    }

    const providersPanel = el("div", "settings-panel", "settings-panel-providers");
    this.settingsPanels.set("providers", providersPanel);
    const aboutPanel = el("div", "settings-panel", "settings-panel-about");
    aboutPanel.hidden = true;
    this.settingsPanels.set("about", aboutPanel);
    const advancedPanel = el("div", "settings-panel", "settings-panel-advanced");
    advancedPanel.hidden = true;
    this.settingsPanels.set("advanced", advancedPanel);
    const skillsPanel = el("div", "settings-panel", "settings-panel-skills");
    skillsPanel.hidden = true;
    this.settingsPanels.set("skills", skillsPanel);
    const shortcutsPanel = el("div", "settings-panel", "settings-panel-shortcuts");
    shortcutsPanel.hidden = true;
    this.settingsPanels.set("shortcuts", shortcutsPanel);
    const appPanel = el("div", "settings-panel", "settings-panel-app");
    appPanel.hidden = true;
    this.settingsPanels.set("app", appPanel);

    this.providersList = el("div", "providers-list", "providers-list");

    const form = el("form", "provider-form", "provider-form");
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.saveProvider();
    });

    const preset = el("select", "", "provider-preset");
    for (const option of PROVIDER_PRESETS) {
      const opt = el("option");
      opt.value = option.id;
      opt.textContent = option.label;
      preset.append(opt);
    }

    const idInput = el("input", "", "provider-id");
    idInput.placeholder = "id (e.g. commandcode)";
    const labelInput = el("input", "", "provider-label");
    labelInput.placeholder = "label";
    const urlInput = el("input", "", "provider-url");
    urlInput.placeholder = "base URL (…/v1)";
    const keyInput = el("input", "", "provider-key");
    keyInput.type = "password";
    keyInput.placeholder = "API key (stored in Windows Credential Manager)";
    keyInput.classList.add("provider-key-full");

    const applyPreset = (): void => {
      const found = PROVIDER_PRESETS.find((p) => p.id === preset.value);
      if (!found) return;
      idInput.value = found.id === "custom" ? "" : found.id;
      labelInput.value = found.id === "custom" ? "" : found.label;
      urlInput.value = found.baseUrl;
    };
    preset.addEventListener("change", applyPreset);
    // The select starts on the first preset; fill the form immediately so the
    // first visit shows real values instead of empty fields.
    applyPreset();

    const submit = el("button", "primary-button", "provider-save");
    submit.type = "submit";
    submit.textContent = "Save provider";

    form.append(preset, idInput, labelInput, urlInput, keyInput, submit);

    const affinityRow = el("label", "settings-row", "affinity-row");
    const affinityLabel = el("span");
    affinityLabel.textContent = "New session after idle";
    const affinitySelect = el("select", "", "affinity-minutes");
    for (const minutes of [5, 10, 15, 30, 60]) {
      const option = el("option");
      option.value = String(minutes);
      option.textContent = `${minutes} min`;
      affinitySelect.append(option);
    }
    affinitySelect.value = String(this.affinityMinutes);
    this.affinitySelect = affinitySelect;
    affinityRow.append(affinityLabel, affinitySelect);

    const thresholdRow = el("label", "settings-row", "compact-row");
    const thresholdLabel = el("span");
    thresholdLabel.textContent = "Condense memory at";
    const thresholdSelect = el("select", "", "compact-threshold");
    for (const tokens of [128_000, 256_000, 512_000]) {
      const option = el("option");
      option.value = String(tokens);
      option.textContent = `${tokens / 1000}k tokens`;
      thresholdSelect.append(option);
    }
    thresholdSelect.value = String(this.compactThresholdTokens);
    this.thresholdSelect = thresholdSelect;
    thresholdRow.append(thresholdLabel, thresholdSelect);

    const compactToggleRow = el("label", "settings-row", "compact-enabled-row");
    const compactToggleLabel = el("span");
    compactToggleLabel.textContent = "Condense long chats automatically";
    const compactToggle = el("input", "", "compact-enabled");
    compactToggle.type = "checkbox";
    compactToggle.checked = this.compactEnabled;
    this.compactToggle = compactToggle;
    compactToggleRow.append(compactToggleLabel, compactToggle);

    const awarenessRow = el("label", "settings-row", "screen-awareness-row");
    const awarenessLabel = el("span");
    awarenessLabel.textContent = "Screen awareness";
    const awarenessSelect = el("select", "", "screen-awareness");
    for (const value of ["off", "ask", "auto"]) {
      const option = el("option");
      option.value = value;
      option.textContent = value;
      awarenessSelect.append(option);
    }
    awarenessSelect.value = this.screenAwareness;
    awarenessSelect.addEventListener("change", () => {
      // Behavioral toggle: persist immediately so a forgotten Save can never
      // leave auto/ask silently stale (voice of experience).
      const value = awarenessSelect.value;
      if (!["off", "ask", "auto"].includes(value)) return;
      this.screenAwareness = value;
      void this.backend.settingsSet("screen.awareness", value);
    });
    this.screenAwarenessSelect = awarenessSelect;
    awarenessRow.append(awarenessLabel, awarenessSelect);

    const sttUrlRow = el("label", "settings-row", "stt-url-row");
    const sttUrlLabel = el("span");
    sttUrlLabel.textContent = "Speech endpoint";
    const sttUrlInput = el("input", "", "stt-base-url");
    sttUrlInput.type = "text";
    sttUrlInput.placeholder = "http://127.0.0.1:8765/v1";
    sttUrlInput.value = this.sttBaseUrl;
    this.sttUrlInput = sttUrlInput;
    sttUrlRow.append(sttUrlLabel, sttUrlInput);

    const sttModelRow = el("label", "settings-row", "stt-model-row");
    const sttModelLabel = el("span");
    sttModelLabel.textContent = "Speech model";
    const sttModelInput = el("input", "", "stt-model");
    sttModelInput.type = "text";
    sttModelInput.placeholder = "moondream/parakeet-redux";
    sttModelInput.value = this.sttModel;
    this.sttModelInput = sttModelInput;
    sttModelRow.append(sttModelLabel, sttModelInput);

    const micRow = el("label", "settings-row", "mic-device-row");
    const micLabel = el("span");
    micLabel.textContent = "Microphone";
    const micSelect = el("select", "", "mic-device");
    this.micDeviceSelect = micSelect;
    micRow.append(micLabel, micSelect);

    const sttKeyRow = el("div", "settings-row", "stt-key-row");
    const sttKeyLabel = el("span");
    sttKeyLabel.textContent = "Speech API key";
    const sttKeyInput = el("input", "", "stt-key");
    sttKeyInput.type = "password";
    sttKeyInput.placeholder = "optional - stored in Credential Manager";
    sttKeyInput.setAttribute("aria-label", "Speech API key");
    this.sttKeyInput = sttKeyInput;
    const sttKeyRemove = el("button", "ghost-button tiny", "stt-key-remove");
    sttKeyRemove.type = "button";
    sttKeyRemove.textContent = "Remove";
    sttKeyRemove.addEventListener("click", () => void this.removeSttKey());
    sttKeyRemove.hidden = !this.sttKeyStored;
    this.sttKeyRemove = sttKeyRemove;
    const sttKeyActions = el("span", "settings-row-actions");
    this.sttKeyActions = sttKeyActions;
    sttKeyActions.hidden = !this.sttKeyStored;
    sttKeyActions.append(sttKeyRemove);
    const sttKeyField = el("div", "settings-key-field");
    sttKeyField.append(sttKeyInput, sttKeyActions);
    sttKeyRow.append(sttKeyLabel, sttKeyField);

    const sttNote = el("p", "settings-note", "stt-note");
    sttNote.textContent =
      "Any OpenAI-compatible speech endpoint works; tools/stt-server serves moondream/parakeet-redux locally.";

    const nameRow = el("label", "settings-row", "profile-name-row");
    const nameLabel = el("span");
    nameLabel.textContent = "Name or nickname";
    const nameInput = el("input", "", "profile-name");
    nameInput.type = "text";
    nameInput.placeholder = "What should Alli call you?";
    nameInput.maxLength = 200;
    nameInput.value = this.profileName;
    nameInput.classList.add("settings-field-narrow");
    this.profileNameInput = nameInput;
    nameRow.append(nameLabel, nameInput);

    const workRow = el("label", "settings-row", "profile-work-row");
    const workLabel = el("span");
    workLabel.textContent = "What you do";
    const workInput = el("input", "", "profile-work");
    workInput.type = "text";
    workInput.placeholder = "e.g. software engineer";
    workInput.maxLength = 300;
    workInput.value = this.profileWork;
    workInput.classList.add("settings-field-narrow");
    this.profileWorkInput = workInput;
    workRow.append(workLabel, workInput);

    const instructionsRow = el(
      "label",
      "settings-row settings-row-column settings-instructions",
      "profile-instructions-row",
    );
    const instructionsLabel = el("span");
    instructionsLabel.textContent = "Instructions for Alli";
    const instructionsInput = el("textarea", "profile-instructions", "profile-instructions");
    instructionsInput.placeholder = "e.g. Keep answers short; ask before assuming.";
    instructionsInput.maxLength = 2000;
    instructionsInput.rows = 3;
    instructionsInput.value = this.profileInstructions;
    this.profileInstructionsInput = instructionsInput;
    instructionsRow.append(instructionsLabel, instructionsInput);

    const aboutNote = el("p", "settings-note", "profile-note");
    aboutNote.textContent =
      "All information is optional — Alli uses it to personalize replies, stored only on this machine.";

    const appearanceControl = el("div", "segmented", "appearance-control");
    for (const mode of ["auto", "light", "dark"] as const) {
      const option = el("button", "segment", `theme-${mode}`);
      option.type = "button";
      option.textContent = mode;
      option.addEventListener("click", () => {
        this.store.set({ themeMode: mode });
        this.applyTheme(mode);
        void this.backend.settingsSet("appearance.mode", mode);
      });
      this.themeButtons.push(option);
      appearanceControl.append(option);
    }

    const fontRow = el("label", "settings-row", "font-row");
    const fontLabel = el("span");
    fontLabel.textContent = "Body font";
    const fontSelect = el("select", "", "mono-font");
    const fontGroups: Array<[string, Array<[string, string]>]> = [
      [
        "Monospace",
        [
          ["commit", "Commit Mono"],
          ["jetbrains", "JetBrains Mono"],
          ["plex", "IBM Plex Mono"],
          ["source-code", "Source Code Pro"],
          ["system", "System mono"],
        ],
      ],
      [
        "Sans serif",
        [
          ["inter", "Inter"],
          ["plex-sans", "IBM Plex Sans"],
          ["source-sans", "Source Sans 3"],
          ["system-sans", "System sans"],
        ],
      ],
    ];
    for (const [groupLabel, options] of fontGroups) {
      const group = document.createElement("optgroup");
      group.label = groupLabel;
      for (const [value, label] of options) {
        const option = el("option");
        option.value = value;
        option.textContent = label;
        group.append(option);
      }
      fontSelect.append(group);
    }
    fontSelect.value = this.monoFont;
    fontSelect.addEventListener("change", () => {
      // Instant (like the theme buttons) so fonts can be compared side by side.
      if (!BODY_FONTS.includes(fontSelect.value as (typeof BODY_FONTS)[number])) return;
      this.monoFont = fontSelect.value;
      this.applyMonoFont(this.monoFont);
      void this.backend.settingsSet("appearance.mono_font", this.monoFont);
    });
    fontRow.append(fontLabel, fontSelect);

    const aboutSection = el("section", "settings-section settings-section-roomy", "about-section");
    const aboutHeading = el("h3");
    aboutHeading.textContent = "About you";
    aboutSection.append(aboutHeading, aboutNote, nameRow, workRow, instructionsRow);

    const chatSection = el("section", "settings-section", "chat-section");
    const chatHeading = el("h3");
    chatHeading.textContent = "Chat";
    const chatHelper = el("p", "settings-note settings-section-helper");
    chatHelper.textContent = "How conversations start, and when long threads condense.";
    chatSection.append(chatHeading, chatHelper, affinityRow, thresholdRow, compactToggleRow);

    const screenSection = el("section", "settings-section", "screen-section");
    const screenHeading = el("h3");
    screenHeading.textContent = "Screen";
    const screenHelper = el("p", "settings-note settings-section-helper");
    screenHelper.textContent =
      "When Alli may ask to look at your screen — Alt+Shift+S always works.";
    screenSection.append(screenHeading, screenHelper, awarenessRow);

    const searchSection = el("section", "settings-section", "search-section");
    const searchHeading = el("h3");
    searchHeading.textContent = "Web search";
    const searchHelper = el("p", "settings-note settings-section-helper");
    searchHelper.textContent =
      "Let Alli look things up: a keyed backend or your own SearXNG instance. Keys live in Windows Credential Manager; without a backend, Alli answers from knowledge.";
    const searchBackendRow = el("label", "settings-row", "search-backend-row");
    const searchBackendLabel = el("span");
    searchBackendLabel.textContent = "Backend";
    const searchBackendSelect = el("select", "", "search-backend");
    for (const [value, label] of [
      ["off", "Off"],
      ["brave", "Brave"],
      ["tavily", "Tavily"],
      ["searxng", "SearXNG (self-hosted)"],
    ] as const) {
      const option = el("option");
      option.value = value;
      option.textContent = label;
      searchBackendSelect.append(option);
    }
    searchBackendSelect.value = this.searchBackend;
    searchBackendSelect.addEventListener("change", () => void this.refreshSearchKeyState());
    this.searchBackendSelect = searchBackendSelect;
    searchBackendRow.append(searchBackendLabel, searchBackendSelect);

    const searchKeyRow = el("div", "settings-row", "search-key-row");
    const searchKeyLabel = el("span");
    searchKeyLabel.textContent = "API key";
    const searchKeyInput = el("input", "", "search-key");
    searchKeyInput.type = "password";
    searchKeyInput.placeholder = "optional for SearXNG - stored in Credential Manager";
    searchKeyInput.setAttribute("aria-label", "Search API key");
    this.searchKeyInput = searchKeyInput;
    const searchKeyRemove = el("button", "ghost-button tiny", "search-key-remove");
    searchKeyRemove.type = "button";
    searchKeyRemove.textContent = "Remove";
    searchKeyRemove.addEventListener("click", () => void this.removeSearchKey());
    searchKeyRemove.hidden = !this.searchKeyStored;
    this.searchKeyRemove = searchKeyRemove;
    const searchKeyActions = el("span", "settings-row-actions");
    this.searchKeyActions = searchKeyActions;
    searchKeyActions.hidden = !this.searchKeyStored;
    searchKeyActions.append(searchKeyRemove);
    const searchKeyField = el("div", "settings-key-field");
    searchKeyField.append(searchKeyInput, searchKeyActions);
    searchKeyRow.append(searchKeyLabel, searchKeyField);

    const searxngRow = el("label", "settings-row", "search-searxng-row");
    const searxngLabel = el("span");
    searxngLabel.textContent = "SearXNG URL";
    const searxngInput = el("input", "", "search-searxng-url");
    searxngInput.type = "text";
    searxngInput.placeholder = "https://searxng.example.org (format: json enabled)";
    searxngInput.value = this.searxngUrl;
    this.searxngUrlInput = searxngInput;
    searxngRow.append(searxngLabel, searxngInput);

    searchSection.append(
      searchHeading,
      searchHelper,
      searchBackendRow,
      searchKeyRow,
      searxngRow,
    );

    const voiceSection = el("section", "settings-section", "voice-section");
    const voiceHeading = el("h3");
    voiceHeading.textContent = "Voice input";
    voiceSection.append(voiceHeading, micRow, sttUrlRow, sttModelRow, sttKeyRow, sttNote);

    const systemSection = el("section", "settings-section", "system-section");
    const systemHeading = el("h3");
    systemHeading.textContent = "System";
    const systemHelper = el("p", "settings-note settings-section-helper");
    systemHelper.textContent =
      "How Alli starts with Windows; the login launch stays quietly in the tray.";
    const autostartRow = el("label", "settings-row", "autostart-row");
    const autostartLabel = el("span");
    autostartLabel.textContent = "Launch at sign in";
    const autostartToggle = el("input", "", "autostart-toggle");
    autostartToggle.type = "checkbox";
    autostartToggle.addEventListener("change", () =>
      void this.applyAutostart(autostartToggle.checked),
    );
    this.autostartToggle = autostartToggle;
    const autostartNote = el("p", "settings-note", "autostart-note");
    autostartNote.hidden = true;
    this.autostartNote = autostartNote;
    autostartRow.append(autostartLabel, autostartToggle);
    systemSection.append(systemHeading, systemHelper, autostartRow, autostartNote);
    this.renderAutostart();

    const themeRow = el("div", "settings-row settings-row-gap", "theme-row");
    const themeLabel = el("span");
    themeLabel.textContent = "Theme";
    themeRow.append(themeLabel, appearanceControl);

    const paletteRow = el("label", "settings-row", "palette-row");
    const paletteLabel = el("span");
    paletteLabel.textContent = "Palette";
    const paletteSelect = el("select", "", "palette-select");
    paletteSelect.addEventListener("change", () => this.choosePalette());
    this.paletteSelect = paletteSelect;
    paletteRow.append(paletteLabel, paletteSelect);

    const appearanceSection = el("section", "settings-section", "appearance-section");
    const appearanceHeading = el("h3");
    appearanceHeading.textContent = "Appearance";
    const appearanceHelper = el("p", "settings-note settings-section-helper");
    appearanceHelper.textContent =
      "Theme and palette apply instantly; the font swaps for a quick comparison.";
    appearanceSection.append(appearanceHeading, appearanceHelper, themeRow, paletteRow, fontRow);

    providersPanel.append(this.providersList, form);
    aboutPanel.append(aboutSection);
    advancedPanel.append(
      appearanceSection,
      chatSection,
      screenSection,
      searchSection,
      voiceSection,
      systemSection,
    );

    const skillsSection = el("section", "settings-section", "skills-section");
    const skillsHeading = el("h3");
    skillsHeading.textContent = "Skills";
    const skillsHelper = el("p", "settings-note settings-section-helper");
    skillsHelper.textContent =
      "Instructions-only imports (agentskills.io SKILL.md). Scripts and reference folders are stripped at import and never run.";
    this.skillsListRoot = el("div", "skills-list", "skills-list");
    const pasteInput = el("textarea", "skill-paste", "skill-paste");
    pasteInput.placeholder = "Paste a SKILL.md here (--- name / description ---)";
    pasteInput.rows = 4;
    this.skillPasteInput = pasteInput;
    const pasteButton = el("button", "primary-button small", "skill-import-paste");
    pasteButton.type = "button";
    pasteButton.textContent = "Import pasted skill";
    pasteButton.addEventListener("click", () =>
      void this.importSkill("paste", pasteInput.value, () => {
        pasteInput.value = "";
      }),
    );
    const folderButton = el("button", "ghost-button small", "skill-import-folder");
    folderButton.type = "button";
    folderButton.textContent = "Import from folder…";
    folderButton.addEventListener("click", () => void this.importSkill("folder", "", () => {}));
    const skillUrlInput = el("input", "", "skill-import-url");
    skillUrlInput.type = "text";
    skillUrlInput.placeholder = "repo or SKILL.md URL (https://github.com/owner/repo)";
    const urlButton = el("button", "ghost-button small", "skill-import-url-button");
    urlButton.type = "button";
    urlButton.textContent = "Fetch";
    urlButton.addEventListener("click", () =>
      void this.importSkill("url", skillUrlInput.value, () => {
        skillUrlInput.value = "";
      }),
    );
    const urlRow = el("div", "skill-import-row");
    urlRow.append(skillUrlInput, urlButton);
    const skillsError = el("p", "settings-note skills-error", "skills-error");
    skillsError.hidden = true;
    this.skillsError = skillsError;
    const importBox = el("div", "skill-import-box", "skill-import-box");
    importBox.id = "skill-import-box";
    importBox.hidden = true;
    importBox.append(pasteInput, pasteButton, folderButton, urlRow);
    this.skillImportBox = importBox;
    const addButton = el("button", "ghost-button small skill-add-toggle", "skill-add-toggle");
    addButton.type = "button";
    addButton.textContent = "Add new skill";
    addButton.setAttribute("aria-expanded", "false");
    addButton.setAttribute("aria-controls", "skill-import-box");
    addButton.addEventListener("click", () => this.setSkillImportOpen(importBox.hidden !== false));
    this.skillImportToggle = addButton;
    skillsSection.append(
      skillsHeading,
      skillsHelper,
      this.skillsListRoot,
      addButton,
      importBox,
      skillsError,
    );
    skillsPanel.append(skillsSection);

    const shortcutsSection = el("section", "settings-section", "shortcuts-section");
    const shortcutsHeading = el("h3");
    shortcutsHeading.textContent = "Shortcuts";
    const shortcutsHelper = el("p", "settings-note settings-section-helper");
    shortcutsHelper.textContent =
      "Global chords work anywhere; the rest apply while Alli is focused.";
    const summonRow = el("div", "settings-row", "summon-chord-row");
    const summonLabel = el("span");
    summonLabel.textContent = "Summon / hide Alli";
    const summonValue = el("kbd", "chord-kbd", "summon-chord-value");
    summonValue.textContent = this.summonChord;
    this.summonChordValue = summonValue;
    const summonChange = el("button", "ghost-button small", "summon-chord-change");
    summonChange.type = "button";
    summonChange.textContent = "Change";
    summonChange.addEventListener("click", () => this.beginShortcutCapture());
    this.summonChordButton = summonChange;
    const summonActions = el("span", "settings-row-actions");
    summonActions.append(summonValue, summonChange);
    summonRow.append(summonLabel, summonActions);

    const chordRows: Array<[string, string]> = [
      ["Quick-copy selection", "Alt+Shift+C"],
      ["Snip a region", "Alt+Shift+S"],
      ["Previous / next chat", "Ctrl+J / Ctrl+L"],
      ["Send", "Enter"],
      ["New line", "Shift+Enter"],
      ["Close panels & dialogs", "Esc"],
    ];
    shortcutsSection.append(shortcutsHeading, shortcutsHelper, summonRow);
    for (const [label, chord] of chordRows) {
      const row = el("div", "settings-row", "settings-row-static");
      const rowLabel = el("span");
      rowLabel.textContent = label;
      const kbd = el("kbd", "chord-kbd");
      kbd.textContent = chord;
      row.append(rowLabel, kbd);
      shortcutsSection.append(row);
    }
    shortcutsPanel.append(shortcutsSection);

    const appSection = el("section", "settings-section", "app-section");
    const aboutLogo = el("img", "about-logo", "about-logo");
    aboutLogo.src = wordmarkBlack;
    aboutLogo.alt = "Alli";
    aboutLogo.draggable = false;
    this.aboutLogo = aboutLogo;
    const aboutVersion = el("p", "settings-note", "about-version");
    aboutVersion.textContent = "Version …";
    this.aboutVersion = aboutVersion;
    const aboutFacts = el("ul", "about-facts", "about-facts");
    for (const fact of [
      "Runs locally: your keys live in Windows Credential Manager.",
      "Screenshots never touch disk — memory only.",
      "No analytics, no telemetry, ever.",
      "Update checks fetch a public GitHub manifest — nothing is sent.",
    ]) {
      const item = el("li");
      item.textContent = fact;
      aboutFacts.append(item);
    }
    appSection.append(aboutLogo, aboutVersion, aboutFacts);
    appPanel.append(appSection);

    const footer = el("div", "settings-footer", "settings-footer");
    const hint = el("span", "settings-save-hint");
    hint.textContent = "Saves About you and Advanced.";
    const save = el("button", "primary-button", "settings-save");
    save.type = "button";
    save.textContent = "Save";
    save.addEventListener("click", () => this.saveSettings());
    footer.append(hint, save);
    // Nothing staged, nothing to save: the bar only exists while an edit is
    // pending. Instantly-applied controls (theme, font, screen awareness)
    // never register — they have nothing to stage.
    footer.hidden = true;
    this.settingsFooter = footer;
    for (const field of [
      nameInput,
      workInput,
      instructionsInput,
      affinitySelect,
      thresholdSelect,
      compactToggle,
      sttUrlInput,
      sttModelInput,
      micSelect,
      sttKeyInput,
      searchBackendSelect,
      searxngInput,
      searchKeyInput,
    ]) {
      const mark = (): void => this.markSettingsDirty();
      field.addEventListener("input", mark);
      field.addEventListener("change", mark);
    }

    // One scroll region under a fixed header/tabs/footer: the panels scroll,
    // and the Save bar always sits flush at the panel bottom instead of
    // floating over scrolling content.
    const settingsBody = el("div", "settings-body", "settings-body");
    settingsBody.append(providersPanel, aboutPanel, advancedPanel, skillsPanel, shortcutsPanel, appPanel);

    card.append(header, tabs, settingsBody, footer);
    return card;
  }

  // --- global wiring ------------------------------------------------------

  private wireGlobals(): void {
    document.addEventListener("keydown", (event) => {
      // While the Shortcuts tab is capturing a chord, every global key stands
      // down — otherwise Ctrl+J would navigate and Esc would close settings.
      if (this.shortcutCaptureActive) return;
      if ((event.ctrlKey || event.metaKey) && !event.altKey) {
        const key = event.key.toLowerCase();
        if (key === "j" || key === "l") {
          // Never navigate the timeline out from under a modal.
          if (!this.confirmOverlay.hidden || this.store.get().settingsOpen) return;
          event.preventDefault();
          void this.navigateTimeline(key === "j" ? "older" : "newer");
          return;
        }
      }
      if (event.key !== "Escape") return;
      if (!this.confirmOverlay.hidden) {
        this.settleConfirm(false);
        return;
      }
      if (!this.modelMenu.hidden) {
        this.closeModelMenu();
        return;
      }
      if (this.store.get().settingsOpen) {
        this.closeSettings();
        return;
      }
      const target = event.target as HTMLElement | null;
      if (target && target.tagName === "TEXTAREA") return;
      if (!this.libraryPanel.hidden) {
        this.toggleLibrary(false);
        return;
      }
      if (this.streamingId) {
        void this.backend.messageStop(this.streamingId);
        return;
      }
      void this.backend.windowHide();
    });

    // Clicking anywhere outside an open overlay closes it — no dead-end popups.
    document.addEventListener("mousedown", (event) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      // A modal owns the click while it is open.
      if (!this.confirmOverlay.hidden) return;
      if (!this.modelMenu.hidden && !this.modelMenu.contains(target)) {
        const onPill = target.closest(
          '[data-testid="compact-model"],[data-testid="expanded-model"]',
        );
        if (!onPill) this.closeModelMenu();
      }
      if (!this.libraryPanel.hidden && !this.libraryPanel.contains(target)) {
        const onStack = target.closest('[data-testid="compact-library"]');
        if (!onStack) this.toggleLibrary(false);
      }
    });

    // Per-block code copy (panes are produced by the markdown module).
    document.addEventListener("click", (event) => {
      const target = event.target as HTMLElement | null;
      const button = target?.closest<HTMLElement>(".code-copy");
      if (!button) return;
      const block = button.closest(".code-block");
      const code = block?.querySelector("pre code")?.textContent ?? "";
      void navigator.clipboard?.writeText(code).catch(() => {});
      button.textContent = "Copied ✓";
      setTimeout(() => {
        button.textContent = "Copy";
      }, 1200);
    });

    window.addEventListener("resize", () => {
      this.closeModelMenu();
      this.syncSurfaceScroll();
      // The newly active surface may have been hidden while the reply was
      // streaming; catch it up before the next paint.
      this.flushStreamRender();
      // A layout switch hides one composer; re-measure the visible one so a
      // multi-line draft keeps its height without waiting for a keystroke.
      for (const input of this.inputs) {
        if (input instanceof HTMLTextAreaElement) this.autoResize(input);
      }
    });

    for (const surface of [this.compactMessages, this.expandedMessages]) {
      surface.addEventListener("scroll", () => this.onSurfaceScroll(surface));
      // Catch scroll intent immediately, even inside the programmatic-scroll
      // guard window: any manual scroll takes the viewport for the rest of the turn.
      surface.addEventListener("wheel", () => this.markUserScroll(), { passive: true });
      surface.addEventListener("touchmove", () => this.markUserScroll(), { passive: true });
      surface.addEventListener("keydown", (event) => {
        if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) {
          this.markUserScroll();
        }
      });
    }

    this.unsubscribes.push(
      this.backend.onSummon(() => {
        this.greeting.textContent = pickGreeting();
        void this.refreshPendingCapture();
        void this.refreshPendingAttachments();
        // Never steal focus from an open modal.
        if (this.store.get().settingsOpen) return;
        this.inputs[0]?.focus();
      }),
      this.backend.onWindowHidden(() => {
        this.lastHiddenAt = Date.now();
      }),
      this.backend.onWindowShown(() => this.maybeBeginFreshChatOnReturn()),
      this.backend.onSearchState((payload) => this.onSearchState(payload)),
      this.backend.onSearchSources((payload) => this.onSearchSources(payload)),
      this.backend.onTrayNewChat(() => void this.newChat()),
      this.backend.onHotkeyConflict((payload) => {
        this.store.set({ error: payload.message });
      }),
      this.backend.onStreamDelta((payload) =>
        this.onDelta(payload.message_id, payload.session_id, payload.text),
      ),
      this.backend.onStreamReasoning((payload) =>
        this.onReasoningDelta(payload.message_id, payload.session_id, payload.text),
      ),
      this.backend.onStreamDone((payload) =>
        this.onDone(
          payload.message_id,
          payload.session_id,
          payload.content,
          payload.reasoning,
          payload.cancelled,
        ),
      ),
      this.backend.onStreamReplace((payload) => this.onStreamReplace(payload)),
      this.backend.onSelectionPrefill((payload) => this.onSelectionPrefill(payload)),
      this.backend.onUpdateReady((payload) =>
        this.store.set({ updateReady: payload.version }),
      ),
      this.backend.onStreamError((payload) =>
        this.onStreamError(
          payload.message_id,
          payload.session_id,
          payload.message,
          payload.reasoning,
        ),
      ),
      this.backend.onChatNotice((payload) => this.onChatNotice(payload)),
      this.backend.onCaptureState((payload) => {
        if (payload.state === "capturing") this.pulseCapture();
        if (payload.state === "cleared") {
          this.store.set({ capturePending: null, captureRequest: null });
          this.clearPrefilledDraft();
        }
        if (payload.state === "requested" && payload.message_id) {
          // Only surface a request that belongs to the conversation on screen.
          const inView = this.store.get().messages.some((m) => m.id === payload.message_id);
          if (inView) this.store.set({ captureRequest: { messageId: payload.message_id } });
        }
        if (payload.state === "captured") {
          // Refresh the pending chip: snipping captures prefill the composer,
          // manual ones keep their chip, model-requested ones left nothing.
          // No transient notice here — auto captures announce themselves as an
          // inline "Screen captured" marker (kind capture_marker) instead.
          void this.refreshPendingCapture();
        }
        if (payload.state === "declined") {
          const current = this.store.get().captureRequest;
          if (current && current.messageId === payload.message_id) {
            this.store.set({ captureRequest: null });
          }
          if (payload.message) this.showNotice(payload.message);
        }
        if (payload.state === "failed" && payload.message) {
          this.store.set({ error: payload.message });
        }
      }),
    );
  }

  // --- data loading -------------------------------------------------------

  private async refreshProviders(): Promise<void> {
    const providers = await this.backend.providersList();
    this.store.set({ providers, setupNeeded: providers.length === 0 });
  }

  private async refreshSessions(): Promise<void> {
    const sessions = await this.backend.sessionsList(
      this.store.get().currentSessionId ?? undefined,
    );
    this.store.set({ sessions });
  }

  private async openMostRecentSession(): Promise<void> {
    const { sessions, currentSessionId } = this.store.get();
    if (currentSessionId || sessions.length === 0) {
      if (currentSessionId) await this.loadMessages(currentSessionId);
      return;
    }
    await this.openSession(sessions[0].id);
  }

  private async openSession(sessionId: string): Promise<void> {
    this.toggleLibrary(false);
    this.lastUserActionAt = Date.now();
    // A pending capture belongs to the conversation it was taken in.
    if (this.store.get().capturePending) await this.clearCapture();
    if (this.store.get().captureRequest) this.store.set({ captureRequest: null });
    this.store.set({ currentSessionId: sessionId, searchHits: [] });
    await this.loadMessages(sessionId);
    // Refresh so an abandoned empty chat drops out of the list and the active
    // one stays listed (the backend keeps the current session while empty).
    await this.refreshSessions();
  }

  private async loadMessages(
    sessionId: string,
    options: { keepScroll?: boolean } = {},
  ): Promise<void> {
    if (!options.keepScroll) this.messageLimit = 60;
    const page = await this.backend.messagesList(sessionId, this.messageLimit);
    this.streamBuffers.clear();
    this.reasoningBuffers.clear();
    this.revealedCounts.clear();
    this.pendingCompletions.clear();
    this.errors.clear();
    this.streamingId = null;
    this.pendingAssistantId = null;
    this.beginStreamScroll();
    this.contentStarted = false;
    this.userScrolledAway = false;
    this.liveSearch = null;
    this.store.set({
      messages: page.messages,
      messagesHasMore: page.has_more,
      streamingMessageId: null,
    });
    if (!options.keepScroll) {
      this.scrollActiveToBottom();
      this.updateJumpButton();
    }
  }

  /** "Load more" (R33): widen the window by one page and keep the viewport
   * anchored on the message the user was reading. */
  private async loadOlderMessages(): Promise<void> {
    const sessionId = this.store.get().currentSessionId;
    if (!sessionId || this.streamingId) return;
    this.messageLimit += 60;
    const compactBefore = this.compactMessages.scrollHeight;
    const expandedBefore = this.expandedMessages.scrollHeight;
    await this.loadMessages(sessionId, { keepScroll: true });
    this.compactMessages.scrollTop += this.compactMessages.scrollHeight - compactBefore;
    this.expandedMessages.scrollTop += this.expandedMessages.scrollHeight - expandedBefore;
  }

  /** Refetch with headroom so newly appended rows never push older loaded
   * rows out of the window. */
  private async fetchWindow(sessionId: string) {
    const loaded =
      this.store.get().currentSessionId === sessionId ? this.store.get().messages.length : 0;
    const limit = Math.max(this.messageLimit, loaded + 8);
    return this.backend.messagesList(sessionId, limit);
  }

  private updateLoadMore(): void {
    const show = this.store.get().messagesHasMore && !this.streamingId;
    for (const node of this.loadMoreNodes.values()) {
      node.hidden = !show;
    }
  }

  private async newChat(): Promise<void> {
    this.expandedGreeting.textContent = pickGreeting();
    this.lastUserActionAt = Date.now();
    const session = await this.backend.sessionCreate();
    // openSession refreshes the list once the new session is current.
    await this.openSession(session.id);
  }

  /** R13 at show time (owner report: the old chat stayed visible and swapped
   * out mid-send): after an affinity-expired absence the fresh-chat view is
   * already on screen when Alli comes back. This only clears the view; the
   * next message creates the session lazily like any first message, so idle
   * shows never add empty rows to history. */
  private maybeBeginFreshChatOnReturn(): void {
    if (this.streamingId) return; // never wipe a reply that is still arriving
    const sessionId = this.store.get().currentSessionId;
    if (!sessionId) return;
    const now = Date.now();
    const idleFor = now - this.lastUserActionAt;
    const wentAway = this.lastHiddenAt > this.lastUserActionAt;
    if (idleFor <= this.affinityMinutes * 60_000 || !wentAway) return;
    this.lastUserActionAt = now;
    this.store.set({ currentSessionId: null, messages: [], searchHits: [] });
    // The session left behind may be an empty one (created but never sent to):
    // refreshing without a current session drops it from the library list.
    void this.refreshSessions();
    this.scrollActiveToBottom();
    this.updateJumpButton();
  }

  /** Ctrl+J / Ctrl+L timeline navigation (R12). Sessions are MRU-ordered, so
   * "older" walks down the list and "newer" walks up. */
  private async navigateTimeline(direction: "older" | "newer"): Promise<void> {
    const { sessions, currentSessionId, messages } = this.store.get();
    const index = sessions.findIndex((session) => session.id === currentSessionId);
    if (index < 0) return;

    if (direction === "older") {
      const older = index + 1;
      if (older >= sessions.length) return; // at the oldest end: no-op
      await this.openSession(sessions[older].id);
      return;
    }

    if (index > 0) {
      await this.openSession(sessions[index - 1].id);
      return;
    }

    // At the head: create a new session only when the current one is non-empty.
    if (messages.length === 0) return;
    await this.newChat();
  }

  // --- chat ---------------------------------------------------------------

  private async sendFromInput(source: HTMLInputElement | HTMLTextAreaElement): Promise<void> {
    const text = source.value.trim();
    if (!text) return;
    // A bare `/Name` cannot run a skill (there is no ask to give it): keep the
    // text in the composer and say what to do, instead of silently sending the
    // literal command to the model.
    const bare = matchBareSkill(text, this.enabledSkillOptions());
    if (bare) {
      this.showNotice(`Add your text after the skill — "/${bare.name} your text" — then Enter.`);
      return;
    }
    this.capturePrefill = false;
    for (const input of this.inputs) {
      input.value = "";
      // Keep autosize + mic visibility in sync on programmatic clears too.
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (text.toLowerCase() === "/export_transcript") {
      void this.exportTranscript();
      return;
    }
    // `/skill` forces one enabled skill for this turn (R25); the token is
    // stripped from the visible message.
    const command = parseSkillCommand(text, this.enabledSkillOptions());
    const messageText = command ? command.rest.trim() : text;
    const skillId = command?.skill.id;
    // Sending moves the conversation on: an unanswered consent prompt for the
    // previous turn no longer applies.
    if (this.store.get().captureRequest) this.store.set({ captureRequest: null });
    this.contentStarted = false;
    this.userScrolledAway = false;
    this.updateJumpButton();

    // Affinity measures *user* idle time, not how old the session is: Ctrl+J
    // into an older chat and sending must stay in that chat. The window:shown
    // handler normally resets the view earlier, so the fresh chat is visible
    // before typing; this check stays as the invariant fallback for any show
    // the UI did not observe.
    const now = Date.now();
    const idleFor = now - this.lastUserActionAt;
    const wentAway = this.lastHiddenAt > this.lastUserActionAt;
    this.lastUserActionAt = now;
    let sessionId = this.store.get().currentSessionId;
    if (sessionId && idleFor > this.affinityMinutes * 60_000 && wentAway) {
      // Idle past the affinity window after being away: the next message
      // starts a fresh session (created lazily, so it is never empty). R13.
      sessionId = null;
    }
    if (!sessionId) {
      const session = await this.backend.sessionCreate();
      sessionId = session.id;
      this.store.set({ currentSessionId: sessionId });
      await this.refreshSessions();
    }

    // Render the user turn immediately — reading shared links can take a
    // moment and the composer must not look stalled. The real row replaces it
    // when the send resolves (content-keyed rows are reused, so no flicker).
    const pending: Message = {
      id: `pending-${now}-${Math.random().toString(36).slice(2, 8)}`,
      session_id: sessionId,
      role: "user",
      content: messageText,
      created_at: now,
      kind: "normal",
      source: "text",
      reasoning: "",
      interrupted: false,
    };
    // The pending assistant row (UI-only, not a message in the store) shows the
    // three-dot loader at the same moment, so the turn never looks stalled while
    // links are read or the first token is in flight. The real assistant row
    // takes over the loader when the send resolves.
    this.beginStreamScroll();
    this.pendingAssistantId = `pending-assistant-${now}-${Math.random().toString(36).slice(2, 8)}`;
    this.store.set({ messages: [...this.store.get().messages, pending] });
    this.scrollActiveToBottom();

    try {
      const assistant = await this.backend.messageSend(sessionId, messageText, skillId);
      // The backend consumed the pending capture and attachments, if any.
      this.store.set({ capturePending: null, attachments: [] });
      const page = await this.fetchWindow(sessionId);
      this.pendingAssistantId = null;

      if (this.finishedStreams.delete(assistant.id)) {
        // The stream completed before we could attach; events already won.
        this.store.set({
          messages: page.messages,
          messagesHasMore: page.has_more,
          streamingMessageId: null,
          error: null,
          setupNeeded: false,
        });
      } else {
        this.streamingId = assistant.id;
        this.attachStream(assistant.id);
        this.store.set({
          messages: page.messages,
          messagesHasMore: page.has_more,
          streamingMessageId: assistant.id,
          error: null,
          setupNeeded: false,
        });
      }
      if (!this.userControlsScroll) this.scrollActiveToBottom();
      await this.refreshSessions();
    } catch (err) {
      this.pendingAssistantId = null;
      // The user turn may already be persisted; show it and surface the failure.
      const message = String(err);
      this.store.set({ capturePending: null, attachments: [] });
      try {
        const page = await this.fetchWindow(sessionId);
        this.store.set({
          error: message,
          messages: page.messages,
          messagesHasMore: page.has_more,
        });
      } catch {
        // Could not confirm what persisted: drop the optimistic row so the
        // chat never shows a message the backend never took.
        this.store.set({
          error: message,
          messages: this.store.get().messages.filter((entry) => entry.id !== pending.id),
        });
      }
    }
  }

  private onDelta(messageId: string, sessionId: string, text: string): void {
    if (sessionId !== this.store.get().currentSessionId) return;

    // Seed from persisted content so a reattach after reopen never loses the prefix.
    const existing =
      this.store.get().messages.find((message) => message.id === messageId)?.content ?? "";
    const buffer = (this.streamBuffers.get(messageId) ?? existing) + text;
    this.streamBuffers.set(messageId, buffer);

    if (!this.contentStarted && text.length > 0) {
      // The answer has begun: settle the thinking header. The viewport stays
      // exactly where the reader left it; the jump affordance appears once the
      // live edge drops below the fold.
      this.contentStarted = true;
      this.markThinkingDone(messageId);
      this.updateJumpButton();
    }
    this.ensureRevealLoop();
  }

  /** The backend consumed a directive and continues in the same message: the
   * DB already holds the stripped segment, so the live buffer drops the raw
   * marker now — left in place, it flashes the moment continuation text lands
   * after it (the tail hold-back alone cannot see it anymore). */
  private onStreamReplace(payload: StreamReplace): void {
    if (payload.session_id !== this.store.get().currentSessionId) return;
    if (!this.streamBuffers.has(payload.message_id)) return;
    this.streamBuffers.set(payload.message_id, payload.content);
    const revealed = this.revealedCounts.get(payload.message_id) ?? 0;
    this.revealedCounts.set(payload.message_id, Math.min(revealed, payload.content.length));
    this.ensureRevealLoop();
    this.flushStreamRender();
  }

  /** Live search progress: the card renders above the streaming answer. Only
   * that assistant row is rebuilt (its render key carries this state); the
   * rest of the chat and the viewport stay put. */
  private onSearchState(payload: SearchStateEvent): void {
    if (payload.session_id !== this.store.get().currentSessionId) return;
    this.liveSearch = {
      messageId: payload.message_id,
      phase: payload.phase,
      query: payload.query,
      sources: payload.phase === "failed" ? [] : payload.sources,
    };
    this.render();
  }

  /** Favicons land after the search answer starts; patch the marker row only. */
  private onSearchSources(payload: SearchSourcesEvent): void {
    if (payload.session_id !== this.store.get().currentSessionId) return;
    const messages = this.store.get().messages;
    const index = messages.findIndex((message) => message.id === payload.message_id);
    if (index < 0) return;
    const next = messages.slice();
    next[index] = { ...next[index], sources: payload.sources };
    this.store.set({ messages: next });
  }

  /** Quick-copy (R35): the focused app's highlighted text arrives on the
   * Alt+Shift+C chord; prefill the composer with the quoted block and leave
   * the caret on the blank line below it. Nothing selected → keep whatever
   * the composer holds, just focus it and say so. */
  private onSelectionPrefill(payload: SelectionPrefill): void {
    const target = this.visibleInput();
    if (!target) return;
    const quote = formatSelectionQuote(payload.text);
    if (!quote) {
      this.showNotice("Nothing selected to copy.");
      target.focus();
      return;
    }
    target.value = quote;
    this.mirrorComposer(target);
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.focus();
    target.setSelectionRange(quote.length, quote.length);
  }

  /** Brings the top of the current reply into view without chasing its bottom. */
  private focusStreamingMessage(messageId: string): void {
    const active = this.expandedMessages.offsetParent ? this.expandedMessages : this.compactMessages;
    const row = active.querySelector<HTMLElement>(`[data-testid="message-${messageId}"]`);
    if (!row || typeof row.scrollIntoView !== "function") return;
    this.programmaticScrollAt = performance.now();
    row.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  private jumpToStreamingMessage(): void {
    const messageId = this.streamingId;
    if (!messageId) return;
    this.userScrolledAway = false;
    this.focusStreamingMessage(messageId);
    this.updateJumpButton();
  }

  /** Any scroll the reader causes takes the viewport for the rest of the turn. */
  private markUserScroll(): void {
    this.userControlsScroll = true;
  }

  /** Fresh turn: reset the one-shot reveal budget. */
  private beginStreamScroll(): void {
    this.userControlsScroll = false;
    this.peekedThinking = false;
    this.peekedContent = false;
  }

  /** One-shot reveal for the start of a reply: the thinking header first, then
   * the bubble top. Never runs after the reader has scrolled themselves. */
  private maybePeekStream(): void {
    const messageId = this.streamingId;
    if (!messageId || this.userControlsScroll) return;
    const active = this.activeMessages();
    const row = active.querySelector<HTMLElement>(`[data-testid="message-${messageId}"]`);
    if (!row) return;

    if (!this.peekedThinking && !this.contentStarted) {
      const thinking = row.querySelector<HTMLElement>(".msg-thinking");
      if (thinking) {
        this.peekedThinking = true;
        this.peekStreamingElement(active, thinking);
        return;
      }
    }
    if (!this.peekedContent && !row.classList.contains("pending")) {
      const content = row.querySelector<HTMLElement>(".msg-content");
      if (content) {
        this.peekedContent = true;
        this.peekStreamingElement(active, content);
      }
    }
  }

  private peekStreamingElement(active: HTMLElement, target: HTMLElement): void {
    const surfaceRect = active.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const delta = peekDelta(targetRect.top, surfaceRect.top + active.clientHeight, 96);
    if (delta <= 0) return;
    this.programmaticScrollAt = performance.now();
    active.scrollTop += delta;
    this.lastProgrammaticScrollTop = active.scrollTop;
  }

  private onSurfaceScroll(surface: HTMLElement): void {
    if (performance.now() - this.programmaticScrollAt < 400) return;
    // Our own follow frames land exactly on the recorded position.
    if (Math.abs(surface.scrollTop - this.lastProgrammaticScrollTop) < 1) return;
    this.markUserScroll();
    const distanceFromBottom = surface.scrollHeight - surface.scrollTop - surface.clientHeight;
    const away = distanceFromBottom > 120;
    if (away !== this.userScrolledAway) {
      this.userScrolledAway = away;
      this.updateJumpButton();
    }
  }

  private jumpUpdateQueued = false;

  /** The transcript surface the current window is showing (CSS breakpoint at
   * 760px). Using the media query avoids the forced layout read `offsetParent`
   * used to do on every streaming paint. */
  private activeMessages(): HTMLElement {
    if (typeof window.matchMedia === "function") {
      return window.matchMedia("(min-width: 760px)").matches
        ? this.expandedMessages
        : this.compactMessages;
    }
    return this.expandedMessages.offsetParent ? this.expandedMessages : this.compactMessages;
  }

  private updateJumpButton(): void {
    const active = this.activeMessages();
    const belowFold = active.scrollHeight - active.scrollTop - active.clientHeight > 120;
    const show = shouldOfferJump(
      this.streamingId !== null,
      this.contentStarted,
      this.userScrolledAway || belowFold,
    );
    this.compactJump.hidden = !show;
    this.expandedJump.hidden = !show;
  }

  /** Batches the jump-state read to the next frame instead of forcing a layout
   * immediately after every streaming HTML write. */
  private scheduleJumpUpdate(): void {
    if (this.jumpUpdateQueued) return;
    this.jumpUpdateQueued = true;
    requestAnimationFrame(() => {
      this.jumpUpdateQueued = false;
      this.maybePeekStream();
      this.updateJumpButton();
    });
  }

  private scrollActiveToBottom(): void {
    const active = this.activeMessages();
    this.programmaticScrollAt = performance.now();
    active.scrollTop = active.scrollHeight;
    this.lastProgrammaticScrollTop = active.scrollTop;
    this.userScrolledAway = false;
    this.updateJumpButton();
  }

  /** A compact↔expanded switch reroutes the transcript: carry the reading
   * position across so the view does not jump. */
  private syncSurfaceScroll(): void {
    const active = this.activeMessages();
    const previous = this.lastActiveSurface;
    this.lastActiveSurface = active;
    if (!previous || previous === active) return;
    const previousMax = Math.max(1, previous.scrollHeight - previous.clientHeight);
    const atBottom = previous.scrollHeight - previous.scrollTop - previous.clientHeight <= 4;
    const activeMax = Math.max(0, active.scrollHeight - active.clientHeight);
    active.scrollTop = atBottom
      ? active.scrollHeight
      : Math.round((previous.scrollTop / previousMax) * activeMax);
    this.lastProgrammaticScrollTop = active.scrollTop;
  }

  /** Manual capture (R21): the image stays in Rust memory and is consumed by
   * the next send; the chip only ever shows the window title (F4). */
  private async captureScreen(): Promise<void> {
    // Suppresses the model-capture notice for this gesture (the chip is the
    // indicator instead).
    this.manualCaptureActive = true;
    try {
      const info = await this.backend.captureRequest();
      this.store.set({ capturePending: info });
    } catch (err) {
      this.store.set({ error: String(err) });
    } finally {
      this.manualCaptureActive = false;
    }
  }

  /** Drops the "What's this?" prefill once its capture is gone, so a bare
   * prefilled question can never be sent without the image. */
  private clearPrefilledDraft(): void {
    this.capturePrefill = false;
    for (const input of this.inputs) {
      if (input instanceof HTMLTextAreaElement && input.value === "What's this?") {
        input.value = "";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
  }

  private async clearCapture(): Promise<void> {
    this.store.set({ capturePending: null });
    this.clearPrefilledDraft();
    try {
      await this.backend.capturePendingClear();
    } catch {
      // The chip is gone either way; Rust clears it on hide/replace too.
    }
  }

  /** Removes the optional STT key from the credential store: switching back to
   * a local endpoint must not leave a secret behind (F1). */
  private async removeSttKey(): Promise<void> {
    try {
      await this.backend.sttKeySet("");
      this.sttKeyStored = false;
      this.credentialHintsToken += 1;
      this.syncSettingsInputs();
      this.showNotice("Voice API key removed.");
    } catch (err) {
      this.store.set({ error: String(err) });
    }
  }

  /** Brief outline pulse on every capture — manual or model-requested (F4). */
  private pulseCapture(): void {
    this.root.classList.remove("capture-pulse");
    void this.root.offsetWidth;
    this.root.classList.add("capture-pulse");
    window.setTimeout(() => this.root.classList.remove("capture-pulse"), 1000);
  }

  /** Consent answer for a model-requested capture (R21). Allow attaches the
   * continuation stream to the same assistant message. */
  private async answerCaptureRequest(allow: boolean): Promise<void> {
    const request = this.store.get().captureRequest;
    if (!request) return;
    this.store.set({ captureRequest: null });
    try {
      await this.backend.captureConsent(request.messageId, allow);
    } catch (err) {
      this.store.set({ error: String(err) });
      return;
    }
    if (!allow) return;
    const isCurrent = this.store.get().messages.some((m) => m.id === request.messageId);
    if (!isCurrent) return;
    if (this.finishedStreams.delete(request.messageId)) {
      // The continuation completed before we attached; refetch to settle.
      void this.refreshMessages();
      return;
    }
    this.streamingId = request.messageId;
    this.attachStream(request.messageId);
    this.store.set({ streamingMessageId: request.messageId });
    if (!this.userControlsScroll) this.scrollActiveToBottom();
  }

  /** Refreshes the pending capture from the backend. A snipping capture also
   * prefills the composer with "What's this?"; a model-requested capture that
   * left nothing pending keeps the transient notice. */
  private async refreshPendingCapture(noticeTitle?: string | null): Promise<void> {
    let info: CaptureInfo | null = null;
    try {
      info = await this.backend.capturePendingInfo();
    } catch {
      return;
    }
    const hadPending = this.store.get().capturePending !== null;
    this.store.set({ capturePending: info });
    if (info && info.source === "snipping" && !hadPending) {
      const input = this.visibleInput();
      if (input) {
        if (input.value.trim().length === 0) {
          input.value = "What's this?";
          this.capturePrefill = true;
          this.mirrorComposer(input);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
        input.focus();
      }
    } else if (!info && noticeTitle && !this.manualCaptureActive) {
      this.showNotice(`Screen captured: ${noticeTitle}`);
    }
  }

  /** Refreshes the pending attachment list (summon re-sync; the content never
   * leaves Rust — this is names and kinds only, R37). */
  private async refreshPendingAttachments(): Promise<void> {
    try {
      const list = await this.backend.attachmentsInfo();
      this.store.set({ attachments: list });
    } catch {
      // Cosmetic list: a failure leaves the chips as they are.
    }
  }

  /** Opens the native picker; skipped files explain themselves in a notice. */
  private async pickAttachments(): Promise<void> {
    try {
      const result = await this.backend.attachmentsPick();
      this.store.set({ attachments: result.attachments });
      if (result.skipped.length > 0) {
        this.store.set({ notice: result.skipped.join(" · ") });
      }
    } catch (err) {
      this.store.set({ error: String(err) });
    }
  }

  /** A pasted image joins the same pending set as picked files; only image
   * pastes are intercepted (text pastes keep native behavior). The bytes come
   * from the webview's own paste event — Alli never reads the clipboard. */
  private async handleImagePaste(event: ClipboardEvent): Promise<void> {
    const items = event.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length === 0) return;
    event.preventDefault();
    for (const file of files) {
      try {
        const list = await this.backend.attachmentsAddImage(
          await base64FromBlob(file),
          this.pastedImageName(file),
        );
        this.store.set({ attachments: list });
      } catch (err) {
        this.store.set({ error: String(err) });
        break;
      }
    }
  }

  private pastedImageName(file: File): string {
    const subtype = file.type.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
    const now = new Date();
    const pad = (value: number) => String(value).padStart(2, "0");
    return `Pasted image ${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}.${subtype}`;
  }

  private async removeAttachment(id: string): Promise<void> {
    try {
      this.store.set({ attachments: await this.backend.attachmentsRemove(id) });
    } catch (err) {
      this.store.set({ error: String(err) });
    }
  }

  /** Rebuilds the chip rows from the store (≤ 3 chips, so a full rebuild is
   * cheaper than node bookkeeping and never touches the chat). */
  private renderAttachments(): void {
    const attachments = this.store.get().attachments;
    for (const container of this.attachChipContainers) {
      container.replaceChildren();
      container.hidden = attachments.length === 0;
      for (const attachment of attachments) {
        const chip = el("div", "attach-chip", `attach-${attachment.id}`);
        chip.append(icon(attachment.kind === "image" ? PATHS.image : PATHS.file));
        const label = el("span", "attach-chip-label");
        label.textContent = attachment.truncated
          ? `${attachment.name} (truncated)`
          : attachment.name;
        const remove = el("button", "attach-chip-remove", `attach-remove-${attachment.id}`);
        remove.type = "button";
        remove.title = "Remove this attachment";
        remove.append(icon(PATHS.close));
        remove.addEventListener("click", () => void this.removeAttachment(attachment.id));
        chip.append(label, remove);
        container.append(chip);
      }
    }
  }

  /** Voice input (R24): click to record, click to stop. The transcript lands
   * in the composer for review and is never auto-sent. */
  private async toggleRecording(): Promise<void> {
    // A permission prompt is open: the microphone is claimed, never start a
    // second stream (the first could never be stopped).
    if (this.recordingPending) return;
    if (this.mediaRecorder) {
      const recorder = this.mediaRecorder;
      this.mediaRecorder = null;
      this.updateRecordingUi();
      if (recorder.state !== "inactive") recorder.stop();
      return;
    }

    this.recordingPending = true;
    this.updateRecordingUi();
    try {
      const stream = await this.acquireMicrophone();
      const chunks: Blob[] = [];
      const recorder = new MediaRecorder(stream);
      const teardown = (): void => {
        for (const track of stream.getTracks()) track.stop();
        if (this.mediaRecorder === recorder) this.mediaRecorder = null;
        this.recordingPending = false;
        if (this.recordingTimer !== null) {
          window.clearTimeout(this.recordingTimer);
          this.recordingTimer = null;
        }
        this.updateRecordingUi();
      };
      recorder.addEventListener("dataavailable", (event) => {
        if (event.data && event.data.size > 0) chunks.push(event.data);
      });
      recorder.addEventListener("error", () => {
        teardown();
        this.store.set({ error: "The recording failed." });
      });
      recorder.addEventListener("stop", () => {
        teardown();
        void this.finishRecording(chunks);
      });
      this.mediaRecorder = recorder;
      recorder.start();
      // The prompt is answered: the recorder is live and the toggle works.
      this.recordingPending = false;
      // A forgotten recording stops itself: bounded memory, bounded upload.
      this.recordingTimer = window.setTimeout(() => {
        if (this.mediaRecorder === recorder) void this.toggleRecording();
      }, MAX_RECORDING_MS);
      this.updateRecordingUi();
    } catch (err) {
      this.recordingPending = false;
      this.updateRecordingUi();
      this.store.set({ error: `Could not start recording: ${String(err)}` });
    }
  }

  /** The first `getUserMedia` can race the permission grant (WebView2 grants
   * asynchronously); one retry turns that race into a normal start. */
  private async acquireMicrophone(): Promise<MediaStream> {
    // The picked microphone when one is chosen; the system default otherwise.
    const audio: boolean | MediaTrackConstraints = this.micDevice
      ? { deviceId: { exact: this.micDevice } }
      : true;
    try {
      return await navigator.mediaDevices.getUserMedia({ audio });
    } catch (err) {
      if (err instanceof DOMException && err.name === "NotAllowedError") {
        await new Promise((resolve) => window.setTimeout(resolve, 250));
        return await navigator.mediaDevices.getUserMedia({ audio });
      }
      throw err;
    }
  }

  private async finishRecording(chunks: Blob[]): Promise<void> {
    const blob = new Blob(chunks, { type: chunks[0]?.type || "audio/webm" });
    if (blob.size === 0) {
      this.showNotice("No speech detected.");
      return;
    }
    try {
      const text = await this.backend.transcribe(
        await base64FromBlob(blob),
        blob.type || "audio/webm",
      );
      if (!text.trim()) {
        this.showNotice("No speech detected.");
        return;
      }
      this.insertTranscript(text);
    } catch (err) {
      this.store.set({ error: String(err) });
    }
  }

  /** Review-only: the transcript goes into the composer, never to the model. */
  private insertTranscript(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const target = this.visibleInput();
    if (!target) return;
    const existing = target.value.trimEnd();
    target.value = existing.length > 0 ? `${existing} ${trimmed}` : trimmed;
    // Mirror through the shared helper so the hidden layout gets autosize and
    // mic sync too; the input event then re-runs the visible layout.
    this.mirrorComposer(target);
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.focus();
  }

  private visibleInput(): HTMLTextAreaElement | null {
    for (const input of this.inputs) {
      if (input instanceof HTMLTextAreaElement && input.offsetParent !== null) return input;
    }
    return (
      (this.inputs.find((input) => input instanceof HTMLTextAreaElement) as
        | HTMLTextAreaElement
        | undefined) ?? null
    );
  }

  private updateRecordingUi(): void {
    const recording = this.mediaRecorder !== null || this.recordingPending;
    for (const mic of this.micByInput.values()) {
      mic.classList.toggle("recording", recording);
      mic.title = recording ? "Stop recording" : "Voice input";
      mic.setAttribute("aria-pressed", String(recording));
    }
  }

  /** Settles the thinking header once the answer starts — waiting for the
   * shimmer to finish its current pass so the label never cuts off mid-sweep. */
  private markThinkingDone(messageId: string): void {
    for (const node of this.messageNodes.get(messageId) ?? []) {
      const header = node.closest(".msg")?.querySelector<HTMLButtonElement>(".thinking-toggle");
      if (!header) continue;
      this.settleThinkingHeader(header);
    }
  }

  private settleThinkingHeader(header: HTMLButtonElement): void {
    if (!header.classList.contains("streaming")) return;
    const settle = (): void => {
      header.classList.remove("streaming");
      header.textContent = "Thought";
    };
    const animations = typeof header.getAnimations === "function" ? header.getAnimations() : [];
    if (animations.length === 0) {
      // Reduced motion (or jsdom): nothing to finish.
      settle();
      return;
    }
    // The shimmer's loop boundaries are fully muted, so flipping there is
    // invisible; the timeout is just a safety net.
    header.addEventListener("animationiteration", settle, { once: true });
    window.setTimeout(settle, 2400);
  }

  private onReasoningDelta(messageId: string, sessionId: string, text: string): void {
    if (sessionId !== this.store.get().currentSessionId) return;

    const existing =
      this.store.get().messages.find((message) => message.id === messageId)?.reasoning ?? "";
    this.reasoningBuffers.set(
      messageId,
      (this.reasoningBuffers.get(messageId) ?? existing) + text,
    );
    this.ensureRevealLoop();
  }

  /** The typewriter: reveals buffered text at a steady pace, faster as the
   * backlog grows, and drains quickly once the stream has finished so the
   * "done" state is never delayed by the animation. */
  private ensureRevealLoop(): void {
    if (this.revealFrame !== null) return;
    const tick = (): void => {
      this.revealFrame = null;
      const messageId = this.streamingId;
      if (!messageId) return;

      const target = this.streamBuffers.get(messageId) ?? "";
      const revealed = this.revealedCounts.get(messageId) ?? 0;
      const draining = this.pendingCompletions.has(messageId);
      const paintGap =
        target.length > REVEAL_PAINT_SLOW_AFTER ? REVEAL_PAINT_SLOW_MS : REVEAL_PAINT_FAST_MS;
      // A trailing directive marker ([[skill:…]] etc.) is not revealable: the
      // backend strips it when the stream settles, so it must never flash.
      const revealable = directiveHoldStart(target);
      const step = revealStep(Math.max(0, revealable - revealed), draining);
      const now = performance.now();
      if (step === 0 && !draining) {
        // No answer backlog yet — but streamed thinking still needs painting.
        if (this.reasoningBuffers.has(messageId) && now - this.lastRevealPaint >= paintGap) {
          this.lastRevealPaint = now;
          this.flushStreamRender();
        }
        return;
      }

      const next = revealEnd(target, Math.min(revealable, revealed + step));
      this.revealedCounts.set(messageId, next);

      const finishedReveal = next >= revealable;
      if (now - this.lastRevealPaint >= paintGap || (draining && finishedReveal)) {
        this.lastRevealPaint = now;
        this.flushStreamRender();
      }

      if (draining && finishedReveal) {
        this.finalizeStream(messageId);
        return;
      }
      this.revealFrame = requestAnimationFrame(tick);
    };
    this.revealFrame = requestAnimationFrame(tick);
  }

  /** Attaches reveal state to a freshly started stream without clobbering
   * deltas that may have arrived before the send invoke resolved. */
  private attachStream(messageId: string): void {
    if (!this.streamBuffers.has(messageId)) this.streamBuffers.set(messageId, "");
    const buffered = this.streamBuffers.get(messageId) ?? "";
    this.revealedCounts.set(messageId, buffered.length);
    this.contentStarted = buffered.length > 0;
    this.updateJumpButton();
    this.ensureRevealLoop();
  }

  private flushStreamRender(): void {
    const messageId = this.streamingId;
    if (!messageId) return;
    const nodes = this.messageNodes.get(messageId);
    if (!nodes || nodes.length === 0) return;

    const visible = (this.streamBuffers.get(messageId) ?? "").slice(
      0,
      this.revealedCounts.get(messageId) ?? 0,
    );
    const reasoning = this.reasoningBuffers.get(messageId) ?? "";
    const active = this.activeMessages();

    for (const node of nodes) {
      const row = node.closest<HTMLElement>(".msg");
      if (row && (visible.length > 0 || reasoning.length > 0)) {
        row.querySelector(".thinking-loader")?.remove();
      }
      // The hidden layout parses the same HTML for nothing; it catches up on
      // the next resize/stream completion. Both surfaces are still built when
      // messages change, so switching never shows an empty transcript.
      if (!active.contains(node)) continue;
      if (reasoning) {
        this.ensureThinkingBlock(node, messageId, reasoning);
      }
      applyMarkdown(node, visible, { highlight: false });
      // The bubble (and its actions) only appear once real content streams.
      row?.classList.toggle("pending", visible.length === 0);
    }

    // Keep the jump affordance honest as the reply grows; the viewport
    // deliberately does not follow the live edge.
    this.scheduleJumpUpdate();
  }

  /** Non-fatal chat notices: a failure message goes to the error bar; a reload
   * notice refetches messages (a recap marker was added) without touching
   * stream state. */
  private onChatNotice(payload: ChatNotice): void {
    if (payload.message) this.store.set({ error: payload.message });
    if (payload.reload && payload.session_id === this.store.get().currentSessionId) {
      void this.refreshMessages();
    }
  }

  /** Light message refetch — unlike loadMessages it never clears stream state. */
  private async refreshMessages(): Promise<void> {
    const sessionId = this.store.get().currentSessionId;
    if (!sessionId) return;
    try {
      const page = await this.fetchWindow(sessionId);
      if (liveSearchSuperseded(this.liveSearch, page.messages)) {
        this.liveSearch = null;
      }
      this.store.set({ messages: page.messages, messagesHasMore: page.has_more });
    } catch {
      // A stale refresh is harmless; the next session open reloads anyway.
    }
  }

  /** `/export_transcript` (R34): full raw transcript → Markdown via the native
   * save dialog. Nothing is sent anywhere. */
  private async exportTranscript(): Promise<void> {
    const sessionId = this.store.get().currentSessionId;
    if (!sessionId) {
      this.showNotice("Nothing to export yet — send a message first.");
      return;
    }
    try {
      const exportedAt = new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(new Date());
      const path = await this.backend.transcriptExport(sessionId, exportedAt);
      if (path) this.showNotice(`Transcript exported to ${path}`);
    } catch (err) {
      this.store.set({ error: String(err) });
    }
  }

  /** Transient neutral notice (export confirmations, ...). */
  private showNotice(text: string): void {
    if (this.noticeTimer !== null) window.clearTimeout(this.noticeTimer);
    this.store.set({ notice: text });
    this.noticeTimer = window.setTimeout(() => {
      this.noticeTimer = null;
      this.store.set({ notice: null });
    }, 6000);
  }

  private async onDone(
    messageId: string,
    sessionId: string,
    content: string,
    reasoning: string,
    cancelled: boolean,
  ): Promise<void> {
    this.finishedStreams.add(messageId);
    if (sessionId !== this.store.get().currentSessionId) return;

    if (this.streamingId !== messageId) {
      // The reveal loop no longer owns this stream — the user switched away and
      // back. Apply the terminal text directly instead of queueing it forever.
      this.pendingCompletions.delete(messageId);
      this.streamBuffers.delete(messageId);
      this.reasoningBuffers.delete(messageId);
      this.revealedCounts.delete(messageId);
      const messages = this.store.get().messages.map((message) =>
        message.id === messageId
          ? {
              ...message,
              content,
              reasoning,
              interrupted: cancelled ? true : message.interrupted,
            }
          : message,
      );
      this.store.set({ messages, streamingMessageId: this.streamingId });
      void this.refreshSessions();
      void this.backend.chatMaybeCompact(sessionId);
      return;
    }

    // Hold the final text in the reveal loop so the answer finishes typing
    // instead of snapping; the store updates once the reveal has drained.
    this.pendingCompletions.set(messageId, { content, reasoning, cancelled });
    this.streamBuffers.set(messageId, content);
    this.ensureRevealLoop();
  }

  private finalizeStream(messageId: string): void {
    const completion = this.pendingCompletions.get(messageId);
    this.pendingCompletions.delete(messageId);
    this.revealedCounts.delete(messageId);
    this.streamBuffers.delete(messageId);
    this.reasoningBuffers.delete(messageId);
    this.finishedStreams.delete(messageId);
    if (this.streamingId === messageId) this.streamingId = null;
    this.contentStarted = false;
    if (this.liveSearch?.messageId === messageId) this.liveSearch = null;
    this.updateJumpButton();
    if (!completion) return;

    const messages = this.store.get().messages.map((message) =>
      message.id === messageId
        ? {
            ...message,
            content: completion.content,
            reasoning: completion.reasoning,
            interrupted: completion.cancelled ? true : message.interrupted,
          }
        : message,
    );
    this.store.set({ messages, streamingMessageId: null });
    void this.refreshSessions();
    const sessionId = messages.find((message) => message.id === messageId)?.session_id;
    if (sessionId) void this.backend.chatMaybeCompact(sessionId);
  }

  private onStreamError(
    messageId: string,
    sessionId: string,
    message: string,
    reasoning: string,
  ): void {
    this.finishedStreams.add(messageId);
    // A terminal event for a session the user has left must not touch the
    // current surface: no foreign error bar, no stopped typewriter.
    if (sessionId !== this.store.get().currentSessionId) return;

    const partial = this.streamBuffers.get(messageId) ?? "";
    this.streamBuffers.delete(messageId);
    this.reasoningBuffers.delete(messageId);
    this.pendingCompletions.delete(messageId);
    this.revealedCounts.delete(messageId);
    const wasActive = this.streamingId === messageId;
    if (wasActive) {
      this.streamingId = null;
      // The stream is attached (or finished): the pre-attach marker is done.
      this.finishedStreams.delete(messageId);
    }
    this.contentStarted = false;
    if (this.liveSearch?.messageId === messageId) this.liveSearch = null;
    this.updateJumpButton();
    this.errors.set(messageId, message);
    // Keep whatever text had already streamed in rather than blanking the bubble.
    const messages = this.store.get().messages.map((m) =>
      m.id === messageId ? { ...m, content: partial || m.content, reasoning } : m,
    );
    this.store.set({
      messages,
      streamingMessageId: wasActive ? null : this.streamingId,
      error: message,
    });
  }

  /** Creates or refreshes the live thinking block inside a message row.
   * Returns true when the block was just created. */
  private ensureThinkingBlock(content: HTMLElement, messageId: string, reasoning: string): boolean {
    const row = content.closest(".msg");
    if (!row) return false;
    row.querySelector(".thinking-loader")?.remove();
    let block = row.querySelector<HTMLElement>(".msg-thinking");
    let created = false;
    if (!block) {
      block = this.buildThinkingBlock(messageId, reasoning, true);
      row.insertBefore(block, content);
      created = true;
    }
    const text = block.querySelector<HTMLElement>(".thinking-text");
    if (text) {
      const wasAtBottom = text.scrollHeight - text.scrollTop - text.clientHeight < 40;
      text.textContent = reasoning;
      // If the user is watching the open block, follow the text down.
      if (!block.classList.contains("collapsed") && wasAtBottom) {
        text.scrollTop = text.scrollHeight;
      }
    }
    return created;
  }

  private buildThinkingLoader(): HTMLElement {
    const loader = el("div", "thinking-loader", "thinking-loader");
    loader.setAttribute("role", "status");
    loader.setAttribute("aria-label", "Thinking");
    for (let index = 0; index < 3; index += 1) {
      const dot = el("span", "thinking-dot");
      dot.setAttribute("aria-hidden", "true");
      loader.append(dot);
    }
    return loader;
  }

  private buildThinkingBlock(messageId: string, reasoning: string, live: boolean): HTMLElement {
    // Collapsed at all times: streaming fills the body, the user opens it.
    const block = el("div", "msg-thinking collapsed", `thinking-${messageId}`);
    const toggle = el(
      "button",
      `thinking-toggle${live ? " streaming" : ""}`,
      `thinking-toggle-${messageId}`,
    );
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", "false");
    toggle.textContent = live ? "Thinking…" : "Thought";
    const body = el("div", "thinking-text", `thinking-text-${messageId}`);
    body.textContent = reasoning;
    toggle.addEventListener("click", () => {
      const collapsed = block.classList.toggle("collapsed");
      toggle.setAttribute("aria-expanded", String(!collapsed));
    });
    block.append(toggle, body);
    return block;
  }

  private async regenerate(messageId: string): Promise<void> {
    if (this.streamingId) return;
    this.beginStreamScroll();
    try {
      const replacement = await this.backend.messageRegenerate(messageId);
      const sessionId = this.store.get().currentSessionId;
      if (!sessionId) return;
      this.errors.delete(messageId);

      if (this.finishedStreams.delete(replacement.id)) {
        const page = await this.fetchWindow(sessionId);
        this.store.set({
          messages: page.messages,
          messagesHasMore: page.has_more,
          streamingMessageId: null,
        });
        return;
      }

      this.streamingId = replacement.id;
      this.attachStream(replacement.id);
      const page = await this.fetchWindow(sessionId);
      this.store.set({
        messages: page.messages,
        messagesHasMore: page.has_more,
        streamingMessageId: replacement.id,
      });
      if (!this.userControlsScroll) this.scrollActiveToBottom();
    } catch (err) {
      this.store.set({ error: String(err) });
    }
  }

  private editMessage(id: string): void {
    const message = this.store.get().messages.find((m) => m.id === id);
    if (!message) return;
    const nodes = this.messageNodes.get(id) ?? [];
    const node = nodes.find((candidate) => candidate.offsetParent !== null) ?? nodes[0];
    if (!node) return;
    const row = node.closest<HTMLElement>(".msg");
    row?.classList.add("editing");

    // Match the bubble being replaced: measure it before swapping it out.
    const container = node.closest<HTMLElement>(".messages");
    const bubbleWidth = Math.round(node.getBoundingClientRect().width);
    const available = (container?.clientWidth ?? bubbleWidth) - 24;
    const editorWidth = Math.max(160, Math.min(bubbleWidth || 320, available));

    const textarea = el("textarea", "edit-area", "edit-area");
    textarea.value = message.content;
    // rows=1 + measure from zero, or scrollHeight echoes the default two-row
    // height and the editor ends up taller than the bubble it replaces.
    textarea.rows = 1;
    const autoSizeEdit = (): void => {
      textarea.style.height = "0px";
      const height = textarea.scrollHeight;
      if (height > 0) {
        textarea.style.height = `${height}px`;
      }
    };
    textarea.addEventListener("input", autoSizeEdit);
    const save = el("button", "primary-button small", "edit-save");
    save.type = "button";
    save.textContent = "Save & resubmit";
    const cancel = el("button", "ghost-button small", "edit-cancel");
    cancel.type = "button";
    cancel.textContent = "Cancel";

    cancel.addEventListener("click", () => {
      // Cancel restores the original bubble in place — no re-render, no scroll
      // reset (the message list must not move under the user).
      wrapper.replaceWith(node);
      row?.classList.remove("editing");
    });
    save.addEventListener("click", () => {
      void (async () => {
        const answer = await this.askConfirm({
          title: "Resubmit message?",
          message: "This will delete every later message in the session.",
          confirmLabel: "Resubmit",
        });
        if (!answer.confirmed) return;
        this.beginStreamScroll();
        try {
          const replacement = await this.backend.messageEditResubmit(id, textarea.value);
          if (this.finishedStreams.delete(replacement.id)) {
            const page = await this.fetchWindow(message.session_id);
            this.store.set({
              messages: page.messages,
              messagesHasMore: page.has_more,
              streamingMessageId: null,
            });
            return;
          }
          this.streamingId = replacement.id;
          this.attachStream(replacement.id);
          const page = await this.fetchWindow(message.session_id);
          this.store.set({
            messages: page.messages,
            messagesHasMore: page.has_more,
            streamingMessageId: replacement.id,
          });
          if (!this.userControlsScroll) this.scrollActiveToBottom();
        } catch (err) {
          this.store.set({ error: String(err) });
        }
      })();
    });

    const actions = el("div", "edit-actions");
    actions.append(save, cancel);
    const wrapper = el("div", "edit-wrap");
    wrapper.style.width = `${editorWidth}px`;
    wrapper.style.maxWidth = "100%";
    wrapper.append(textarea, actions);
    node.replaceWith(wrapper);
    autoSizeEdit(); // measure once it is in the DOM
  }

  // --- library ------------------------------------------------------------

  private toggleLibrary(force?: boolean): void {
    // DOM-only toggle: never re-render the conversation for a panel open/close.
    const open = force ?? this.libraryPanel.hidden === true;
    const panel = this.libraryPanel;
    if (open) {
      panel.classList.remove("closing");
      panel.hidden = false;
      return;
    }
    if (panel.hidden || panel.classList.contains("closing")) return;
    panel.classList.add("closing");
    const settle = (event?: AnimationEvent): void => {
      if (event && event.target !== panel) return;
      panel.classList.remove("closing");
      panel.hidden = true;
      panel.removeEventListener("animationend", settle);
    };
    panel.addEventListener("animationend", settle);
    // Reduced-motion (no animation) fallback.
    window.setTimeout(settle, 220);
  }

  private onSearchInput(): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => void this.runSearch(), 150);
  }

  private async runSearch(): Promise<void> {
    const query = this.librarySearch.value.trim();
    if (!query) {
      this.store.set({ searchQuery: "", searchHits: [] });
      return;
    }

    try {
      const hits = await this.backend.searchMessages(query);
      // Drop stale responses: the field moved on while this query was in flight.
      if (this.librarySearch.value.trim() !== query) return;
      this.store.set({ searchQuery: query, searchHits: hits });
    } catch (err) {
      this.store.set({ error: String(err) });
    }
  }

  // --- model menu ---------------------------------------------------------

  private toggleModelMenu(): void {
    if (this.modelMenu.hidden) {
      this.modelMenuQuery = "";
      this.modelMenu.hidden = false;
      this.positionModelMenu();
      this.setModelMenuOpen(true);
      void this.renderModelMenu();
    } else {
      this.closeModelMenu();
    }
  }

  private closeModelMenu(): void {
    this.modelMenu.hidden = true;
    this.modelMenuQuery = "";
    this.setModelMenuOpen(false);
  }

  private setModelMenuOpen(open: boolean): void {
    for (const pill of this.modelChips) {
      pill.setAttribute("aria-expanded", String(open));
    }
  }

  /** Anchor the menu to the visible model pill, opening upward. */
  private positionModelMenu(): void {
    const pill =
      this.modelChips.find((candidate) => candidate.offsetParent !== null) ?? this.modelChips[0];
    if (!pill) return;
    const rect = pill.getBoundingClientRect();
    const width = this.modelMenu.offsetWidth || 320;
    const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8));
    this.modelMenu.style.left = `${left}px`;
    this.modelMenu.style.right = "auto";
    this.modelMenu.style.bottom = `${Math.max(8, window.innerHeight - rect.top + 8)}px`;
  }

  private async renderModelMenu(): Promise<void> {
    let search = this.modelMenuSearch;
    if (!search || !this.modelMenu.contains(search)) {
      this.modelMenu.replaceChildren();
      search = el("input", "model-menu-search", "model-search");
      search.placeholder = "Search models…";
      search.setAttribute("autocomplete", "off");
      search.addEventListener("input", () => {
        this.modelMenuQuery = search!.value;
        this.renderModelList();
      });
      this.modelMenuSearch = search;
      this.modelMenuList = el("div", "model-menu-list", "model-menu-list");
      this.modelMenu.append(search, this.modelMenuList);
    }

    search.value = this.modelMenuQuery;
    this.renderModelList();
    search.focus();
  }

  /** Renders the (search-filtered) model list. Kept separate so typing never
   * rebuilds the search input and loses focus. */
  private renderModelList(): void {
    const list = this.modelMenuList;
    list.replaceChildren();
    const { providers, sessions, currentSessionId } = this.store.get();
    const session = sessions.find((s) => s.id === currentSessionId);
    const currentProvider = session?.provider_id ?? (this.defaultProviderId || null);
    const currentModel = session?.model_id ?? (this.defaultModelId || null);

    if (providers.length === 0) {
      // First run: never a dead-end overlay — send the user to settings.
      const add = el("button", "primary-button", "model-add-provider");
      add.type = "button";
      add.textContent = "Add a provider";
      add.addEventListener("click", () => {
        this.closeModelMenu();
        this.openSettings();
      });
      list.append(add);
      return;
    }

    let groups = 0;
    for (const provider of providers) {
      const models = this.modelMenuCache.get(provider.id);
      const error = this.modelMenuErrors.get(provider.id);
      const providerMatches = matchesModelQuery(provider.label, "", this.modelMenuQuery);
      const visibleModels = (models ?? []).filter((modelId) =>
        matchesModelQuery(provider.label, modelId, this.modelMenuQuery),
      );

      if (models) {
        if (visibleModels.length === 0 && !providerMatches) continue;
      } else if (!providerMatches) {
        continue;
      }

      const group = el("div", "model-menu-group");
      group.textContent = provider.label;
      list.append(group);
      groups += 1;

      if (!models && error) {
        // Never cache a failure: surface it with an explicit retry.
        const hint = el("p", "muted model-menu-hint");
        hint.textContent = error;
        const retry = el("button", "ghost-button tiny", `model-retry-${provider.id}`);
        retry.type = "button";
        retry.textContent = "Retry";
        retry.addEventListener("click", () => {
          this.modelMenuErrors.delete(provider.id);
          this.renderModelList();
        });
        list.append(hint, retry);
        continue;
      }

      if (!models) {
        if (!this.modelMenuLoading.has(provider.id)) {
          this.modelMenuLoading.add(provider.id);
          void (async () => {
            try {
              const fetched = await this.backend.modelsFetch(provider.id);
              this.modelMenuCache.set(
                provider.id,
                fetched.map((model) => model.id),
              );
              this.modelMenuErrors.delete(provider.id);
            } catch (err) {
              this.modelMenuErrors.set(provider.id, String(err));
            } finally {
              this.modelMenuLoading.delete(provider.id);
              if (!this.modelMenu.hidden) this.renderModelList();
            }
          })();
        }
        const loading = el("p", "muted model-menu-hint");
        loading.textContent = "Loading models…";
        list.append(loading);
        continue;
      }

      if (models.length === 0) {
        const empty = el("p", "muted model-menu-hint");
        empty.textContent = "No models found — check the provider.";
        list.append(empty);
        continue;
      }

      if (visibleModels.length === 0) {
        const none = el("p", "muted model-menu-hint");
        none.textContent = "No models match this search.";
        list.append(none);
        continue;
      }

      for (const modelId of visibleModels) {
        const item = el("button", "model-menu-model", `model-${modelId}`);
        item.type = "button";
        const name = el("span", "model-name");
        if (provider.id === currentProvider && modelId === currentModel) {
          item.classList.add("selected");
          item.setAttribute("aria-current", "true");
          name.textContent = `✓ ${modelId}`;
        } else {
          name.textContent = modelId;
        }
        item.append(name);
        item.addEventListener("mouseenter", () => this.startMarquee(name));
        item.addEventListener("mouseleave", () => name.classList.remove("marquee"));
        item.addEventListener("click", () => void this.selectModel(provider.id, modelId));
        list.append(item);
      }
    }

    if (groups === 0) {
      const none = el("p", "muted model-menu-hint");
      none.textContent = "No models match this search.";
      list.append(none);
    }
  }

  private async cycleReasoningEffort(): Promise<void> {
    const current = this.store.get().reasoningEffort;
    const index = REASONING_LEVELS.indexOf(current as (typeof REASONING_LEVELS)[number]);
    const next = REASONING_LEVELS[(index + 1) % REASONING_LEVELS.length];
    this.store.set({ reasoningEffort: next });
    try {
      await this.backend.settingsSet("chat.reasoning_effort", next);
    } catch (err) {
      // Never let the pill drift from what is actually stored.
      this.store.set({ reasoningEffort: current, error: String(err) });
    }
  }

  private startMarquee(name: HTMLElement): void {
    const shift = marqueeShift(name.scrollWidth, name.clientWidth);
    if (shift === null) return;
    name.style.setProperty("--marquee-shift", `-${shift}px`);
    name.style.animationDuration = `${Math.min(4, Math.max(1.2, shift / 30))}s`;
    name.classList.add("marquee");
  }

  private async selectModel(providerId: string, modelId: string): Promise<void> {
    let sessionId = this.store.get().currentSessionId;
    if (!sessionId) {
      const session = await this.backend.sessionCreate();
      sessionId = session.id;
      await this.refreshSessions();
      this.store.set({ currentSessionId: sessionId });
    }
    await this.backend.sessionSetModel(sessionId, providerId, modelId);
    // The backend also stores these as the defaults; keep the chip honest for
    // the next fresh chat without a round trip.
    this.defaultProviderId = providerId;
    this.defaultModelId = modelId;
    this.closeModelMenu();
    await this.refreshSessions();
    this.render();
  }

  // --- settings -----------------------------------------------------------

  private openSettings(): void {
    this.lastFocused = document.activeElement as HTMLElement | null;
    this.store.set({ settingsOpen: true });
    this.compactRoot.inert = true;
    this.expandedRoot.inert = true;
    void this.backend.windowExpand();
    // Re-sync from saved state so unsaved edits are discarded on reopen.
    this.syncSettingsInputs();
    void this.refreshCredentialHints();
    this.clearSettingsDirty();
    void this.refreshMicDevices();
    this.selectSettingsTab(this.settingsTab);
    this.renderProviders();
    this.settingsModal.querySelector<HTMLElement>('[data-testid="settings-close"]')?.focus();
  }

  private selectSettingsTab(
    tab: "providers" | "about" | "advanced" | "skills" | "shortcuts" | "app",
  ): void {
    this.settingsTab = tab;
    for (const [id, button] of this.settingsTabs) {
      const selected = id === tab;
      button.classList.toggle("active", selected);
      button.setAttribute("aria-selected", String(selected));
    }
    for (const [id, panel] of this.settingsPanels) {
      panel.hidden = id !== tab;
    }
  }

  /** The Save bar appears with the first staged edit and leaves on Save or a
   * fresh open — nothing to save, nothing on screen. */
  private markSettingsDirty(): void {
    if (this.settingsDirty) return;
    this.settingsDirty = true;
    this.settingsFooter.hidden = false;
  }

  private clearSettingsDirty(): void {
    this.settingsDirty = false;
    this.settingsFooter.hidden = true;
  }

  /** Shortcut capture (Settings → Shortcuts): the next key combo becomes the
   * summon chord. Esc cancels; the global key handlers stand down while the
   * capture listener is armed. */
  private beginShortcutCapture(): void {
    if (this.shortcutCaptureActive) return;
    this.shortcutCaptureActive = true;
    this.summonChordButton.textContent = "Press keys…";
    this.summonChordButton.classList.add("armed");
    const onKey = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === "Escape") {
        this.endShortcutCapture();
        return;
      }
      const chord = chordFromEvent(event);
      if (!chord) return; // keep waiting for a supported combo
      this.endShortcutCapture();
      void this.applySummonChord(chord);
    };
    this.shortcutCaptureHandler = onKey;
    document.addEventListener("keydown", onKey, true);
  }

  private endShortcutCapture(): void {
    if (this.shortcutCaptureHandler) {
      document.removeEventListener("keydown", this.shortcutCaptureHandler, true);
      this.shortcutCaptureHandler = null;
    }
    this.shortcutCaptureActive = false;
    this.summonChordButton.textContent = "Change";
    this.summonChordButton.classList.remove("armed");
  }

  /** Rebinds through the backend; a conflict keeps the old chord registered
   * (the backend restores it) and surfaces the message. */
  private async applySummonChord(chord: string): Promise<void> {
    try {
      const stored = await this.backend.hotkeySet(chord);
      this.summonChord = stored;
      this.summonChordValue.textContent = stored;
      this.showNotice(`Summon shortcut set to ${stored}.`);
    } catch (err) {
      this.store.set({ error: String(err) });
    }
  }

  private syncSettingsInputs(): void {
    if (!this.profileNameInput) return;
    this.profileNameInput.value = this.profileName;
    this.profileWorkInput.value = this.profileWork;
    this.profileInstructionsInput.value = this.profileInstructions;
    this.affinitySelect.value = String(this.affinityMinutes);
    this.thresholdSelect.value = String(this.compactThresholdTokens);
    this.compactToggle.checked = this.compactEnabled;
    this.screenAwarenessSelect.value = this.screenAwareness;
    this.sttUrlInput.value = this.sttBaseUrl;
    this.sttModelInput.value = this.sttModel;
    this.sttKeyInput.value = "";
    this.sttKeyInput.placeholder = this.sttKeyStored
      ? "stored - enter new"
      : "optional — stored in Credential Manager";
    this.sttKeyRemove.hidden = !this.sttKeyStored;
    this.sttKeyActions.hidden = !this.sttKeyStored;
    this.micDeviceSelect.value = this.micDevice;
    this.searchBackendSelect.value = this.searchBackend;
    this.searchKeyInput.value = "";
    this.searchKeyInput.placeholder = this.searchKeyStored
      ? "stored - enter new"
      : "optional for SearXNG — stored in Credential Manager";
    this.searchKeyRemove.hidden = !this.searchKeyStored;
    this.searchKeyActions.hidden = !this.searchKeyStored;
    this.searxngUrlInput.value = this.searxngUrl;
    this.summonChordValue.textContent = this.summonChord;
    this.refreshPaletteOptions();
  }

  /** Explicit Save: the About-you and Advanced controls stage their values in
   * the DOM and are only persisted here. */
  private saveSettings(): void {
    this.profileName = this.profileNameInput.value.trim();
    this.profileWork = this.profileWorkInput.value.trim();
    this.profileInstructions = this.profileInstructionsInput.value.trim();
    void this.backend.settingsSet("profile.name", this.profileName);
    void this.backend.settingsSet("profile.what_you_do", this.profileWork);
    void this.backend.settingsSet("profile.instructions", this.profileInstructions);

    const affinity = Number(this.affinitySelect.value);
    if (Number.isFinite(affinity) && affinity >= 5 && affinity <= 60) {
      this.affinityMinutes = affinity;
      void this.backend.settingsSet("chat.affinity_minutes", String(affinity));
    }
    const threshold = Number(this.thresholdSelect.value);
    if (Number.isFinite(threshold) && threshold >= 32_000 && threshold <= 2_000_000) {
      this.compactThresholdTokens = threshold;
      void this.backend.settingsSet("chat.compact_threshold_tokens", String(threshold));
    }
    this.compactEnabled = this.compactToggle.checked;
    void this.backend.settingsSet("chat.compact_enabled", String(this.compactEnabled));

    const awareness = this.screenAwarenessSelect.value;
    if (["off", "ask", "auto"].includes(awareness)) {
      this.screenAwareness = awareness;
      void this.backend.settingsSet("screen.awareness", awareness);
    }

    this.sttBaseUrl = this.sttUrlInput.value.trim();
    this.sttModel = this.sttModelInput.value.trim();
    void this.backend.settingsSet("stt.base_url", this.sttBaseUrl);
    void this.backend.settingsSet("stt.model", this.sttModel);
    this.micDevice = this.micDeviceSelect.value;
    void this.backend.settingsSet("stt.mic_device", this.micDevice);
    const sttKey = this.sttKeyInput.value.trim();
    if (sttKey.length > 0) {
      void this.backend
        .sttKeySet(sttKey)
        .then(() => {
          this.credentialHintsToken += 1;
          this.sttKeyStored = true;
          this.sttKeyInput.value = "";
          this.syncSettingsInputs();
          this.showNotice("Voice API key stored.");
        })
        .catch((err) => this.store.set({ error: String(err) }));
    }

    this.searchBackend = this.searchBackendSelect.value;
    if (!["off", "brave", "tavily", "searxng"].includes(this.searchBackend)) {
      this.searchBackend = "off";
    }
    void this.backend.settingsSet("search.backend", this.searchBackend);
    this.searxngUrl = this.searxngUrlInput.value.trim();
    void this.backend.settingsSet("search.searxng_url", this.searxngUrl);
    const searchKey = this.searchKeyInput.value.trim();
    if (searchKey.length > 0 && ["brave", "tavily"].includes(this.searchBackend)) {
      void this.backend
        .searchKeySet(this.searchBackend, searchKey)
        .then(() => {
          this.credentialHintsToken += 1;
      this.searchKeyStored = true;
          this.searchKeyInput.value = "";
          this.searchKeyRemove.hidden = false;
          this.searchKeyActions.hidden = false;
          this.showNotice("Search key stored.");
        })
        .catch((err) => this.store.set({ error: String(err) }));
    }

    this.clearSettingsDirty();
    this.showNotice("Settings saved.");
  }

  /// Whether the currently selected keyed backend has a stored key; drives the
  /// key row's placeholder and Remove button.
  private async refreshSearchKeyState(): Promise<void> {
    this.credentialHintsToken += 1;
    const backend = this.searchBackendSelect.value;
    this.searchKeyStored = ["brave", "tavily"].includes(backend)
      ? await this.backend.searchKeyHas(backend)
      : false;
    this.searchKeyInput.placeholder = this.searchKeyStored
      ? "stored - enter new"
      : "optional for SearXNG — stored in Credential Manager";
    this.searchKeyRemove.hidden = !this.searchKeyStored;
    this.searchKeyActions.hidden = !this.searchKeyStored;
  }

  private async removeSearchKey(): Promise<void> {
    this.searchKeyStored = false;
    this.credentialHintsToken += 1;
    this.searchKeyRemove.hidden = true;
    this.searchKeyActions.hidden = true;
    void this.backend.searchKeySet(this.searchBackendSelect.value, "").catch(() => {});
  }

  /** Fills the microphone picker from the device list. Labels are empty until
   * the mic has been used once; the list refreshes each time Settings opens. */
  private async refreshMicDevices(): Promise<void> {
    const select = this.micDeviceSelect;
    if (!select) return;
    const options: Array<[string, string]> = [["", "System default"]];
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      let index = 0;
      for (const device of devices) {
        if (device.kind !== "audioinput") continue;
        index += 1;
        options.push([device.deviceId, device.label || `Microphone ${index}`]);
      }
    } catch {
      // Enumeration unavailable (locked-down webview) — default only.
    }
    select.replaceChildren();
    for (const [value, label] of options) {
      const option = el("option");
      option.value = value;
      option.textContent = label;
      select.append(option);
    }
    // Keep the stored pick when the device still exists; fall back otherwise.
    select.value = options.some(([value]) => value === this.micDevice) ? this.micDevice : "";
  }

  private closeSettings(): void {
    this.store.set({ settingsOpen: false });
    this.compactRoot.inert = false;
    this.expandedRoot.inert = false;
    this.lastFocused?.focus?.();
    this.lastFocused = null;
  }

  private toggleSettings(): void {
    if (this.store.get().settingsOpen) {
      this.closeSettings();
    } else {
      this.openSettings();
    }
  }

  private renderProviders(): void {
    this.providersList.replaceChildren();
    const { providers } = this.store.get();
    if (providers.length === 0) {
      const empty = el("p", "muted");
      empty.textContent = "No providers configured yet.";
      this.providersList.append(empty);
      return;
    }

    for (const provider of providers) {
      const row = el("div", "provider-row", `provider-row-${provider.id}`);
      const name = el("span", "provider-name");
      name.textContent = `${provider.label}${provider.is_default ? " · default" : ""}`;
      const url = el("span", "provider-url muted");
      url.textContent = provider.base_url;

      const test = el("button", "ghost-button small", `provider-test-${provider.id}`);
      test.type = "button";
      test.textContent = "Test";
      const result = el("span", "provider-result muted", `provider-result-${provider.id}`);
      test.addEventListener("click", () => {
        void (async () => {
          result.textContent = "testing…";
          try {
            const count = await this.backend.providerTest(provider.id);
            result.textContent = `${count} models`;
          } catch (err) {
            result.textContent = String(err);
          }
        })();
      });

      const remove = el("button", "ghost-button small", `provider-delete-${provider.id}`);
      remove.type = "button";
      remove.textContent = "Remove";
      remove.addEventListener("click", () => {
        void (async () => {
          await this.backend.providerDelete(provider.id);
          this.modelMenuCache.delete(provider.id);
          this.modelMenuErrors.delete(provider.id);
          this.modelMenuLoading.delete(provider.id);
          await this.refreshProviders();
          this.renderProviders();
        })();
      });

      row.append(name, url, test, result, remove);
      this.providersList.append(row);
    }
  }

  private async saveProvider(): Promise<void> {
    const idInput = this.settingsModal.querySelector<HTMLInputElement>('[data-testid="provider-id"]')!;
    const labelInput = this.settingsModal.querySelector<HTMLInputElement>('[data-testid="provider-label"]')!;
    const urlInput = this.settingsModal.querySelector<HTMLInputElement>('[data-testid="provider-url"]')!;
    const keyInput = this.settingsModal.querySelector<HTMLInputElement>('[data-testid="provider-key"]')!;

    const providerId = idInput.value.trim();
    try {
      await this.backend.providerUpsert(
        providerId,
        labelInput.value.trim() || providerId,
        urlInput.value.trim(),
        keyInput.value.trim() || undefined,
      );
      keyInput.value = "";
      // A provider edit may change which models exist — never serve stale lists.
      this.modelMenuCache.delete(providerId);
      this.modelMenuErrors.delete(providerId);
      this.modelMenuLoading.delete(providerId);
      await this.refreshProviders();
      this.renderProviders();
    } catch (err) {
      this.store.set({ error: String(err) });
    }
  }

  // --- rendering ----------------------------------------------------------

  private applyPin(pinned: boolean): void {
    const pin = this.root.querySelector<HTMLElement>('[data-testid="compact-pin"]');
    pin?.setAttribute("aria-pressed", String(pinned));
    if (pin) pin.title = pinned ? "Unpin from top" : "Pin on top";
  }

  /** Reflect launch-at-sign-in state (R2), including a Windows-level block
   * and the dev-build guard, without re-rendering anything else. */
  private renderAutostart(): void {
    const status = this.autostartStatus;
    const toggle = this.autostartToggle;
    if (!toggle) return;
    toggle.checked = status ? status.enabled : false;
    toggle.disabled = !status?.supported;
    if (!status) {
      this.setAutostartNote("Launch-at-sign-in state is unavailable.");
    } else if (!status.supported) {
      this.setAutostartNote(
        "Available in installed builds; the dev build never brings itself back.",
      );
    } else if (status.enabled && !status.registered) {
      this.setAutostartNote("Windows refused the startup entry; Alli retries at the next launch.");
    } else if (!status.enabled && status.registered) {
      this.setAutostartNote("The startup entry is still there; toggle again to retry.");
    } else if (status.enabled && status.blocked) {
      this.setAutostartNote(
        "Windows has it off at start. Toggle this off and on, or allow Alli in Task Manager's startup apps.",
      );
    } else {
      this.setAutostartNote(null);
    }
  }

  private setAutostartNote(text: string | null): void {
    const note = this.autostartNote;
    if (!note) return;
    note.textContent = text ?? "";
    note.hidden = text === null;
  }

  /** Apply the toggle immediately, like screen awareness: a forgotten Save
   * can never leave the startup state stale. */
  private async applyAutostart(enabled: boolean): Promise<void> {
    try {
      this.autostartStatus = await this.backend.autostartSet(enabled);
    } catch (err) {
      this.autostartToggle.checked = !enabled;
      this.setAutostartNote(
        typeof err === "string" ? err : "Alli could not update the startup entry.",
      );
      return;
    }
    this.renderAutostart();
  }

  private applyMonoFont(choice: string): void {
    document.documentElement.dataset.mono = choice;
  }

  /** The mode the UI currently renders in (auto follows the system). */
  private effectiveThemeMode(): "light" | "dark" {
    const mode = this.store.get().themeMode;
    if (mode === "light" || mode === "dark") return mode;
    return typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }

  /** Resolves mode + the per-mode palette choice onto <html data-palette>. */
  private applyPalette(): void {
    document.documentElement.dataset.palette =
      this.effectiveThemeMode() === "dark" ? this.paletteDark : this.paletteLight;
  }

  /** The Palette selector offers the three palettes of the current mode. */
  private refreshPaletteOptions(): void {
    if (!this.paletteSelect) return;
    const dark = this.effectiveThemeMode() === "dark";
    this.paletteSelect.replaceChildren();
    for (const [id, label] of dark ? DARK_PALETTES : LIGHT_PALETTES) {
      const option = el("option");
      option.value = id;
      option.textContent = label;
      this.paletteSelect.append(option);
    }
    this.paletteSelect.value = dark ? this.paletteDark : this.paletteLight;
  }

  /** Persists the chosen palette for the mode it was chosen in. */
  private choosePalette(): void {
    const dark = this.effectiveThemeMode() === "dark";
    const value = this.paletteSelect.value;
    if (!(dark ? DARK_PALETTES : LIGHT_PALETTES).some(([id]) => id === value)) return;
    if (dark) {
      this.paletteDark = value;
      void this.backend.settingsSet("appearance.palette_dark", value);
    } else {
      this.paletteLight = value;
      void this.backend.settingsSet("appearance.palette_light", value);
    }
    this.applyPalette();
  }

  private applyTheme(mode: string): void {
    if (mode === "auto") {
      delete document.documentElement.dataset.theme;
    } else {
      document.documentElement.dataset.theme = mode;
    }

    this.applyPalette();
    this.refreshPaletteOptions();

    const effectiveDark =
      mode === "dark" ||
      (mode === "auto" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-color-scheme: dark)").matches);

    const source = effectiveDark ? wordmarkWhite : wordmarkBlack;
    if (this.wordmarkImg) this.wordmarkImg.src = source;
    if (this.headerLogo) this.headerLogo.src = source;
    if (this.chromeLogo) this.chromeLogo.src = source;
    if (this.expandedWordmark) this.expandedWordmark.src = source;
    if (this.aboutLogo) this.aboutLogo.src = source;
  }

  private expand(): void {
    void this.backend.windowToggleSize();
  }

  private render(): void {
    const state = this.store.get();

    // Model chip label. A fresh chat has no session yet; it will send with the
    // stored default target, so show that rather than "No model".
    const session = state.sessions.find((s) => s.id === state.currentSessionId);
    const label = session?.model_id ?? (this.defaultModelId || "No model");
    for (const chip of this.modelChips) {
      chip.textContent = label;
    }
    for (const chip of this.thinkChips) {
      chip.textContent = `Think · ${reasoningLabel(state.reasoningEffort)}`;
    }

    // R29: a staged update offers a restart only while idle — never mid-reply.
    for (const chip of this.updateChips) {
      const version = state.updateReady;
      chip.hidden = version === null || state.streamingMessageId !== null;
      if (version !== null) {
        chip.textContent = `Alli ${version} is ready — restart to update`;
      }
    }

    // Monogram vs conversation — and the tiny centered header wordmark once
    // the chat has begun.
    const hasMessages = state.messages.length > 0;
    const chatting = hasMessages || state.streamingMessageId !== null;
    this.monogramWrap.hidden = chatting;
    this.expandedMonogram.hidden = chatting;
    this.headerLogo.hidden = !chatting;
    for (const container of [this.compactMessages, this.expandedMessages]) {
      container.classList.toggle("is-empty", !chatting);
    }
    for (const card of this.setupCards) {
      card.hidden = !state.setupNeeded || hasMessages;
    }

    for (const bar of this.errorBars) {
      bar.hidden = !state.error;
      const text = bar.querySelector(".error-text");
      if (text) text.textContent = state.error ?? "";
    }

    for (const bar of this.noticeBars) {
      bar.hidden = !state.notice;
      const text = bar.querySelector(".notice-text");
      if (text) text.textContent = state.notice ?? "";
    }

    for (const chip of this.captureChips) {
      chip.root.hidden = state.capturePending === null;
      if (state.capturePending) {
        chip.label.textContent = `Capturing ${state.capturePending.title}`;
      }
    }
    this.renderAttachments();
    for (const bar of this.captureAskBars) {
      bar.hidden = state.captureRequest === null;
    }
    this.updateLoadMore();

    for (const option of this.themeButtons) {
      option.setAttribute(
        "aria-pressed",
        String(option.dataset.testid === `theme-${state.themeMode}`),
      );
    }
    this.settingsOverlay.hidden = !state.settingsOpen;

    // Composer send/stop.
    for (const send of this.sendButtons) {
      send.replaceChildren(icon(this.streamingId ? PATHS.stop : PATHS.send));
      send.setAttribute("aria-label", this.streamingId ? "Stop" : "Send");
      send.title = this.streamingId ? "Stop" : "Send";
    }

    // The chat only rebuilds when its content actually changed — opening
    // settings or toggling a panel must never re-create message nodes.
    const errorsKey = [...this.errors.keys()].sort().join(",");
    const liveKey = this.liveSearch
      ? `${this.liveSearch.messageId}:${this.liveSearch.phase}:${this.liveSearch.query}:${this.liveSearch.sources.length}:${this.liveSearch.sources.filter((source) => source.favicon).length}`
      : "";
    const pendingChanged = this.pendingAssistantId !== this.renderedPendingId;
    const messagesChanged =
      state.messages !== this.renderedMessages ||
      state.streamingMessageId !== this.renderedStreamingId ||
      errorsKey !== this.renderedErrorsKey ||
      liveKey !== this.renderedLiveKey ||
      pendingChanged;
    if (messagesChanged) {
      this.renderedMessages = state.messages;
      this.renderedStreamingId = state.streamingMessageId;
      this.renderedErrorsKey = errorsKey;
      this.renderedLiveKey = liveKey;
      this.renderedPendingId = this.pendingAssistantId;
      // Row-level sync: existing message nodes are never re-created, so
      // sending or receiving never replays animations or resets scroll.
      this.syncMessages(this.compactMessages);
      this.syncMessages(this.expandedMessages);
    }

    if (
      state.sessions !== this.renderedSessions ||
      state.currentSessionId !== this.renderedSessionId ||
      state.searchHits !== this.renderedSearchHits
    ) {
      this.renderedSessions = state.sessions;
      this.renderedSessionId = state.currentSessionId;
      this.renderedSearchHits = state.searchHits;
      this.renderLibrary();
    }
  }

  /** Row-level reconciliation: keep every unchanged message node, replace only
   * what changed, remove what is gone. Order follows the store. */
  private syncMessages(container: HTMLElement): void {
    const messages = this.store.get().messages;
    let rows = this.rowNodes.get(container);
    if (!rows) {
      rows = new Map();
      this.rowNodes.set(container, rows);
    }
    // The "Load more" row is not a message: keep it anchored above the rows.
    const startNode = this.loadMoreNodes.get(container) ?? null;

    const wanted = new Set<string>();

    // No overlap with the tracked rows (a session switch): replace the whole
    // list in one tree splice. Per-row inserts into a live container invalidate
    // layout on the way; one fragment insert does not (measured ~2× on
    // 60-message transcripts).
    if (!messages.some((message) => rows.has(message.id))) {
      for (const [id, row] of [...rows]) {
        this.unregisterMessageNodes(row, id);
        row.remove();
        this.rowKeys.delete(row);
        rows.delete(id);
      }
      if (messages.length > 0) {
        const fragment = document.createDocumentFragment();
        for (const message of messages) {
          const row = this.buildMessage(message);
          fragment.append(row);
          rows.set(message.id, row);
          this.rowKeys.set(row, this.messageRenderKey(message));
        }
        const anchor = startNode ? startNode.nextSibling : container.firstChild;
        container.insertBefore(fragment, anchor);
      }
      this.syncPendingRow(container);
      return;
    }

    let previous: Node | null = null;
    for (const message of messages) {
      wanted.add(message.id);
      const key = this.messageRenderKey(message);
      let row = rows.get(message.id) ?? null;

      if (row && this.rowKeys.get(row) !== key) {
        this.unregisterMessageNodes(row, message.id);
        const replacement = this.buildMessage(message);
        replacement.classList.add("no-anim");
        row.replaceWith(replacement);
        this.rowKeys.delete(row);
        row = replacement;
        rows.set(message.id, replacement);
      } else if (!row) {
        row = this.buildMessage(message);
        rows.set(message.id, row);
      }

      this.rowKeys.set(row, key);
      const expectedNext: Node | null = previous
        ? previous.nextSibling
        : startNode
          ? startNode.nextSibling
          : container.firstChild;
      if (expectedNext !== row) container.insertBefore(row, expectedNext);
      previous = row;
    }

    for (const [id, row] of [...rows]) {
      if (wanted.has(id)) continue;
      this.unregisterMessageNodes(row, id);
      row.remove();
      this.rowKeys.delete(row);
      rows.delete(id);
    }
    this.syncPendingRow(container);
  }

  /** Appends, keeps, or removes the UI-only pending assistant loader row. It is
   * never part of store.messages, so message counts and IDs stay untouched. */
  private syncPendingRow(container: HTMLElement): void {
    let row = this.pendingRows.get(container) ?? null;
    if (!this.pendingAssistantId) {
      row?.remove();
      if (row) this.pendingRows.delete(container);
      return;
    }
    if (!row) {
      row = el("div", "msg msg-assistant pending", "pending-assistant");
      row.append(this.buildThinkingLoader());
      this.pendingRows.set(container, row);
    }
    if (container.lastElementChild !== row) container.append(row);
  }

  private unregisterMessageNodes(row: HTMLElement, messageId: string): void {
    const nodes = this.messageNodes.get(messageId);
    const content = row.querySelector<HTMLElement>(".msg-content");
    if (!nodes || !content) return;
    const index = nodes.indexOf(content);
    if (index >= 0) nodes.splice(index, 1);
    if (nodes.length === 0) this.messageNodes.delete(messageId);
  }

  /** Inline "condensed memory" marker with an expandable recap (R18). */
  /** In-app markers (skill loaded / web search / screen captured): small
   * inline notes between turns. They never reach the model (history keeps
   * kind == "normal" only) and carry no payload beyond the label. */
  /** One favicon: the site's own icon, or a letter tile. */
  private buildSourceFavicon(source: SearchSource): HTMLElement {
    const wrap = el("span", "search-favicon");
    wrap.setAttribute("aria-hidden", "true");
    if (source.favicon) {
      const img = document.createElement("img");
      img.src = source.favicon;
      img.alt = "";
      img.addEventListener("error", () => {
        img.remove();
        wrap.textContent = (source.host || source.title || "?").slice(0, 1).toUpperCase();
      });
      wrap.append(img);
    } else {
      wrap.textContent = (source.host || source.title || "?").slice(0, 1).toUpperCase();
    }
    return wrap;
  }

  private buildSourceStack(sources: SearchSource[]): HTMLElement {
    const stack = el("span", "search-favicon-stack");
    for (const source of sources.slice(0, 4)) stack.append(this.buildSourceFavicon(source));
    return stack;
  }

  private sourceCountLabel(count: number): string {
    return count === 1 ? "1 source" : `${count} sources`;
  }

  /** The collapsed line: label, query, favicon stack, count, optional pulse. */
  private buildSearchLine(
    phase: string,
    query: string,
    sources: SearchSource[],
  ): HTMLElement {
    const line = el("span", "search-card-line");
    const label =
      phase === "searching"
        ? "Searching"
        : phase === "sources"
          ? "Reading"
          : phase === "failed"
            ? "Search failed"
            : "Searched the web";
    const iconNode = icon(PATHS.search);
    iconNode.classList.add("search-card-icon");
    const title = el("span", "search-card-title");
    title.textContent = label;
    const queryNode = el("span", "search-card-query");
    queryNode.textContent = query;
    line.append(iconNode, title, queryNode);
    if (sources.length > 0) line.append(this.buildSourceStack(sources));
    if (sources.length > 0 && phase !== "searching") {
      const count = el("span", "search-card-count");
      count.textContent = this.sourceCountLabel(sources.length);
      line.append(count);
    }
    if (phase === "searching" || phase === "sources") {
      title.classList.add("shimmer");
    }
    return line;
  }

  /** Completed search marker: a collapsed capsule that opens every source. */
  private buildSearchMarker(message: Message): HTMLElement {
    const sources = message.sources ?? [];
    const row = el("div", "msg msg-search-card", `message-${message.id}`);
    const toggle = el("button", "search-card-toggle", `search-toggle-${message.id}`);
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", "false");
    toggle.append(
      this.buildSearchLine("done", message.content, sources),
      icon(PATHS.chevronDown),
    );
    toggle.lastElementChild?.classList.add("search-card-chevron");
    const list = el("div", "search-source-list", `search-sources-${message.id}`);
    list.hidden = true;
    for (const source of sources) {
      // Belt and braces: the backend already drops non-http(s) results, and
      // older rows may predate that guard.
      const safeUrl = /^https?:\/\//i.test(source.url);
      let link: HTMLElement;
      if (safeUrl) {
        const anchor = document.createElement("a");
        anchor.href = source.url;
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        link = anchor;
      } else {
        link = document.createElement("div");
      }
      link.className = "search-source";
      const title = el("span", "search-source-title");
      title.textContent = source.title || source.host;
      const host = el("span", "search-source-host");
      host.textContent = source.host;
      link.append(this.buildSourceFavicon(source), title, host);
      list.append(link);
    }
    toggle.addEventListener("click", () => {
      list.hidden = !list.hidden;
      toggle.setAttribute("aria-expanded", String(!list.hidden));
      toggle.classList.toggle("open", !list.hidden);
    });
    row.append(toggle, list);
    return row;
  }

  /** Transient live search row above the streaming answer. */
  private buildLiveSearch(): HTMLElement {
    const live = this.liveSearch!;
    const row = el("div", "msg msg-search-card search-live", "live-search");
    const line = this.buildSearchLine(live.phase, live.query, live.sources);
    line.setAttribute("role", "status");
    line.setAttribute("aria-live", "polite");
    row.append(line);
    return row;
  }

  private buildInlineMarker(message: Message): HTMLElement {
    const row = el("div", "msg msg-inline-marker", `message-${message.id}`);
    const label = el("span", "inline-marker-label");
    label.textContent = message.content;
    row.append(label);
    return row;
  }

  private buildCompactionMarker(message: Message): HTMLElement {
    const row = el("div", "msg msg-marker", `message-${message.id}`);
    const toggle = el("button", "marker-toggle", `marker-toggle-${message.id}`);
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", "false");
    toggle.textContent = "⟪ Condensed memory — view ⟫";
    const recap = el("div", "marker-recap", `marker-recap-${message.id}`);
    recap.textContent = message.content;
    recap.hidden = true;
    toggle.addEventListener("click", () => {
      recap.hidden = !recap.hidden;
      toggle.setAttribute("aria-expanded", String(!recap.hidden));
      toggle.textContent = recap.hidden
        ? "⟪ Condensed memory — view ⟫"
        : "⟪ Condensed memory — hide ⟫";
    });
    row.append(toggle, recap);
    return row;
  }

  private messageRenderKey(message: Message): string {
    const live =
      this.liveSearch?.messageId === message.id
        ? `live:${this.liveSearch.phase}:${hashText(this.liveSearch.query)}:${hashText(
            this.liveSearch.sources.map((source) => source.url).join("|"),
          )}:${this.liveSearch.sources.filter((source) => source.favicon).length}`
        : "nolive";
    return [
      message.id,
      message.kind,
      message.content.length,
      hashText(message.content),
      message.reasoning.length,
      hashText(message.reasoning),
      message.interrupted ? 1 : 0,
      this.errors.has(message.id) ? 1 : 0,
      this.streamingId === message.id ? 1 : 0,
      message.sources?.length ?? 0,
      message.sources?.reduce((total, source) => total + (source.favicon?.length ?? 0), 0) ?? 0,
      live,
    ].join(":");
  }

  private buildMessage(message: Message): HTMLElement {
    if (message.kind === "compaction_marker") {
      return this.buildCompactionMarker(message);
    }
    if (message.kind === "search_marker" && (message.sources?.length ?? 0) > 0) {
      return this.buildSearchMarker(message);
    }
    if (
      message.kind === "skill_marker" ||
      message.kind === "search_marker" ||
      message.kind === "capture_marker" ||
      message.kind === "file_marker"
    ) {
      return this.buildInlineMarker(message);
    }

    const row = el("div", `msg msg-${message.role}`);
    row.dataset.testid = `message-${message.id}`;

    if (message.role === "assistant" && this.liveSearch?.messageId === message.id) {
      row.append(this.buildLiveSearch());
    }

    const content = el("div", "msg-content");
    let visibleAssistantText = "";
    if (message.role === "assistant") {
      const buffer = this.streamBuffers.get(message.id);
      // Paint only what the typewriter has revealed, so a rebuild mid-stream
      // cannot flash the full text and rewind. Mid-stream highlighting is
      // skipped (quadratic on a growing block); the final render restores it.
      const visible =
        buffer === undefined
          ? message.content
          : buffer.slice(0, this.revealedCounts.get(message.id) ?? buffer.length);
      visibleAssistantText = visible;
      applyMarkdown(content, visible, { highlight: buffer === undefined });
    } else {
      content.textContent = message.content;
    }

    const reasoning = this.reasoningBuffers.get(message.id) ?? message.reasoning ?? "";
    const hasReasoning = message.role === "assistant" && reasoning.length > 0;
    const streaming = message.role === "assistant" && this.streamingId === message.id;
    // The header area is visible from the start: three dots while the model is
    // still opening the stream, swapped for the thinking header once reasoning
    // arrives, or for the bubble when a model answers without thinking.
    if (streaming && !hasReasoning && visibleAssistantText.length === 0) {
      row.append(this.buildThinkingLoader());
    }
    if (hasReasoning) {
      row.append(this.buildThinkingBlock(message.id, reasoning, this.streamingId === message.id));
    }

    const note =
      message.role === "assistant" && message.interrupted
        ? el("p", "msg-note", `note-${message.id}`)
        : null;
    if (note) note.textContent = "User interrupted";
    // Below the Thought block when the model was thinking, otherwise below the
    // message itself.
    if (note && hasReasoning) row.append(note);
    row.append(content);
    if (note && !hasReasoning) row.append(note);

    if (message.role === "user" && message.source === "capture") {
      // The DB keeps a text marker only — the image was memory-only (R23).
      const captureNote = el("p", "msg-note", `capture-note-${message.id}`);
      captureNote.textContent = "Screen capture attached — not stored";
      row.append(captureNote);
    }

    if (message.role === "assistant") {
      // No empty bubble/actions while the model is still only thinking.
      row.classList.toggle("pending", visibleAssistantText.length === 0);
    }

    const nodes = this.messageNodes.get(message.id) ?? [];
    nodes.push(content);
    this.messageNodes.set(message.id, nodes);

    const actions = el("div", "msg-actions");
    if (message.role === "assistant") {
      const copy = el("button", "ghost-button tiny", `copy-${message.id}`);
      copy.type = "button";
      copy.textContent = "Copy";
      copy.addEventListener("click", () => {
        void navigator.clipboard?.writeText(bufferOr(message.content, this.streamBuffers.get(message.id))).catch(() => {});
        copy.textContent = "Copied ✓";
        window.setTimeout(() => {
          copy.textContent = "Copy";
        }, 1100);
      });
      const regenerateButton = el("button", "ghost-button tiny", `regenerate-${message.id}`);
      regenerateButton.type = "button";
      regenerateButton.textContent = "Regenerate";
      regenerateButton.addEventListener("click", () => void this.regenerate(message.id));
      actions.append(copy, regenerateButton);

      const error = this.errors.get(message.id);
      if (error) {
        const errorBox = el("div", "msg-error", `error-${message.id}`);
        errorBox.textContent = `Response failed: ${error}`;
        const retry = el("button", "ghost-button tiny", `retry-${message.id}`);
        retry.type = "button";
        retry.textContent = "Retry";
        retry.addEventListener("click", () => {
          if (this.streamingId) return; // never lose a retry to the busy guard
          this.errors.delete(message.id);
          void this.regenerate(message.id);
        });
        errorBox.append(retry);
        row.append(errorBox);
      }
    } else {
      const edit = el("button", "ghost-button tiny", `edit-${message.id}`);
      edit.type = "button";
      edit.textContent = "Edit";
      edit.addEventListener("click", () => this.editMessage(message.id));
      actions.append(edit);
    }

    row.append(actions);
    return row;
  }

  private libraryRows = new Map<
    string,
    { compact: HTMLElement; sidebar: HTMLElement | null; title: string; date: string }
  >();

  private renderLibrary(): void {
    const state = this.store.get();
    const sidebarList = this.root.querySelector<HTMLElement>(
      '[data-testid="expanded-session-list"]',
    );
    const wanted = new Set<string>();
    let previousCompact: Node | null = null;
    let previousSidebar: Node | null = null;

    // Row-level diff: switching the active session only toggles a class; list
    // refreshes reuse every unchanged row (no `replaceChildren` churn).
    for (const session of state.sessions) {
      wanted.add(session.id);
      const title = session.title;
      const date = formatDate(session.last_message_at ?? session.updated_at);
      const active = session.id === state.currentSessionId;

      let entry = this.libraryRows.get(session.id);
      if (entry) {
        if (entry.title !== title) {
          entry.title = title;
          entry.compact.querySelector<HTMLElement>(".library-item-title")!.textContent = title;
          const sidebarTitle = entry.sidebar?.querySelector<HTMLElement>(".library-item-title");
          if (sidebarTitle) sidebarTitle.textContent = title;
        }
        if (entry.date !== date) {
          entry.date = date;
          entry.compact.querySelector<HTMLElement>(".library-item-date")!.textContent = date;
          const sidebarDate = entry.sidebar?.querySelector<HTMLElement>(".library-item-date");
          if (sidebarDate) sidebarDate.textContent = date;
        }
        entry.compact.classList.toggle("active", active);
        entry.sidebar?.classList.toggle("active", active);
      } else {
        entry = {
          compact: this.buildLibraryItem(session, state.currentSessionId),
          sidebar: sidebarList
            ? this.buildLibraryItem(session, state.currentSessionId)
            : null,
          title,
          date,
        };
        this.libraryRows.set(session.id, entry);
      }

      this.placeLibraryRow(this.libraryList, entry.compact, previousCompact);
      previousCompact = entry.compact;
      if (sidebarList) {
        if (!entry.sidebar) {
          entry.sidebar = this.buildLibraryItem(session, state.currentSessionId);
        }
        this.placeLibraryRow(sidebarList, entry.sidebar, previousSidebar);
        previousSidebar = entry.sidebar;
      }
    }

    for (const [id, entry] of [...this.libraryRows]) {
      if (wanted.has(id)) continue;
      entry.compact.remove();
      entry.sidebar?.remove();
      this.libraryRows.delete(id);
    }

    this.libraryHits.replaceChildren();
    if (state.searchHits.length > 0) {
      const heading = el("p", "muted");
      heading.textContent = `${state.searchHits.length} result(s)`;
      this.libraryHits.append(heading);
      for (const hit of state.searchHits) {
        const item = el("button", "library-hit", `hit-${hit.message_id}`);
        item.type = "button";
        item.textContent = `${hit.session_title}: ${hit.snippet}`;
        item.addEventListener("click", () => void this.openSession(hit.session_id));
        this.libraryHits.append(item);
      }
    }
  }

  // --- skills (R25) -------------------------------------------------------

  private enabledSkillOptions(): SkillOption[] {
    return this.skills
      .filter((skill) => skill.enabled)
      .map((skill) => ({ id: skill.id, name: skill.name }));
  }

  private async refreshSkills(): Promise<void> {
    try {
      this.skills = await this.backend.skillsList();
    } catch {
      return;
    }
    this.renderSkillsPanel();
  }

  private setSkillsError(message: string | null): void {
    if (!this.skillsError) return;
    this.skillsError.hidden = message === null;
    this.skillsError.textContent = message ?? "";
  }

  private renderSkillsPanel(): void {
    if (!this.skillsListRoot) return;
    this.skillsListRoot.replaceChildren();
    if (this.skills.length === 0) {
      const empty = el("p", "settings-note");
      empty.textContent = "No skills yet - add one below.";
      this.skillsListRoot.append(empty);
      return;
    }
    for (const skill of this.skills) {
      const row = el("div", "skill-row", `skill-row-${skill.id}`);
      const meta = el("div", "skill-meta");
      const title = el("div", "skill-title");
      const name = el("span", "skill-name");
      name.textContent = skill.name;
      title.append(name);
      if (skill.source === "builtin") {
        const badge = el("span", "skill-badge");
        badge.textContent = "built-in";
        title.append(badge);
      }
      const description = el("span", "skill-description");
      description.textContent = skill.description;
      meta.append(title, description);

      const toggle = el("input", "skill-toggle", `skill-toggle-${skill.id}`);
      toggle.type = "checkbox";
      toggle.checked = skill.enabled;
      toggle.title = skill.enabled ? "Disable this skill" : "Enable this skill";
      toggle.addEventListener("change", () =>
        void this.setSkillEnabled(skill.id, toggle.checked),
      );

      row.append(meta, toggle);
      if (skill.source !== "builtin") {
        const remove = button(`skill-delete-${skill.id}`, "Delete skill", PATHS.close);
        remove.classList.add("ghost-button", "tiny");
        remove.addEventListener("click", () => void this.deleteSkill(skill));
        row.append(remove);
      }
      this.skillsListRoot.append(row);
    }
  }

  /** Shows/hides the skill import panel below the "Add new skill" button. */
  private setSkillImportOpen(open: boolean): void {
    if (!this.skillImportBox || !this.skillImportToggle) return;
    this.skillImportBox.hidden = !open;
    this.skillImportToggle.setAttribute("aria-expanded", String(open));
    this.skillImportToggle.textContent = open ? "Cancel" : "Add new skill";
    if (open) {
      this.skillPasteInput?.focus();
    } else if (this.skillImportBox.contains(document.activeElement)) {
      this.skillImportToggle.focus();
    }
  }

  private async importSkill(
    kind: SkillImportKind,
    value: string,
    clear: () => void,
  ): Promise<void> {
    if (this.skillsImportBusy) return;
    this.skillsImportBusy = true;
    this.setSkillsError(null);
    try {
      await this.backend.skillsImport({ kind, value });
      clear();
      await this.refreshSkills();
      this.setSkillImportOpen(false);
    } catch (err) {
      const message = String(err);
      // Cancelling the native folder picker is a no-op, not an error.
      if (!message.includes("no folder was chosen")) {
        this.setSkillsError(message);
      }
    } finally {
      this.skillsImportBusy = false;
    }
  }

  private async setSkillEnabled(id: string, enabled: boolean): Promise<void> {
    this.setSkillsError(null);
    try {
      await this.backend.skillsSetEnabled(id, enabled);
    } catch (err) {
      this.setSkillsError(String(err));
    }
    await this.refreshSkills();
  }

  private async deleteSkill(skill: Skill): Promise<void> {
    this.setSkillsError(null);
    try {
      await this.backend.skillsDelete(skill.id);
    } catch (err) {
      this.setSkillsError(String(err));
    }
    await this.refreshSkills();
  }

  private sessionTitle(id: string): string | null {
    return this.store.get().sessions.find((session) => session.id === id)?.title ?? null;
  }

  private placeLibraryRow(list: HTMLElement, row: HTMLElement, previous: Node | null): void {
    const expected = previous ? previous.nextSibling : list.firstChild;
    if (expected !== row) list.insertBefore(row, expected);
  }

  private buildLibraryItem(session: Session, currentSessionId: string | null): HTMLElement {
    const item = el("div", "library-item");
    item.dataset.testid = `library-item-${session.id}`;
    if (session.id === currentSessionId) item.classList.add("active");

    const open = el("button", "library-item-open");
    open.type = "button";
    const title = el("span", "library-item-title");
    title.textContent = session.title;
    const date = el("span", "library-item-date");
    date.textContent = formatDate(session.last_message_at ?? session.updated_at);
    open.append(title);
    open.addEventListener("click", () => void this.openSession(session.id));

    const rename = el("button", "ghost-button tiny library-action", `library-rename-${session.id}`);
    rename.type = "button";
    rename.textContent = "✎";
    rename.title = "Rename session";
    rename.addEventListener("click", () => {
      void (async () => {
        const answer = await this.askConfirm({
          title: "Rename session",
          // Read fresh: reused rows hold the session object from build time.
          input: { value: this.sessionTitle(session.id) ?? session.title, placeholder: "Session name" },
          confirmLabel: "Rename",
        });
        if (!answer.confirmed || !answer.value?.trim()) return;
        await this.backend.sessionRename(session.id, answer.value.trim());
        await this.refreshSessions();
      })();
    });

    const remove = el("button", "ghost-button tiny library-action", `library-delete-${session.id}`);
    remove.type = "button";
    remove.textContent = "×";
    remove.title = "Delete session";
    remove.addEventListener("click", () => {
      void (async () => {
        const answer = await this.askConfirm({
          title: "Delete session?",
          message: `"${this.sessionTitle(session.id) ?? session.title}" will be permanently deleted. This cannot be undone.`,
          confirmLabel: "Delete",
        });
        if (!answer.confirmed) return;
        await this.backend.sessionDelete(session.id);
        if (this.store.get().currentSessionId === session.id) {
          this.store.set({ currentSessionId: null, messages: [] });
        }
        await this.refreshSessions();
        await this.openMostRecentSession();
      })();
    });

    item.append(open, rename, remove, date);
    return item;
  }
}

function bufferOr(content: string, buffer: string | undefined): string {
  return buffer ?? content;
}

/** The persisted search marker supersedes the transient live card. The marker
 * sits just before the assistant row; the caller clears the live card in the
 * same store update, so two search pills never render together. */
export function liveSearchSuperseded(
  live: { messageId: string; query: string } | null,
  messages: Message[],
): boolean {
  if (!live) return false;
  const assistantIndex = messages.findIndex((message) => message.id === live.messageId);
  if (assistantIndex < 0) {
    return messages.some(
      (message) => message.kind === "search_marker" && message.content === live.query,
    );
  }
  const start = Math.max(0, assistantIndex - 3);
  return messages
    .slice(start, assistantIndex)
    .some((message) => message.kind === "search_marker" && message.content === live.query);
}

export function createApp(root: HTMLElement, backend: Backend): App {
  return new App(root, backend);
}
