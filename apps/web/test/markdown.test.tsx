import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { renderMarkdown } from "../src/code/markdown.tsx";

/** The Markdown preview says everything the file says, and runs nothing it says. */

const html = (source: string) => renderToStaticMarkup(renderMarkdown(source));

describe("the Markdown preview", () => {
  test("an address written out in the text is shown, as a link", () => {
    const page = html("See https://example.com/@docs, www.example.com or me@example.com.");
    expect(page).toContain('href="https://example.com/@docs"');
    expect(page).toContain(">https://example.com/@docs</a>");
    expect(page).toContain('href="http://www.example.com"');
    expect(page).toContain('href="mailto:me@example.com"');
  });

  test("a code block inside a list or a quote keeps all of its lines", () => {
    expect(html("1. Install:\n\n   ```sh\n   bun install\n\n   bun run dev\n   ```")).toContain(
      "<code>bun install\n\nbun run dev</code>",
    );
    expect(html("> ```\n> a\n> b\n> ```")).toContain("<code>a\nb</code>");
    expect(html("    one\n    two")).toContain("<code>one\ntwo</code>");
  });

  test("a link goes where it says, also when its words are an address", () => {
    const page = html("[https://shown.example](https://target.example)");
    expect(page).toContain('href="https://target.example"');
    expect(page).toContain(">https://shown.example</a>");
    expect(page).not.toContain(">https://target.example");
  });

  test("an escaped character is the character", () => {
    expect(html("2 \\* 3")).toContain("2 * 3");
  });

  test("nothing in a file can script the app", () => {
    const page = html(
      "[x](javascript:alert(1)) <javascript:alert(1)>\n\n<img src=x onerror=alert(1)>",
    );
    expect(page).not.toContain("href=");
    expect(page).not.toContain("<img");
  });
});
