import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The service worker, run in a scope of the test's own: what one push does with a page on screen and without. */

const source = readFileSync(join(import.meta.dir, "..", "public", "sw.js"), "utf8");

type Shown = { title: string; silent: boolean; renotify: boolean; closed: boolean; tag: string };

async function push(tabs: ("visible" | "hidden")[]) {
  const shown: Shown[] = [];
  const told: { tab: string; title: string }[] = [];
  const listeners = new Map<string, (event: object) => void>();
  const scope = {
    addEventListener: (type: string, listener: (event: object) => void) =>
      listeners.set(type, listener),
    registration: {
      showNotification: async (title: string, options: Omit<Shown, "title" | "closed">) => {
        shown.push({ title, ...options, closed: false });
      },
      getNotifications: async ({ tag }: { tag: string }) =>
        shown
          .filter((one) => one.tag === tag && !one.closed)
          .map((one) => ({ close: () => Object.assign(one, { closed: true }) })),
    },
    clients: {
      matchAll: async () =>
        tabs.map((visibilityState) => ({
          visibilityState,
          postMessage: ({ title }: { title: string }) => told.push({ tab: visibilityState, title }),
        })),
    },
  };
  new Function("self", source)(scope);
  let work: Promise<unknown> = Promise.resolve();
  listeners.get("push")?.({
    data: { json: () => ({ title: "Wren in #general", body: "over to you", url: "/n", tag: "c" }) },
    waitUntil: (promise: Promise<unknown>) => {
      work = promise;
    },
  });
  await work;
  return { shown, told };
}

describe("a push", () => {
  test("is the system's to show while nobody looks at Perch", async () => {
    for (const tabs of [[], ["hidden" as const]]) {
      const { shown, told } = await push(tabs);
      expect(shown).toMatchObject([{ silent: false, renotify: true, closed: false }]);
      expect(told).toEqual([]);
    }
  });

  test("is the page's to say while it is on screen, and is not said twice", async () => {
    const { shown, told } = await push(["hidden", "visible"]);
    expect(told).toEqual([{ tab: "visible", title: "Wren in #general" }]);
    // The browser was shown one, without a sound, and it is gone again.
    expect(shown).toMatchObject([{ silent: true, renotify: false, closed: true }]);
  });
});
