import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import { Marked } from "marked";

/** Rendered code pane option set. `highlight: false` is the streaming path:
 * re-highlighting a growing block every tick is quadratic, so the pane renders
 * escaped plain text until the final render picks up the colors. */
export interface RenderOptions {
  highlight?: boolean;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Auto-detection is a full grammar scan: measured at 69 ms for 4 KB and 251 ms
 * for 16 KB, right as a reply finishes. Keep it for small unlabeled snippets
 * only, and never scan the whole common grammar set. */
const AUTO_DETECT_MAX_CHARS = 2000;
/** Above this, even an explicit language renders as plain text; the pane keeps
 * its label, and a 48 KB highlight would otherwise block the UI for ~80 ms. */
const MAX_HIGHLIGHT_CHARS = 32 * 1024;
const AUTO_LANGUAGES = [
  "javascript",
  "typescript",
  "python",
  "rust",
  "json",
  "bash",
  "html",
  "css",
  "sql",
  "go",
  "java",
  "cpp",
  "csharp",
  "yaml",
  "markdown",
];

/** A CLI-like pane: dots, language flair, body. Static markup only. */
function codeBlockHtml(text: string, lang: string | undefined, highlight: boolean): string {
  const requested = (lang ?? "").split(/\s+/)[0].toLowerCase();
  const known = requested ? hljs.getLanguage(requested) : undefined;
  // Unknown languages still label the fence. The label is model-derived, so
  // only a short identifier is allowed through before it is escaped.
  const label = /^[a-z0-9+#._-]{1,32}$/.test(requested) ? requested : "text";
  const code =
    !highlight || text.length > MAX_HIGHLIGHT_CHARS
      ? escapeHtml(text)
      : known
        ? hljs.highlight(text, { language: requested }).value
        : !requested && text.length <= AUTO_DETECT_MAX_CHARS
          ? hljs.highlightAuto(text, AUTO_LANGUAGES).value
          : escapeHtml(text);
  const safeLabel = escapeHtml(label);
  return (
    `<div class="code-block" data-lang="${safeLabel}">` +
    `<div class="code-head"><span class="code-dots" aria-hidden="true"><i></i><i></i><i></i></span>` +
    `<span class="code-meta"><span class="code-lang">${safeLabel}</span>` +
    `<button class="code-copy" type="button">Copy</button></span></div>` +
    `<pre><code class="hljs">${code}</code></pre></div>`
  );
}

function buildMarked(highlight: boolean): Marked {
  const marked = new Marked({
    gfm: true,
    breaks: true,
  });

  marked.use({
    renderer: {
      code({ text, lang }) {
        return codeBlockHtml(text, lang, highlight);
      },
      link({ href, title, tokens }) {
        const text = this.parser.parseInline(tokens);
        const safeTitle = title ? ` title="${escapeHtml(title)}"` : "";
        return `<a href="${escapeHtml(href)}"${safeTitle} target="_blank" rel="noopener noreferrer">${text}</a>`;
      },
    },
  });

  return marked;
}

const markedHighlight = buildMarked(true);
const markedPlain = buildMarked(false);

/** Render cache for highlighted output: message content rarely changes, and a
 * rebuilt chat re-renders the same markdown. Bounded by entry count AND total
 * characters, keyed by the content string itself (no copies). The streaming
 * (plain) path deliberately does NOT use this cache: its monotonically growing
 * partials would evict every stable entry, so it gets a one-slot memo instead. */
const CACHE_LIMIT = 256;
const CACHE_CHAR_BUDGET = 6 * 1024 * 1024;
const MAX_CACHED_CONTENT = 256 * 1024;
const renderCache = new Map<string, string>();
let cachedChars = 0;
let plainKey: string | null = null;
let plainHtml = "";

function evictOver(limit: number, budget: number): void {
  while (renderCache.size > limit || cachedChars > budget) {
    const oldest = renderCache.keys().next().value;
    if (oldest === undefined) break;
    cachedChars -= oldest.length + (renderCache.get(oldest)?.length ?? 0);
    renderCache.delete(oldest);
  }
}

function renderWith(markdown: string, highlight: boolean): string {
  const engine = highlight ? markedHighlight : markedPlain;
  const raw = engine.parse(markdown, { async: false }) as string;
  const clean = DOMPurify.sanitize(raw, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ["target", "rel"],
  });
  return wrapTables(clean);
}

/** Tables scroll horizontally inside the bubble instead of compressing their
 * columns (a squeezed column wraps every few characters and balloons the row
 * height) or stretching the bubble and the page. Runs on already-sanitized
 * HTML only; the marker check keeps table-free renders allocation-free. */
function wrapTables(html: string): string {
  if (!html.includes("<table")) return html;
  const template = document.createElement("template");
  template.innerHTML = html;
  for (const table of template.content.querySelectorAll("table")) {
    const wrapper = document.createElement("div");
    wrapper.className = "table-scroll";
    table.replaceWith(wrapper);
    wrapper.append(table);
  }
  return template.innerHTML;
}

/** Renders assistant markdown to sanitized HTML. This is the ONLY module allowed
 * to produce HTML strings (the one sanctioned HTML sink; DOMPurify only). */
export function renderMarkdown(markdown: string, options: RenderOptions = {}): string {
  if (options.highlight === false) {
    if (plainKey === markdown) return plainHtml;
    const html = renderWith(markdown, false);
    plainKey = markdown;
    plainHtml = html;
    return html;
  }

  const cached = renderCache.get(markdown);
  if (cached !== undefined) {
    // LRU touch: evict the least recently used entry, not the oldest inserted.
    renderCache.delete(markdown);
    renderCache.set(markdown, cached);
    return cached;
  }

  const html = renderWith(markdown, true);
  if (markdown.length <= MAX_CACHED_CONTENT) {
    renderCache.set(markdown, html);
    cachedChars += markdown.length + html.length;
    evictOver(CACHE_LIMIT, CACHE_CHAR_BUDGET);
  }
  return html;
}

/** Skips redundant HTML writes (streaming thinking repaints would otherwise
 * rewrite the same markup every tick) while preserving in-DOM text selection. */
const appliedHtml = new WeakMap<HTMLElement, string>();

/** Sanctioned HTML sink: views set rendered markdown through this helper. */
export function applyMarkdown(
  element: HTMLElement,
  markdown: string,
  options: RenderOptions = {},
): void {
  const html = renderMarkdown(markdown, options);
  if (appliedHtml.get(element) === html) return;
  appliedHtml.set(element, html);
  element.innerHTML = html;
}
