import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/markdown";

describe("markdown renderer", () => {
  it("renders basic markdown", () => {
    const html = renderMarkdown("**bold** and *italic*");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<em>italic</em>");
  });

  it("renders fenced code blocks", () => {
    const html = renderMarkdown("```ts\nconst x = 1;\n```");
    expect(html).toContain("code-block");
    expect(html).toContain("hljs");
    expect(html).toContain("const");
  });

  it("strips script tags", () => {
    const html = renderMarkdown('<script>alert("pwned")</script>hello');
    expect(html).not.toContain("<script");
    expect(html).toContain("hello");
  });

  it("strips event handler attributes", () => {
    const html = renderMarkdown('<img src="x" onerror="alert(1)">');
    expect(html).not.toContain("onerror");
  });

  it("strips javascript: links", () => {
    const html = renderMarkdown("[click](javascript:alert(1))");
    expect(html).not.toContain("javascript:");
  });

  it("keeps safe links", () => {
    const html = renderMarkdown("[docs](https://example.com)");
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain("noopener");
  });

  it("labels code blocks with the requested language", () => {
    const html = renderMarkdown("```ts\nlet a = 1;\n```");
    expect(html).toContain('class="code-lang">ts');
  });

  it("keeps an unregistered language label but renders it as plain text", () => {
    const html = renderMarkdown("```zig\nconst x = 1;\n```");
    expect(html).toContain('data-lang="zig"');
    expect(html).toContain('class="code-lang">zig');
    expect(html).not.toContain("hljs-keyword");
  });

  it("auto-detects small unlabeled blocks", () => {
    const html = renderMarkdown("```\nconst x = 1;\n```");
    expect(html).toContain("hljs-keyword");
  });

  it("does not grammar-scan large unlabeled blocks", () => {
    const code = Array.from({ length: 240 }, (_, index) => `const value${index} = ${index};`).join(
      "\n",
    );
    const html = renderMarkdown("```\n" + code + "\n```");
    expect(html).toContain("value239");
    expect(html).not.toContain("hljs-keyword");
  });

  it("escapes a hostile language label", () => {
    const html = renderMarkdown('```"><img src=x onerror=alert(1)>\ncode\n```');
    expect(html).not.toContain("<img");
    expect(html).not.toContain("onerror");
    expect(html).toContain('data-lang="text"');
  });

  it("renders a copy control in the code pane header", () => {
    const html = renderMarkdown("```bash\necho hi\n```");
    expect(html).toContain('class="code-copy"');
    expect(html).toContain(">Copy</button>");
  });

  it("can render code blocks without highlight spans for the streaming path", () => {
    const html = renderMarkdown("```ts\nconst x = 1;\n```", { highlight: false });
    expect(html).toContain('data-lang="ts"');
    expect(html).toContain("const x = 1");
    expect(html).not.toContain("hljs-keyword");
  });

  it("renders lists and headings", () => {
    expect(renderMarkdown("- one\n- two")).toContain("<ul>");
    expect(renderMarkdown("# Title")).toContain("<h1");
    expect(renderMarkdown("> quoted")).toContain("<blockquote>");
  });

  it("wraps tables in a horizontal scroll container", () => {
    const html = renderMarkdown("| A | B |\n| --- | --- |\n| one | two |");
    expect(html).toContain('class="table-scroll"');
    expect(html.indexOf('class="table-scroll"')).toBeLessThan(html.indexOf("<table"));
    expect(html).toContain("<td>one</td>");
  });

  it("keeps cells sanitized when the table wrapper runs", () => {
    const html = renderMarkdown("| A |\n| --- |\n| <img src=x onerror=alert(1)> |");
    expect(html).toContain('class="table-scroll"');
    expect(html).not.toContain("onerror");
  });
});
