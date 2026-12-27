import { describe, expect, test } from "bun:test";
import { CLIENT_MESSAGE, HOST_MESSAGE, INSPECTOR_CLIENT, inspectorClient } from "../src/client.ts";

/**
 * Task 2.16 (spec §5.6): the injected client. It is serialized rather than bundled, so what a test
 * can hold it to is that the serialization really produced a callable script, that the nonce and
 * the pane's origin are in it, and that it stays inside §5.6's size.
 */

describe("the injected client", () => {
  test("is one self-contained call, under the 15 KB §5.6 allows", () => {
    const source = inspectorClient("nonce-1", "https://perch.example");
    expect(source.startsWith("(function")).toBe(true);
    expect(source.trimEnd().endsWith(");")).toBe(true);
    expect(source.length).toBeLessThan(15 * 1024);
    // It talks to one origin, signed with one nonce, and names both protocols.
    expect(source).toContain("nonce-1");
    expect(source).toContain("https://perch.example");
    expect(source).toContain(CLIENT_MESSAGE);
    expect(source).toContain(HOST_MESSAGE);
    // Nothing outside itself: no import survived into the script.
    expect(source).not.toContain("import ");
    expect(source).not.toContain("require(");
  });

  test("neither value can break out of the call", () => {
    const source = inspectorClient('x");alert(1);("', "javascript:alert(1)");
    expect(source).not.toContain("alert(1)");
    expect(INSPECTOR_CLIENT).toContain("{{nonce}}");
  });

  test("it parses as a script", () => {
    // Compiling it is the only honest proof that the serialization produced valid JavaScript.
    expect(() => new Function(inspectorClient("n", "https://p.test"))).not.toThrow();
  });
});

/** Just enough of a page for the client to run in: elements, the listeners, and what it posts. */
class Element {
  parentElement: Element | null = null;
  readonly childNodes: (Element | { nodeType: 3; text: string })[] = [];
  readonly nodeType = 1;
  private readonly said = new Map<string, string>();
  readonly style: Record<string, string> = {};
  shown = 0;
  id = "";
  constructor(readonly tagName: string) {}
  get children() {
    return this.childNodes.filter((one) => one instanceof Element);
  }
  get attributes() {
    return [...this.said].map(([name, value]) => ({ name, value }));
  }
  get classList() {
    return (this.said.get("class") ?? "").split(" ").filter(Boolean);
  }
  get textContent(): string {
    return this.childNodes
      .map((one) => (one instanceof Element ? one.textContent : one.text))
      .join("");
  }
  set textContent(text: string) {
    this.childNodes.splice(0, this.childNodes.length, { nodeType: 3, text });
  }
  append(...nodes: (Element | string)[]): this {
    for (const one of nodes) {
      if (typeof one === "string") this.childNodes.push({ nodeType: 3, text: one });
      else {
        one.parentElement = this;
        this.childNodes.push(one);
      }
    }
    return this;
  }
  getAttribute = (name: string) => this.said.get(name) ?? null;
  hasAttribute = (name: string) => this.said.has(name);
  setAttribute = (name: string, value: string) => void this.said.set(name, value);
  getBoundingClientRect = () => ({ top: 0, left: 0, width: 10, height: 10 });
  scrollIntoView = () => {
    this.shown += 1;
  };
}

/** What a page asks with, and how each address answers: a status, or nothing at all. */
class Request404 {
  status = 0;
  url = "";
  readonly heard: [string, () => void][] = [];
  addEventListener(type: string, run: () => void) {
    this.heard.push([type, run]);
  }
  open(_method: string, url: string) {
    this.url = url;
  }
  send() {
    this.status = Number(/\d+$/.exec(this.url)?.[0] ?? 0);
    const type = this.status ? "load" : "error";
    for (const [on, run] of this.heard) if (on === type) run();
  }
}

type Sent = { type: string; [key: string]: unknown };

function page(...content: Element[]) {
  const sent: Sent[] = [];
  const heard = new Map<string, ((event: unknown) => void)[]>();
  const capturing = new Set<string>();
  const body = new Element("BODY").append(...content);
  class Xhr extends Request404 {}
  // Its own `open`, so that what the client puts there is gone with the page.
  Xhr.prototype.open = Request404.prototype.open;
  const win = {
    document: {
      body,
      documentElement: { style: { cursor: "" } },
      createElement: (tag: string) => new Element(tag.toUpperCase()),
    },
    parent: {
      postMessage: (message: Sent, origin: string) => {
        expect(origin).toBe("https://perch.test");
        expect(message).toMatchObject({ source: CLIENT_MESSAGE, nonce: "n" });
        sent.push(message);
      },
    },
    console: { log() {}, warn() {}, error() {} } as Record<string, (...args: unknown[]) => void>,
    fetch: async (url: string) => {
      if (url === "/off") throw new DOMException("gone", "AbortError");
      if (url === "/opaque") return { ok: false, status: 0, type: "opaque" };
      const status = Number(/\d+$/.exec(url)?.[0]);
      return { ok: status < 300, status, type: "basic" };
    },
    XMLHttpRequest: Xhr,
    addEventListener(type: string, run: (event: unknown) => void, capture?: boolean) {
      heard.set(type, [...(heard.get(type) ?? []), run]);
      if (capture) capturing.add(type);
    },
  };
  new Function("globalThis", inspectorClient("n", "https://perch.test"))(win);
  const emit = (type: string, event: unknown) => {
    for (const run of heard.get(type) ?? []) run(event);
  };
  const last = (type: string) => sent.filter((one) => one.type === type).at(-1);
  return {
    win,
    body,
    sent,
    capturing,
    emit,
    last,
    tell: (message: Record<string, unknown>) =>
      emit("message", {
        origin: "https://perch.test",
        data: { source: HOST_MESSAGE, nonce: "n", ...message },
      }),
    click: (target: Element) =>
      emit("click", { target, preventDefault() {}, stopPropagation() {} }),
    strip: () =>
      sent
        .filter((one) => one.type === "console" || one.type === "request")
        .map((one) => one.line ?? one.request) as Record<string, unknown>[],
  };
}

