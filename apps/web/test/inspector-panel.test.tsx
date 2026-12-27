import { afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { InspectorPanel, type InspectorState, type Selection } from "../src/code/inspector.tsx";
import { api } from "../src/lib/api.ts";
import { fire, type Mounted, mount, typeInto } from "./mini-dom.ts";

/** The panel beside the page (spec §5.6): what is picked, what is typed about it, and where it goes. */

const LONG = `${"Every bird knows its own nest. ".repeat(7)}`;
const button: Selection = {
  path: [0, 1],
  tag: "button",
  id: "cta",
  classes: ["p-1"],
  text: "Subscribe",
  editable: "Subscribe",
  source: "src/App.tsx:12:5",
  attributes: [],
  box: { width: 10, height: 10, top: 0, left: 0 },
  chain: ["main", "button"],
};

const realPost = api.POST;
let written: unknown[] = [];
let told: unknown[][] = [];
let opened: unknown[][] = [];
let pick: (selection: Selection) => Promise<void> = async () => {};

beforeEach(() => {
  written = [];
  told = [];
  opened = [];
  Reflect.set(api, "POST", async (_path: string, { body }: { body: unknown }) => {
    written.push(body);
    const data = { path: "src/App.tsx", changed: ["text"], diff: "+ it" };
    return { data, response: new Response() };
  });
});
afterEach(() => void Reflect.set(api, "POST", realPost));

function Panel() {
  const [selection, setSelection] = useState<Selection | null>(null);
  pick = (next) => act(async () => setSelection(next));
  const leaf = { id: "", classes: [], text: "", children: [] };
  const state: InspectorState = {
    on: true,
    ready: true,
    tree: { ...leaf, path: [], tag: "body", children: [{ ...leaf, path: [0], tag: "main" }] },
    selection,
    lines: [],
    failures: [],
    toggle() {},
    reveal() {},
    select: (path) => told.push(["select", path]),
    tweak: (path, change) => told.push(["tweak", path, change]),
    clearStrip() {},
  };
  return (
    <InspectorPanel
      workspaceId="w"
      projectId="p"
      state={state}
      onOpenPath={(...where) => opened.push(where)}
    />
  );
}

const open = () =>
  mount(
    <QueryClientProvider client={new QueryClient()}>
      <Panel />
    </QueryClientProvider>,
  );
const named = (pane: Mounted, text: string) =>
  pane.all("button").find((one) => one.textContent.includes(text));
const cannotWrite = (pane: Mounted) => named(pane, "Write to source")?.hasAttribute("disabled");
const settled = () => act(async () => void (await Bun.sleep(5)));

test("words and classes are typed as they are meant, and written once", async () => {
  const pane = await open();
  await pick(button);
  expect(cannotWrite(pane)).toBe(true);
  await typeInto(pane.all("textarea")[0], "Subscribe ");
  await typeInto(pane.all("textarea")[0], "Subscribe now");
  await typeInto(pane.all("input")[0], "p-1 ");
  await typeInto(pane.all("input")[0], "p-1 font-bold");
  expect(told.at(-1)).toEqual(["tweak", [0, 1], { className: "p-1 font-bold" }]);

  // The same element picked again: the page has been typed into, the file has not.
  await pick({ ...button, editable: "Subscribe now", classes: ["p-1", "font-bold"] });
  expect(pane.all("textarea")[0]?.value).toBe("Subscribe now");
  expect(cannotWrite(pane)).toBe(false);

  await fire(named(pane, "Write to source"), "onClick");
  await settled();
  const source = button.source;
  expect(written).toEqual([{ source, class_name: "p-1 font-bold", text: "Subscribe now" }]);
  // There is nothing left to write until something else is typed, and then only that.
  expect(cannotWrite(pane)).toBe(true);
  await typeInto(pane.all("input")[0], "p-1");
  await fire(named(pane, "Write to source"), "onClick");
  await settled();
  expect(written.at(-1)).toEqual({ source, class_name: "p-1" });
  await pane.unmount();
});

test("a long text is all there, and an element without one piece of text has none to change", async () => {
  const pane = await open();
  await pick({ ...button, text: LONG.slice(0, 120), editable: LONG });
  expect(pane.all("textarea")[0]?.value).toBe(LONG);
  expect(cannotWrite(pane)).toBe(true);

  await pick({ ...button, path: [0, 2], editable: null });
  expect(pane.all("textarea")[0]?.value).toBe("");
  expect(pane.all("textarea")[0]?.hasAttribute("disabled")).toBe(true);
  // Its classes are still its own.
  await typeInto(pane.all("input")[0], "p-2");
  await fire(named(pane, "Write to source"), "onClick");
  await settled();
  expect(written).toEqual([{ source: button.source, class_name: "p-2" }]);
  await pane.unmount();
});

test("a row of the tree selects, and the source opens where the element is", async () => {
  const pane = await open();
  await fire(named(pane, "main"), "onClick");
  expect(told).toEqual([["select", [0]]]);
  await pick({ ...button, path: [0] });
  expect(named(pane, "main")?.getAttribute("aria-pressed")).toBe("true");
  expect(named(pane, "body")?.getAttribute("aria-pressed")).toBe("false");

  await fire(named(pane, "src/App.tsx:12:5"), "onClick");
  expect(opened).toEqual([["src/App.tsx", 12]]);

  await pick({ ...button, source: null });
  expect(pane.text()).toContain("not published yet");
  expect(cannotWrite(pane)).toBe(true);
  await pane.unmount();
});
