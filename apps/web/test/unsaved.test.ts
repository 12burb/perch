import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import { useEditorStore } from "../src/code/editor-store.ts";
import { useUnsavedGuard } from "../src/code/unsaved.ts";
import { mount } from "./mini-dom.ts";

/** Leaving the page with unsaved files asks first; leaving it without any does not. */

afterEach(() => useEditorStore.setState({ byProject: {} }));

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

  await page.unmount();
  expect(listeners.has("beforeunload")).toBe(false);
});
