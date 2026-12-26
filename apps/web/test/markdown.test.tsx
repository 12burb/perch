import { describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { hasMarkup, MessageText } from "../src/chat/said.tsx";
import { renderMarkdown } from "../src/code/markdown.tsx";
import { mount } from "./mini-dom.ts";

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

describe("what somebody says in a chat", () => {
  const home = { workspaceSlug: "nest", projectId: "p-1" };
  /** A message once the parser is there: it is a chunk of its own, loaded by the first that needs it. */
  const drawn = async (text: string) => {
    const page = await mount(<MessageText text={text} home={home} />);
    for (let i = 0; i < 100 && !page.all("div").length; i += 1) await act(() => Bun.sleep(5));
    const shown = renderToStaticMarkup(<MessageText text={text} home={home} />);
    await page.unmount();
    return shown;
  };

  test("is drawn as they wrote it: marks, lists, line breaks and mentions", async () => {
    const page = await drawn("**Done**, <@robin>:\n\n- one\n- two\n\nsee `<@robin>`");
    expect(page).toContain("<strong>Done</strong>");
    expect(page).toContain("@robin</span>");
    expect(page).toContain("<li>");
    // In a code span it is the characters, not a person.
    expect(page).toContain("<code>&lt;@robin&gt;</code>");
    expect(page).not.toContain("**");
    // A plain sentence needs no parser, and a line break in it is still one.
    expect(hasMarkup("two lines\nof words, and <@robin>")).toBe(false);
    expect(hasMarkup("2. second")).toBe(true);
    expect(await drawn("2. second")).toContain('<ol start="2">');
    // Loud, and not part of the page's outline.
    expect(await drawn("# Release")).not.toContain("<h1");
  });

  test("links to the web, to mail and into this Perch, and nowhere else", async () => {
    const page = await drawn(
      "https://example.com/a [mail](mailto:a@b.example) [in](/nest/home/c) [x](javascript:alert(1)) [y](//evil.example) [z](/\\evil.example) [f](file:///etc/passwd)",
    );
    const hrefs = [...page.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
    expect(hrefs).toEqual(["https://example.com/a", "mailto:a@b.example", "/nest/home/c"]);
    expect(page).toContain('rel="noreferrer noopener" target="_blank">https://example.com/a</a>');
    expect(await drawn("<img src=x onerror=alert(1)>")).not.toContain("<img");
    // A picture somewhere else is a link to it: drawn, it would report who has read the message.
    const picture = await drawn("![a cat](https://pixel.example/c.png)");
    expect(picture).not.toContain("<img");
    expect(picture).toContain('href="https://pixel.example/c.png"');
  });

  test("leads where the address says, on any host and with everything that is in it", async () => {
    const leadsTo = async (text: string) =>
      [...(await drawn(text)).matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
    // A machine on somebody's own network has no dot in its name.
    expect(await leadsTo("up at http://localhost:3000 and (http://nas:8080/films).")).toEqual([
      "http://localhost:3000",
      "http://nas:8080/films",
    ]);
    expect(await leadsTo("https://example.com?x=1, https://example.com#frag")).toEqual([
      "https://example.com?x=1",
      "https://example.com#frag",
    ]);
    expect(await leadsTo("https://en.example/wiki/Bun_(food) **https://a.example/b**")).toEqual([
      "https://en.example/wiki/Bun_(food)",
      "https://a.example/b",
    ]);
    expect(await leadsTo("[https://a.example/x](https://b.example/y)")).toEqual([
      "https://b.example/y",
    ]);
    expect(await leadsTo("`http://localhost:3000`, see://x and xhttp://y")).toEqual([]);
  });

  test("keeps every character that turned out not to be a mark", async () => {
    const words = async (text: string) => (await drawn(text)).replace(/<[^>]*>/g, "");
    for (const text of ["[WIP] fix this", "arr[0] = arr[1][2]", "![no picture] here", "[a]: b"]) {
      expect(await words(text)).toBe(text);
    }
    // A link whose address is given further down is still one, and its address stays to be read.
    const referred = await drawn("see [the notes][1]\n\n[1]: https://example.com/notes");
    expect(referred).toContain('target="_blank">the notes</a>');
    expect(await words("see [the notes][1]\n\n[1]: https://example.com/notes")).toContain(
      "[1]: https://example.com/notes",
    );
  });

  test("is drawn however deep it goes", async () => {
    for (const text of [
      `${">".repeat(5_000)}deep`,
      `${"*_".repeat(5_000)}deep${"_*".repeat(5_000)}`,
    ]) {
      expect(await drawn(text)).toContain("deep");
    }
  });

  test("a code block that names a file opens it in the IDE", async () => {
    const named = await drawn("```ts src/app.ts\nconst a = 1;\n```");
    expect(named).toContain("<code>const a = 1;</code>");
    expect(named).toContain('href="/nest/code/p-1?file=src%2Fapp.ts"');
    expect(named).toContain("Open in IDE");
    // One that names none has nothing to open.
    expect(await drawn("```ts\nconst a = 1;\n```")).not.toContain("Open in IDE");
  });
});
