import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { editorFor, useEditorStore } from "../src/code/editor-store.ts";
import { forgetUnsaved, useUnsavedGuard } from "../src/code/unsaved.ts";
import { api } from "../src/lib/api.ts";
import { draftOf, draftSaved, keepDraft } from "../src/work/drafts.ts";
import { button, fire, mount, PlainDialog, settled, typeInto } from "./mini-dom.ts";

/**
 * What is typed and not saved is not thrown away unasked: not by leaving the page, and not by the
 * panels that write files of their own (ADR-0207).
 */

// A stand-in for a module is every later file's too, so the real one goes back at the end.
const ui = { ...(await import("@perch/ui")) };
mock.module("@perch/ui", () => ({ ...ui, Dialog: PlainDialog }));
afterAll(() => {
  mock.module("@perch/ui", () => ui);
});
const { CodebasePanel } = await import("../src/code/codebase-panel.tsx");
const { InspectorPanel } = await import("../src/code/inspector.tsx");

afterEach(() => useEditorStore.setState({ byProject: {} }));

const ok = (data: object) => ({ data, response: new Response(null, { status: 200 }) });
const tab = (path: string) =>
  editorFor(useEditorStore.getState(), "p").files.find((file) => file.path === path);

/** An open tab with something typed in it. */
function typed(path: string): void {
  const store = useEditorStore.getState();
  store.open("p", path);
  store.loaded("p", path, { content: "saved", encoding: "utf8", size: 5, truncated: false });
  store.edit("p", path, "saved, and more");
}

test("the page asks before it goes, exactly while a file holds unsaved changes", async () => {
  const page = await mount(null);
  const listeners = new Map<string, (event: { preventDefault: () => void }) => void>();
  Object.assign(window, {
    addEventListener: (type: string, run: () => void) => listeners.set(type, run),
    removeEventListener: (type: string) => listeners.delete(type),
  });
  const Guard = () => {
    useUnsavedGuard();
    return null;
  };
  await page.render(createElement(Guard));
  const asks = () => {
    let asked = false;
    listeners.get("beforeunload")?.({
      preventDefault: () => {
        asked = true;
      },
    });
    return asked;
  };

  const store = useEditorStore.getState();
  store.open("p", "a.ts");
  store.loaded("p", "a.ts", { content: "saved", encoding: "utf8", size: 5, truncated: false });
  expect(asks()).toBe(false);
  store.edit("p", "a.ts", "saved, and more");
  expect(asks()).toBe(true);
  store.markSaved("p", "a.ts", "saved, and more");
  expect(asks()).toBe(false);

  // Nor while the description of a work item does, whether or not its panel is there.
  const sent = { doc: {}, text: "Twigs", version: "1" };
  keepDraft("item", sent);
  expect(asks()).toBe(true);
  // What was typed while the save was on its way is not in it, and is made from what it stored.
  keepDraft("item", { ...sent, text: "Twigs, then moss" });
  draftSaved("item", sent, "2");
  expect(draftOf("item")).toEqual({ doc: {}, text: "Twigs, then moss", version: "2" });
  expect(asks()).toBe(true);
  draftSaved("item", draftOf("item") ?? sent, "3");
  expect(asks()).toBe(false);
  // Signing out takes it all along: the next person in this tab is not asked, nor shown it.
  keepDraft("item", sent);
  forgetUnsaved();
  expect(asks()).toBe(false);
  expect(draftOf("item")).toBeUndefined();

  await page.unmount();
  expect(listeners.has("beforeunload")).toBe(false);
});

test("a drafted AGENTS.md asks before it replaces the one that is there, and says when it is saved", async () => {
  let there = true;
  const sent: unknown[] = [];
  const get = spyOn(api, "GET").mockImplementation((async () => ok({ chunks: 0 })) as never);
  const post = spyOn(api, "POST").mockImplementation((async (
    _route: string,
    { body }: { body: { save: boolean; replace: boolean } },
  ) => {
    sent.push(body);
    if (body.save && there && !body.replace) {
      const message = "this project has an AGENTS.md already";
      const details = { reason: "exists", path: "AGENTS.md" };
      return {
        error: { error: { code: "conflict", message, details } },
        response: new Response(null, { status: 409 }),
      };
    }
    return ok({ markdown: "# Draft", saved_to: body.save ? "AGENTS.md" : null });
  }) as never);
  typed("AGENTS.md");
  const panel = createElement(CodebasePanel, {
    workspaceId: "w",
    projectId: "p",
    onOpenPath: () => {},
  });
  const client = new QueryClient();
  const page = await mount(createElement(QueryClientProvider, { client }, panel));
  const press = async (text: string) => {
    await fire(button(page, text), "onClick");
    await settled(client);
  };
  await press("Draft AGENTS.md");
  await press("Save to the project");
  expect(page.all("dialog")).toHaveLength(1);
  expect(page.text()).toContain("your unsaved changes to it in the editor are lost as well");
  await press("Cancel");
  expect(sent).toEqual([
    { save: false, replace: false },
    { save: true, replace: false },
  ]);
  expect(tab("AGENTS.md")?.content).toBe("saved, and more");
  expect(page.text()).not.toContain("Saved to");

  await press("Save to the project");
  await press("Replace it");
  expect(sent.at(-1)).toEqual({ save: true, replace: true });
  expect(page.text()).toContain("Saved to AGENTS.md.");
  expect(tab("AGENTS.md")?.loaded).toBe(false);

  // With none there, there is nothing to ask.
  there = false;
  await press("Save to the project");
  expect(page.all("dialog")).toHaveLength(0);
  expect(page.text()).toContain("Saved to AGENTS.md.");
  await page.unmount();
  get.mockRestore();
  post.mockRestore();
});

test("an element edit asks before it writes to a file with unsaved typing", async () => {
  const sent: unknown[] = [];
  const post = spyOn(api, "POST").mockImplementation((async (
    _route: string,
    { body }: { body: unknown },
  ) => {
    sent.push(body);
    return ok({ path: "src/app.tsx", changed: ["text"], diff: "" });
  }) as never);
  typed("src/app.tsx");
  const selection = {
    path: [0],
    tag: "h1",
    id: "",
    classes: [],
    text: "Hello",
    editable: "Hello",
    source: "src/app.tsx:42:7",
    attributes: [],
    box: { width: 1, height: 1, top: 0, left: 0 },
    chain: [],
  };
  const state = {
    on: true,
    ready: true,
    tree: null,
    selection,
    lines: [],
    failures: [],
    toggle() {},
    reveal() {},
    select() {},
    tweak() {},
    now: async () => undefined,
    unwritten: new Map(),
    clearStrip() {},
  };
  const panel = createElement(InspectorPanel, {
    workspaceId: "w",
    projectId: "p",
    state,
    onOpenPath() {},
  });
  const client = new QueryClient();
  const page = await mount(createElement(QueryClientProvider, { client }, panel));
  await typeInto(page.all("textarea")[0], "Good morning");
  const press = async (text: string) => {
    await fire(button(page, text), "onClick");
    await settled(client);
  };
  await press("Write to source");
  expect(page.all("dialog").map((one) => one.textContent)).toEqual([
    expect.stringContaining("src/app.tsx"),
  ]);
  await press("Cancel");
  expect(sent).toEqual([]);
  expect(tab("src/app.tsx")?.content).toBe("saved, and more");
  await press("Write to source");
  await press("Discard and go on");
  expect(sent).toEqual([{ source: "src/app.tsx:42:7", text: "Good morning" }]);
  expect(tab("src/app.tsx")?.loaded).toBe(false);
  await page.unmount();
  post.mockRestore();
});
