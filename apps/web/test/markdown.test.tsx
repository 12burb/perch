import { describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { hasMarkup, MessageText } from "../src/chat/said.tsx";
import { type MarkdownPlace, renderMarkdown } from "../src/code/markdown.tsx";
import { fire, mount } from "./mini-dom.ts";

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

  /** The file as the editor shows it: a file of a project that can open the others. */
  const at = (path: string, source: string, place: MarkdownPlace = {}) =>
    renderToStaticMarkup(renderMarkdown(source, { path, onOpenPath: () => {}, ...place }));

  test("a path is a file of the project, from the directory of the file that names it", async () => {
    const page = at(
      "docs/guide/start.md",
      "[a](./next.md) [b](../api.md) [c](more/x.md#top) [d](/README.md) [e](<./my file.md>) [f](a\\_b.md) [g](%C3%A9.md)",
    );
    const files = [...page.matchAll(/href="\?file=([^"]+)"/g)].map((one) =>
      decodeURIComponent(one[1] ?? ""),
    );
    expect(files).toEqual([
      "docs/guide/next.md",
      "docs/api.md",
      "docs/guide/more/x.md",
      "README.md",
      "docs/guide/my file.md",
      "docs/guide/a_b.md",
      "docs/guide/é.md",
    ]);
    // Nothing else is an address: each of these opens in the editor, and the app stays where it is.
    expect(page.match(/href=/g)).toHaveLength(files.length);

    const opened: unknown[] = [];
    let kept = 0;
    const live = await mount(
      renderMarkdown("[CONTRIBUTING](./CONTRIBUTING.md) [there](src/app.ts#L42)", {
        path: "README.md",
        onOpenPath: (...where) => opened.push(where),
      }),
    );
    const preventDefault = () => {
      kept += 1;
    };
    for (const link of live.all("a")) await fire(link, "onClick", { preventDefault });
    expect(opened).toEqual([
      ["CONTRIBUTING.md", undefined],
      ["src/app.ts", 42],
    ]);
    expect(kept).toBe(2);
    // With a key held it is the browser's: the same file, in a tab of its own.
    await fire(live.all("a")[0], "onClick", { preventDefault, ctrlKey: true });
    expect(opened).toHaveLength(2);
    expect(kept).toBe(2);
    await live.unmount();
  });

  test("a path that leaves the project, and any address that is not the web's, is only words", () => {
    const page = at(
      "docs/a.md",
      "[out](../../etc/passwd) [root](/) [here](./) [js](javascript:alert(1)) [data](data:text/html,x) [app](vscode://x) [odd](https:next.md)",
    );
    expect(page).not.toContain("href=");
    expect(page).toContain("out");
    // And so is every path where nobody says which file this is.
    expect(html("[a](./next.md) [b](/etc/passwd)")).not.toContain("href=");
  });

  test("another site opens beside Perch, also when its address leaves the scheme out", () => {
    const page = at(
      "README.md",
      "[a](//other.example/x) [b](HTTPS://other.example) [c](mailto:a@b.c)",
    );
    expect(page).toContain(
      '<a href="//other.example/x" rel="noreferrer noopener" target="_blank">a</a>',
    );
    expect(page).toContain(
      '<a href="HTTPS://other.example" rel="noreferrer noopener" target="_blank"',
    );
    expect(page).toContain('<a href="mailto:a@b.c" rel="noreferrer noopener">c</a>');
  });

  test("a link by its label goes where the label says, wherever that is written", () => {
    const page = at(
      "README.md",
      "[docs][1], [the Guide][] and [guide], not [ ] a[0] or [this][nope]\n\n[1]: https://docs.example 'Docs'\n[1]: https://second.example\n[The  guide]: <./docs/my guide.md>\n[guide]: docs/guide.md\n",
    );
    expect(page).toContain('href="https://docs.example"');
    expect(page).not.toContain("second.example");
    expect(page).toContain('href="?file=docs%2Fmy%20guide.md"');
    expect(page).toContain('href="?file=docs%2Fguide.md"');
    // Brackets that lead nowhere are brackets.
    expect(page.replace(/<[^>]+>/g, "")).toContain("not [ ] a[0] or [this][nope]");
    expect(page).not.toContain("[1]:");
  });

  test("a named or numbered character is the character, in words and in addresses", () => {
    const page = at(
      "README.md",
      "Q&amp;A &copy; &#8594; &#x41; &nosuch; `&amp;` [x](https://e.example/?a=1&amp;b=2)",
    );
    expect(page.replace(/<[^>]+>/g, "")).toContain("Q&amp;A © → A &amp;nosuch; &amp;amp;");
    expect(page).toContain('href="https://e.example/?a=1&amp;b=2"');
    // One that only spells out a scheme is still that scheme.
    expect(at("README.md", "[x](java&#115;cript:alert(1))")).not.toContain("href=");
    expect(at("README.md", "&#0; &#xD800; &#1114112;")).toContain("\ufffd \ufffd \ufffd");
  });

  test("a picture of the project is drawn by the editor, and one of the web is itself", () => {
    const image = (path: string, alt: string) => <i>{`${path}|${alt}`}</i>;
    const page = at(
      "docs/a.md",
      "![The *big* logo &amp; name](./img/logo.png) ![r][l] ![w](https://i.example/x.svg) ![d](data:image/png;base64,x)\n\n[l]: ../r.png",
      { image },
    );
    expect(page).toContain("<i>docs/img/logo.png|The big logo &amp; name</i>");
    expect(page).toContain("<i>r.png|r</i>");
    expect(page).toContain('src="https://i.example/x.svg"');
    expect(page.match(/<img/g)).toHaveLength(1);
  });

  test("a link to a heading finds it, by the name GitHub gives it", () => {
    const page = at(
      "README.md",
      "[go](#how-it-works) [again](#Setup-1)\n\n## How it works?\n\n# Setup\n\n# Setup\n",
    );
    expect(page).toContain('href="#md-how-it-works"');
    expect(page).toContain('<h2 id="md-how-it-works">');
    expect(page).toContain('href="#md-setup-1"');
    expect(page).toContain('<h1 id="md-setup-1">');
    // Vowel signs belong to the word in the scripts that write them.
    expect(at("README.md", "# हिन्दी शीर्षक")).toContain('id="md-हिन्दी-शीर्षक"');
  });

  test("a numbered list shows the numbers it is written with", () => {
    // Steps with a block of code between them are lists of their own, each from its own number.
    const page = html("1. one\n\n```\nx\n```\n\n2. two\n3. three\n\ntext\n\n7) seven");
    expect(page.match(/<ol[^>]*>/g)).toEqual(["<ol>", '<ol start="2">', '<ol start="7">']);
  });

  test("an empty cell of a table keeps the others in their columns", () => {
    const cells = (source: string) =>
      [...html(source).matchAll(/<t([hd])>(.*?)<\/t\1>/g)].map((one) => one[2]);
    expect(cells("| | a | b |\n|---|---|---|\n| x |  | yes |\n| y | no | |")).toEqual([
      "",
      "a",
      "b",
      "x",
      "",
      "yes",
      "y",
      "no",
      "",
    ]);
    expect(cells("a | b\n---|---\n1 | 2")).toEqual(["a", "b", "1", "2"]);
  });

  test("a file with Windows line endings is the same page", () => {
    const source = "# One\n\ntext\n\n- a\n- b\n\n```\nx\ny\n```\n";
    expect(at("a.md", source.replaceAll("\n", "\r\n"))).toBe(at("a.md", source));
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
