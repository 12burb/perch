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

/** A box whose message is answered when the test says so. */
function slow() {
  const answers: { resolve: () => void; reject: (error: Error) => void }[] = [];
  const box = (key: string) => (
    <Composer
      draftKey={key}
      onSend={() => new Promise<void>((resolve, reject) => answers.push({ resolve, reject }))}
    />
  );
  return { answers, box };
}

test("a refusal that comes after the box is gone leaves the text as that place's draft", async () => {
  const { answers, box } = slow();
  const page = await mount(box("thread-1"));
  await typeInto(page.all("textarea")[0], "said and left");
  await fire(page.all("textarea")[0], "onKeyDown", { key: "Enter", shiftKey: false });
  await page.unmount();
  answers[0]?.reject(new Error("no signal"));
  await Bun.sleep(0);

  const back = await mount(box("thread-1"));
  expect(back.all("textarea")[0]?.value).toBe("said and left");
  await back.unmount();
});

test("a page that went away before the answer has the text when it comes back", async () => {
  const { box } = slow();
  const page = await mount(box("thread-3"));
  await typeInto(page.all("textarea")[0], "never answered");
  await fire(page.all("textarea")[0], "onKeyDown", { key: "Enter", shiftKey: false });
  // What a new page finds is what is in storage now: nothing of this one goes on running.
  const left = [...store.entries()];
  expect(left.map(([, value]) => value).join()).toContain("never answered");
  await page.unmount();

  store.clear();
  for (const [key, value] of left) store.set(key.replace("thread-3", "thread-4"), value);
  const back = await mount(box("thread-4"));
  expect(back.all("textarea")[0]?.value).toBe("never answered");
  await back.unmount();
});

test("a message that was sent is not offered again, and one still on its way is not doubled", async () => {
  const { answers, box } = slow();
  const page = await mount(box("thread-5"));
  await typeInto(page.all("textarea")[0], "on its way");
  await fire(page.all("textarea")[0], "onKeyDown", { key: "Enter", shiftKey: false });
  await page.render(box("thread-6"));
  await page.render(box("thread-5"));
  expect(page.all("textarea")[0]?.value).toBe("");
  await act(async () => answers[0]?.resolve());
  expect(page.all("textarea")[0]?.value).toBe("");
  expect([...store.values()]).toEqual([]);
  await page.unmount();
});

test("a refusal goes in front of what was typed since, not away", async () => {
  const { answers, box } = slow();
  const page = await mount(box("thread-7"));
  await typeInto(page.all("textarea")[0], "refused");
  await fire(page.all("textarea")[0], "onKeyDown", { key: "Enter", shiftKey: false });
  await typeInto(page.all("textarea")[0], "typed since");
  await act(async () => answers[0]?.reject(new Error("archived")));
  expect(page.all("textarea")[0]?.value).toBe("refused\n\ntyped since");
  await page.unmount();
});
