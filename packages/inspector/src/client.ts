/**
 * The injected inspector (spec §5.6; task 2.16). It runs inside the previewed page, so it is one
 * self-contained function with no imports: `INSPECTOR_CLIENT` is that function's own source, which
 * is what the preview proxy inserts before `</head>`.
 *
 * Everything it learns goes to the Preview tab by `postMessage`, addressed to one origin and signed
 * with the nonce the proxy minted for this page — so a page that is not Perch's preview pane cannot
 * talk to the pane, and the pane ignores anything that is not this page (AGENTS.md §1.6's spirit:
 * the injected script is the only thing in the preview that Perch put there, and it says so).
 */

/** What the page sends the pane, and what the pane sends back. */
export const CLIENT_MESSAGE = "perch-inspector";
export const HOST_MESSAGE = "perch-inspector-host";

export type ElementNode = {
  /** A path of child indexes from <body>, which is how the pane asks for a node again. */
  path: number[];
  tag: string;
  id: string;
  classes: string[];
  text: string;
  children: ElementNode[];
};

export type Selection = {
  path: number[];
  tag: string;
  id: string;
  classes: string[];
  /** What it reads, tidied and cut short: a description, never what goes back into the file. */
  text: string;
  /** Its text as it stands, when it is one piece of text and nothing else; null when it is not. */
  editable: string | null;
  /** `data-perch-src`, when the dev plugin put one there. */
  source: string | null;
  attributes: { name: string; value: string }[];
  box: { width: number; height: number; top: number; left: number };
  /** The tag names from <body> down to this element: §5.6's component chain, as the DOM has it. */
  chain: string[];
};

export type ConsoleLine = { level: "log" | "warn" | "error"; text: string; at: number };
export type FailedRequest = { url: string; status: number; method: string; at: number };

export type ClientMessage =
  | { source: typeof CLIENT_MESSAGE; nonce: string; type: "ready" }
  /** ⌘⇧C pressed in the page. The pane decides, so that its button and the page never disagree. */
  | { source: typeof CLIENT_MESSAGE; nonce: string; type: "toggle" }
  | { source: typeof CLIENT_MESSAGE; nonce: string; type: "tree"; tree: ElementNode }
  | { source: typeof CLIENT_MESSAGE; nonce: string; type: "select"; selection: Selection }
  /** The answer to `now`: null when nothing stands there any more. */
  | { source: typeof CLIENT_MESSAGE; nonce: string; type: "now"; selection: Selection | null }
  | { source: typeof CLIENT_MESSAGE; nonce: string; type: "console"; line: ConsoleLine }
  | { source: typeof CLIENT_MESSAGE; nonce: string; type: "request"; request: FailedRequest };

export type HostMessage =
  | { source: typeof HOST_MESSAGE; nonce: string; type: "enable" }
  | { source: typeof HOST_MESSAGE; nonce: string; type: "disable" }
  | { source: typeof HOST_MESSAGE; nonce: string; type: "tree" }
  | { source: typeof HOST_MESSAGE; nonce: string; type: "reveal"; path: number[] }
  /** A row of the Elements tree, pressed: answered with that element's selection. */
  | { source: typeof HOST_MESSAGE; nonce: string; type: "select"; path: number[] }
  /** What stands at a path just now. The page may have changed since the element there was picked. */
  | { source: typeof HOST_MESSAGE; nonce: string; type: "now"; path: number[] }
  /**
   * A tweak, applied in the page before anybody writes it to source (spec §5.6 "applied
   * instantly"; task 3.21). The page is the thing being looked at, so it changes first; the file
   * catches up through `apply_element_edit`, and the panel says so if it cannot. Nothing is sent
   * back: the panel holds what was picked and what has been typed since.
   */
  | {
      source: typeof HOST_MESSAGE;
      nonce: string;
      type: "tweak";
      path: number[];
      className?: string;
      text?: string;
    };

/**
 * The bits of a page this uses, as its own interfaces. The client is serialized and runs in a
 * browser, but this module is compiled by a server — so it names what it touches rather than
 * pulling a DOM lib into everything that imports it.
 */
