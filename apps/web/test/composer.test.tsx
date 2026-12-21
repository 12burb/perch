import { afterAll, beforeEach, expect, test } from "bun:test";
import { Composer } from "@perch/ui/composer";
import { act } from "react";
import { fire, mount, typeInto } from "./mini-dom.ts";

/** The composer's drafts: one per place, whatever happens to the message or to the box. */

const store = new Map<string, string>();
const real = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  },
});
afterAll(() => {
  if (real) Object.defineProperty(globalThis, "localStorage", real);
  else Reflect.deleteProperty(globalThis, "localStorage");
});
beforeEach(() => store.clear());

test("moving to another thread leaves the draft behind and finds that thread's own", async () => {
  store.set("perch.draft.thread-2", "for the second");
  const at = (key: string) => <Composer draftKey={key} onSend={() => {}} />;
  const page = await mount(at("thread-1"));
  const box = () => page.all("textarea")[0];
  await typeInto(box(), "for the first");

  await page.render(at("thread-2"));
  expect(box()?.value).toBe("for the second");
  expect(store.get("perch.draft.thread-1")).toBe("for the first");
  expect(store.get("perch.draft.thread-2")).toBe("for the second");

  await page.render(at("thread-1"));
  expect(box()?.value).toBe("for the first");
  await page.unmount();
});

test("a refusal that comes after the box moved gives the text back where it was typed", async () => {
  let refuse = (_: Error) => {};
  const at = (key: string) => (
    <Composer
      draftKey={key}
      onSend={() =>
        new Promise<void>((_, reject) => {
          refuse = reject;
        })
      }
    />
  );
  const page = await mount(at("thread-1"));
  const box = () => page.all("textarea")[0];
  await typeInto(box(), "said in the first");
  await fire(box(), "onKeyDown", { key: "Enter", shiftKey: false });
  expect(box()?.value).toBe("");

  await page.render(at("thread-2"));
  await act(async () => refuse(new Error("archived")));
  expect(box()?.value).toBe("");
  expect(store.get("perch.draft.thread-1")).toBe("said in the first");
  expect(store.has("perch.draft.thread-2")).toBe(false);
  await page.unmount();
});