describe("the client in a page", () => {
  test("a pick carries the text as it stands, when it is one piece of text", () => {
    const long = `  ${"words ".repeat(40)}`;
    const plain = new Element("P").append(long);
    // What React's server renders of `Hello {name}`: two pieces, each of them React's own.
    const pieces = new Element("P").append("Hello ", "Bob");
    const mixed = new Element("P").append("see ", new Element("A").append("this"));
    const it = page(plain, pieces, mixed, new Element("IMG"));
    it.tell({ type: "enable" });
    it.click(plain);
    expect(it.last("select")?.selection).toMatchObject({ editable: long });
    expect(it.last("select")?.selection).toMatchObject({ text: long.trim().slice(0, 120) });
    for (const one of it.body.children.slice(1, 4)) {
      it.click(one);
      expect(it.last("select")?.selection).toMatchObject({ editable: null });
    }
  });

  test("a tweak changes the page and says nothing back", () => {
    const button = new Element("BUTTON").append("Subscribe");
    const it = page(button);
    const before = it.sent.length;
    it.tell({ type: "tweak", path: [0], text: "Subscribe ", className: "p-2 " });
    expect(button.textContent).toBe("Subscribe ");
    expect(button.getAttribute("class")).toBe("p-2 ");
    expect(it.sent).toHaveLength(before);
  });

  test("the pane can ask what stands at a place, without anything moving", () => {
    const button = new Element("BUTTON").append("Go");
    const it = page(button);
    button.setAttribute("data-perch-src", "a.tsx:3:4");
    it.tell({ type: "now", path: [0] });
    expect(it.last("now")?.selection).toMatchObject({ tag: "button", source: "a.tsx:3:4" });
    expect(button.shown).toBe(0);
    it.tell({ type: "now", path: [7] });
    expect(it.last("now")?.selection).toBeNull();
  });

  test("a row of the tree is an element to select, and Perch's own are not in it", () => {
    const button = new Element("BUTTON").append("Go");
    const it = page(new Element("MAIN").append(new Element("H1"), button));
    // The box and its label are in the page by now, and neither is the page's.
    expect(it.body.children).toHaveLength(3);
    it.tell({ type: "tree" });
    expect(it.last("tree")?.tree).toMatchObject({ children: [{ tag: "main" }] });
    it.tell({ type: "select", path: [0, 1] });
    expect(it.last("select")?.selection).toMatchObject({ tag: "button", path: [0, 1] });
    expect(button.shown).toBe(1);
    const before = it.sent.length;
    it.tell({ type: "select", path: [0, 9] });
    expect(it.sent).toHaveLength(before);
  });

  test("the shortcut in the page asks the pane, which decides", () => {
    const it = page();
    const press = { metaKey: false, ctrlKey: true, shiftKey: true, key: "C", preventDefault() {} };
    it.emit("keydown", press);
    expect(it.last("toggle")).toBeDefined();
    expect(it.win.document.documentElement.style.cursor).toBe("");
    it.tell({ type: "enable" });
    expect(it.win.document.documentElement.style.cursor).toBe("crosshair");
  });

  test("an error in the console says what it was", () => {
    const it = page();
    const { error } = it.win.console;
    error?.(new Error("cannot read x of undefined"), { a: 1, why: new TypeError("no y") });
    const bare = new Error("no stack to speak of");
    bare.stack = "render@app.js:1:2";
    error?.(bare, undefined);
    it.emit("unhandledrejection", { reason: { code: 7 } });
    it.emit("error", { message: "Uncaught Error: loud", target: it.win });
    const texts = it.strip().map((one) => one.text as string);
    expect(texts[0]).toStartWith("Error: cannot read x of undefined\n");
    expect(texts[0]).toEndWith('{"a":1,"why":"TypeError: no y"}');
    expect(texts[1]).toBe("Error: no stack to speak of\nrender@app.js:1:2 undefined");
    expect(texts.slice(2)).toEqual(['{"code":7}', "Uncaught Error: loud"]);
  });

  test("every request that came to nothing is in the strip, however it was asked for", async () => {
    const it = page();
    await it.win.fetch("/fetch-404");
    await it.win.fetch("/fetch-200");
    await it.win.fetch("/opaque");
    await expect(it.win.fetch("/off")).rejects.toThrow("gone");
    const xhr = new it.win.XMLHttpRequest();
    for (const url of ["/xhr-404", "/xhr-200", "/xhr-503", "/xhr-refused"]) {
      xhr.open("POST", url);
      xhr.send();
    }
    // Only heard on the way down: an element's own error goes no further than the element.
    expect(it.capturing.has("error")).toBe(true);
    it.emit("error", { target: { tagName: "IMG", currentSrc: "", src: "https://x.test/a.png" } });
    it.emit("error", { target: { tagName: "LINK", href: "https://x.test/a.css" } });
    expect(it.strip().map((one) => `${one.method} ${one.url} ${one.status}`)).toEqual([
      "GET /fetch-404 404",
      "POST /xhr-404 404",
      "POST /xhr-503 503",
      "POST /xhr-refused 0",
      "GET https://x.test/a.png 0",
      "GET https://x.test/a.css 0",
    ]);
  });
});