type El = {
  tagName: string;
  id: string;
  classList: { [Symbol.iterator](): Iterator<string> };
  attributes: { [Symbol.iterator](): Iterator<{ name: string; value: string }> };
  children: { length: number; [index: number]: El | undefined; [Symbol.iterator](): Iterator<El> };
  childNodes: { [Symbol.iterator](): Iterator<{ nodeType: number }> };
  parentElement: El | null;
  textContent: string | null;
  style: {
    cssText: string;
    display: string;
    top: string;
    left: string;
    width: string;
    height: string;
  };
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  setAttribute(name: string, value: string): void;
  getBoundingClientRect(): { top: number; left: number; width: number; height: number };
  scrollIntoView(options: { block: "nearest" }): void;
  append(...nodes: El[]): void;
};
type Answer = { ok: boolean; status: number; type?: string };
type Xhr = {
  status: number;
  open(method: string, url: unknown, ...rest: unknown[]): void;
  addEventListener(type: string, handler: () => void): void;
};
type Doc = {
  body: El | null;
  documentElement: { style: { cursor: string } };
  createElement(tag: string): El & { textContent: string | null };
};
type Win = {
  document: Doc;
  parent: { postMessage(message: unknown, origin: string): void };
  console: Record<"log" | "warn" | "error", (...args: unknown[]) => void>;
  fetch: (input: unknown, init?: { method?: string }) => Promise<Answer>;
  XMLHttpRequest: { prototype: Xhr };
  addEventListener(type: string, handler: (event: never) => void, capture?: boolean): void;
  Date: DateConstructor;
};

/**
 * The whole client, as one function. It takes only strings so that its source can be serialized and
 * called with the nonce and origin of the moment; it must never reference anything outside itself.
 */
