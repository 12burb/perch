import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

/**
 * Just enough of a document for React to mount a component in `bun test`, for what only a mounted
 * component can show: effects, state across a prop change, and what a control holds. There is no
 * layout, no focus and no bubbling; Playwright is where a screen is driven like a person would.
 */

type Listener = (...args: unknown[]) => void;

class MiniNode {
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: unknown;
  /** The text a text node holds, or the text React sets straight on an element. */
  own = "";
  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
  ) {
    this.ownerDocument = miniDocument;
  }
  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): MiniNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get nextSibling(): MiniNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get textContent(): string {
    return this.own + this.childNodes.map((node) => node.textContent).join("");
  }
  set textContent(value: string) {
    this.childNodes = [];
    this.own = value;
  }
  get nodeValue(): string {
    return this.own;
  }
  set nodeValue(value: string) {
    this.own = value;
  }
  appendChild(node: MiniNode): MiniNode {
    return this.insertBefore(node, null);
  }
  insertBefore(node: MiniNode, before: MiniNode | null): MiniNode {
    node.parentNode?.removeChild(node);
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild(node: MiniNode): MiniNode {
    this.childNodes = this.childNodes.filter((one) => one !== node);
    node.parentNode = null;
    return node;
  }
  contains(node: MiniNode | null): boolean {
    for (let at = node; at; at = at.parentNode) if (at === this) return true;
    return false;
  }
  addEventListener: Listener = () => {};
  removeEventListener: Listener = () => {};
}

export class MiniElement extends MiniNode {
  readonly tagName: string;
  readonly namespaceURI = "http://www.w3.org/1999/xhtml";
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, unknown> = { setProperty() {} };
  type = "";
  name = "";
  checked = false;
  selected = false;
  scrollHeight = 0;
  selectionStart = 0;
  selectionEnd = 0;
  /** As a browser has it: what was typed wins over the default, which React may still move. */
  private typed: string | null = null;
  private initial = "";
  constructor(tag: string) {
    super(1, tag.toUpperCase());
    this.tagName = tag.toUpperCase();
  }
  get value(): string {
    const value = this.typed ?? this.initial;
    // A one-line input holds no line breaks: a browser drops them.
    return this.tagName === "INPUT" ? value.replace(/[\r\n]/g, "") : value;
  }
  set value(next: string) {
    this.typed = String(next);
  }
  get defaultValue(): string {
    return this.initial;
  }
  set defaultValue(next: string) {
    this.initial = String(next);
  }
  get options(): MiniElement[] {
    return this.childNodes.filter((node) => node instanceof MiniElement) as MiniElement[];
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
    if (name === "value") this.initial = String(value);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  focus(): void {}
  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
}

const miniDocument = {
  nodeType: 9,
  nodeName: "#document",
  defaultView: null as unknown,
  activeElement: null,
  visibilityState: "visible",
  addEventListener() {},
  removeEventListener() {},
  createElement: (tag: string) => new MiniElement(tag),
  createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
  createTextNode(text: string) {
    const node = new MiniNode(3, "#text");
    node.own = text;
    return node;
  },
};

export const miniWindow = {
  event: undefined,
  document: miniDocument,
  HTMLIFrameElement: class {},
  location: {
    protocol: "http:",
    host: "perch.test",
    hostname: "perch.test",
    origin: "http://perch.test",
  },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  addEventListener() {},
  removeEventListener() {},
};
miniDocument.defaultView = miniWindow;

export type Mounted = {
  render: (node: ReactNode) => Promise<void>;
  unmount: () => Promise<void>;
  /** Every element of a tag, in document order. */
  all: (tag: string) => MiniElement[];
  text: () => string;
};

/** Mounts a tree. The globals React and the components read are put in place, and taken away. */
export async function mount(node: ReactNode): Promise<Mounted> {
  const globals = { window: miniWindow, document: miniDocument, IS_REACT_ACT_ENVIRONMENT: true };
  const before = Object.keys(globals).map((key) => [key, Reflect.get(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Reflect.set(globalThis, key, value);
  const container = new MiniElement("div");
  const root: Root = createRoot(container as unknown as Element);
  const render = (next: ReactNode) => act(async () => root.render(next));
  await render(node);
  const all = (tag: string) => {
    const found: MiniElement[] = [];
    const walk = (at: MiniNode) => {
      if (at instanceof MiniElement && at.tagName === tag.toUpperCase()) found.push(at);
      for (const child of at.childNodes) walk(child);
    };
    walk(container);
    return found;
  };
  return {
    render,
    all,
    text: () => container.textContent,
    async unmount() {
      await act(async () => root.unmount());
      for (const [key, value] of before) {
        if (value === undefined) Reflect.deleteProperty(globalThis, key);
        else Reflect.set(globalThis, key, value);
      }
    },
  };
}

/** Calls a control's own handler the way React would, with what a handler reads of the event. */
export async function fire(
  element: MiniElement | undefined,
  handler: "onChange" | "onClick" | "onKeyDown" | "onSubmit" | "onBlur",
  event: Record<string, unknown> = {},
): Promise<void> {
  if (!element) throw new Error(`nothing to ${handler}`);
  const key = Object.keys(element).find((name) => name.startsWith("__reactProps$"));
  const props = key ? (Reflect.get(element, key) as Record<string, unknown>) : {};
  const run = props[handler];
  if (typeof run !== "function") throw new Error(`<${element.tagName}> has no ${handler}`);
  await act(async () => {
    run({
      preventDefault() {},
      target: element,
      currentTarget: element,
      nativeEvent: {},
      ...event,
    });
  });
}

/** Types into a control: what it holds, then the change React hears about. */
export async function typeInto(element: MiniElement | undefined, value: string): Promise<void> {
  if (!element) throw new Error("nothing to type into");
  element.value = value;
  element.setSelectionRange(value.length, value.length);
  await fire(element, "onChange");
}

/**
 * A Dialog as the words and the controls in it. The real one needs a body to go to, a focus to trap
 * and a page to stop from scrolling, so a test of what a dialog asks puts this in its place.
 */
export function PlainDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: ReactNode;
}): ReactNode {
  if (!props.open) return null;
  const close = createElement("button", {
    type: "button",
    onClick: () => props.onOpenChange(false),
  });
  return createElement(
    "dialog",
    null,
    createElement("h2", null, props.title),
    createElement("p", null, props.description),
    props.children,
    close,
  );
}

/** The one button that says this. */
export function button(page: Mounted, text: string): MiniElement | undefined {
  return page.all("button").find((one) => one.textContent === text);
}

/**
 * Waits until nothing a client was asked for is on its way any more, however busy the machine is,
 * and what it led to is on the page.
 */
export async function settled(client: {
  isFetching: () => number;
  isMutating: () => number;
}): Promise<void> {
  let quiet = 0;
  for (let i = 0; i < 1_000 && quiet < 2; i += 1) {
    await act(async () => Bun.sleep(2));
    quiet = client.isFetching() + client.isMutating() === 0 ? quiet + 1 : 0;
  }
}