function client(nonce: string, origin: string): void {
  const win = globalThis as unknown as Win;
  const CLIENT = "perch-inspector";
  const HOST = "perch-inspector-host";
  const MAX_TREE = 2000;
  const doc = win.document;
  let on = false;
  let hovered: El | null = null;
  const seen: number[] = [];

  const box = doc.createElement("div");
  box.setAttribute("data-perch-overlay", "");
  box.style.cssText =
    "position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #6d8cff;" +
    "background:rgba(109,140,255,.14);border-radius:2px;display:none;transition:all .05s";
  const label = doc.createElement("div");
  label.setAttribute("data-perch-overlay", "");
  label.style.cssText =
    "position:fixed;z-index:2147483647;pointer-events:none;background:#1b1d23;color:#e8eaf0;" +
    "font:11px ui-monospace,monospace;padding:2px 6px;border-radius:3px;display:none;max-width:60vw;" +
    "overflow:hidden;text-overflow:ellipsis;white-space:nowrap";

  function send(message: Record<string, unknown>): void {
    try {
      win.parent.postMessage({ source: CLIENT, nonce, ...message }, origin);
    } catch {
      // A pane that has gone away is not an error in the page.
    }
  }

  function pathOf(element: El): number[] {
    const path: number[] = [];
    let node: El | null = element;
    while (node && node !== doc.body && node.parentElement) {
      path.unshift([...node.parentElement.children].indexOf(node));
      node = node.parentElement;
    }
    return path;
  }

  function at(path: number[]): El | null {
    let node: El | null = doc.body;
    for (const index of path) {
      const child: El | undefined = node?.children[index];
      if (!child) return null;
      node = child;
    }
    return node;
  }

  function text(element: El): string {
    return (element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
  }

  /** One piece of text is all of it: with an element or a second piece beside it, there is no "the text". */
  function editable(element: El): string | null {
    const [only, more] = element.childNodes;
    return only?.nodeType === 3 && !more ? element.textContent : null;
  }

  function ours(element: El): boolean {
    return element.hasAttribute("data-perch-overlay");
  }

  function describe(element: El): Record<string, unknown> {
    const rect = element.getBoundingClientRect();
    const chain: string[] = [];
    let node: El | null = element;
    while (node && node !== doc.body) {
      chain.unshift(node.tagName.toLowerCase());
      node = node.parentElement;
    }
    return {
      path: pathOf(element),
      tag: element.tagName.toLowerCase(),
      id: element.id || "",
      classes: [...element.classList],
      text: text(element),
      editable: editable(element),
      source: element.getAttribute("data-perch-src"),
      attributes: [...element.attributes]
        .filter((one) => one.name !== "data-perch-src")
        .slice(0, 40)
        .map((one) => ({ name: one.name, value: one.value.slice(0, 200) })),
      box: {
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        top: Math.round(rect.top),
        left: Math.round(rect.left),
      },
      chain,
    };
  }

  /** One element, changed where it stands. Whatever is absent is left exactly as it was. */
  function tweak(input: { path?: number[]; className?: string; text?: string }): void {
    const element = at(input.path ?? []);
    if (!element) return;
    if (typeof input.className === "string") element.setAttribute("class", input.className);
    if (typeof input.text === "string") element.textContent = input.text;
  }

  /** An element chosen in the tree rather than in the page, which may be somewhere out of sight. */
  function select(element: El | null): void {
    if (!element) return;
    hovered = element;
    element.scrollIntoView({ block: "nearest" });
    outline(element);
    send({ type: "select", selection: describe(element) });
  }

  function outline(element: El | null): void {
    if (!element) {
      box.style.display = "none";
      label.style.display = "none";
      return;
    }
    const rect = element.getBoundingClientRect();
    box.style.display = "block";
    box.style.top = `${rect.top}px`;
    box.style.left = `${rect.left}px`;
    box.style.width = `${rect.width}px`;
    box.style.height = `${rect.height}px`;
    const source = element.getAttribute("data-perch-src");
    label.textContent = `${element.tagName.toLowerCase()} · ${Math.round(rect.width)}×${Math.round(
      rect.height,
    )}${source ? ` · ${source}` : ""}`;
    label.style.display = "block";
    label.style.top = `${Math.max(0, rect.top - 20)}px`;
    label.style.left = `${rect.left}px`;
  }

  function tree(root: El, depth: number): Record<string, unknown> | null {
    if (ours(root) || seen.length > MAX_TREE) return null;
    seen.push(1);
    const children: Record<string, unknown>[] = [];
    if (depth > 0) {
      for (const child of root.children) {
        const one = tree(child, depth - 1);
        if (one) children.push(one);
      }
    }
    return {
      path: pathOf(root),
      tag: root.tagName.toLowerCase(),
      id: root.id || "",
      classes: [...root.classList].slice(0, 12),
      text: root.children.length === 0 ? text(root) : "",
      children,
    };
  }

  function sendTree(): void {
    seen.length = 0;
    const body = doc.body;
    const root = body ? tree(body, 12) : null;
    if (root) send({ type: "tree", tree: root });
  }

  function onMove(event: { target: El | null }): void {
    if (!on) return;
    const element = event.target;
    if (!element || ours(element)) return;
    hovered = element;
    outline(element);
  }

  function onClick(event: {
    target: El | null;
    preventDefault(): void;
    stopPropagation(): void;
  }): void {
    if (!on) return;
    event.preventDefault();
    event.stopPropagation();
    const element = event.target ?? hovered;
    if (element && !ours(element)) send({ type: "select", selection: describe(element) });
  }

  function onKey(event: {
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    key: string;
    preventDefault(): void;
  }): void {
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "c") {
      event.preventDefault();
      send({ type: "toggle" });
    }
  }

  function enable(next: boolean): void {
    on = next;
    doc.documentElement.style.cursor = on ? "crosshair" : "";
    if (!on) outline(null);
  }

  /** What a line says of one value. JSON knows nothing of an Error, and the line is mostly about those. */
  function said(one: unknown): string {
    if (typeof one === "string") return one;
    if (one instanceof Error) {
      // Not every browser puts the message in the stack.
      const stack = one.stack ?? "";
      return stack.includes(one.message) ? stack || String(one) : `${one}\n${stack}`;
    }
    try {
      const plain = (_key: string, value: unknown) =>
        value instanceof Error ? String(value) : value;
      return JSON.stringify(one, plain) ?? String(one);
    } catch {
      return String(one);
    }
  }

  function logged(level: "log" | "warn" | "error", text: string): void {
    send({ type: "console", line: { level, text: text.slice(0, 2000), at: Date.now() } });
  }

  function failed(url: string, status: number, method: string): void {
    send({ type: "request", request: { url, status, method, at: Date.now() } });
  }

  // The console and the failed requests §5.6 puts in the strip. All of it is wrapped rather than
  // replaced: the page's own logging and its own requests go on working exactly as they did.
  for (const level of ["log", "warn", "error"] as const) {
    const original = win.console[level].bind(win.console);
    win.console[level] = (...args: unknown[]) => {
      original(...args);
      logged(level, args.map(said).join(" "));
    };
  }
  // An image, a script or a stylesheet that did not come says so to itself alone, so this listens on
  // the way down. How it was answered is not said, only that it was no use.
  type Failing = { tagName?: string; currentSrc?: unknown; src?: unknown; href?: unknown };
  win.addEventListener(
    "error",
    (event: { message?: unknown; target?: Failing | null }) => {
      const from = event.target;
      if (!from?.tagName) return logged("error", String(event.message ?? ""));
      const url = [from.currentSrc, from.src, from.href].find((one) => one);
      if (typeof url === "string") failed(url, 0, "GET");
    },
    true,
  );
  win.addEventListener("unhandledrejection", (event: { reason?: unknown }) => {
    logged("error", said(event.reason));
  });

  const fetched = win.fetch.bind(win);
  win.fetch = async (input: unknown, init?: { method?: string }): Promise<Answer> => {
    const asRequest = input as { method?: string; url?: string } | null;
    const method = init?.method ?? asRequest?.method ?? "GET";
    const url = String(asRequest?.url ?? input);
    try {
      const response = await fetched(input, init);
      // An opaque answer is never "ok", and says nothing about how the request went.
      if (!response.ok && !response.type?.startsWith("opaque")) {
        failed(url, response.status, method);
      }
      return response;
    } catch (error) {
      // One the page called off itself did not fail.
      if ((error as { name?: string } | null)?.name !== "AbortError") failed(url, 0, method);
      throw error;
    }
  };

  const xhr = win.XMLHttpRequest.prototype;
  const { open } = xhr;
  const asked = new WeakMap<Xhr, { url: string; method: string }>();
  xhr.open = function (this: Xhr, method: string, url: unknown, ...rest: unknown[]): void {
    // One of these can be opened again, and is still listened to once.
    if (!asked.has(this)) {
      const report = () => {
        const { url = "", method = "GET" } = asked.get(this) ?? {};
        failed(url, this.status, method);
      };
      this.addEventListener("error", report);
      this.addEventListener("timeout", report);
      this.addEventListener("load", () => {
        if (this.status >= 400) report();
      });
    }
    asked.set(this, { url: String(url), method: String(method) });
    open.call(this, method, url, ...rest);
  };

  win.addEventListener("message", (event: { origin: string; data: unknown }) => {
    if (event.origin !== origin) return;
    const data = event.data as {
      source?: string;
      nonce?: string;
      type?: string;
      path?: number[];
      className?: string;
      text?: string;
    };
    if (!data || data.source !== HOST || data.nonce !== nonce) return;
    if (data.type === "enable") enable(true);
    else if (data.type === "disable") enable(false);
    else if (data.type === "tree") sendTree();
    else if (data.type === "reveal") outline(at(data.path ?? []));
    else if (data.type === "select") select(at(data.path ?? []));
    else if (data.type === "now") {
      const element = at(data.path ?? []);
      send({ type: "now", selection: element && describe(element) });
    } else if (data.type === "tweak") tweak(data);
  });

  win.addEventListener("mousemove", onMove as (event: never) => void, true);
  win.addEventListener("click", onClick as (event: never) => void, true);
  win.addEventListener("keydown", onKey as (event: never) => void, true);
  win.addEventListener("scroll", () => outline(on ? hovered : null), true);

  function start(): void {
    doc.body?.append(box, label);
    send({ type: "ready" });
    sendTree();
  }
  if (doc.body) start();
  else win.addEventListener("DOMContentLoaded", start);
}

/**
 * The script the proxy inserts. `{{nonce}}` and `{{origin}}` are replaced there — the values are a
 * per-response nonce and the pane's own origin, and neither belongs in a module constant.
 */
export const INSPECTOR_CLIENT = `(${client.toString()})("{{nonce}}","{{origin}}");`;

/** The client with this page's nonce and pane origin in it. */
export function inspectorClient(nonce: string, origin: string): string {
  return INSPECTOR_CLIENT.replace("{{nonce}}", jsString(nonce)).replace(
    "{{origin}}",
    jsString(origin),
  );
}

/** Neither value is ever a quote or a backslash, but a script tag is no place to assume that. */
function jsString(value: string): string {
  return value.replace(/[^A-Za-z0-9:/._@-]/g, "");
}
