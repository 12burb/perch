import { expect, test } from "bun:test";
import { reloadOnMissingChunk } from "../src/lib/stale-build.ts";

test("a chunk that is gone loads the page again, once, and after that is an error like any other", () => {
  const kept = new Map<string, string>();
  let reloads = 0;
  const page = Object.assign(new EventTarget(), {
    sessionStorage: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
    } as Storage,
    location: {
      reload: () => {
        reloads += 1;
      },
    },
  });
  let clock = 1_000_000;
  reloadOnMissingChunk(page as never, () => clock);
  /** What Vite does: whoever prevents it keeps the import from failing. */
  const missing = () => page.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));

  expect(missing()).toBe(false);
  expect(reloads).toBe(1);
  // The page is back and it is missing still.
  clock += 5_000;
  expect(missing()).toBe(true);
  expect(reloads).toBe(1);
  // The next upgrade, with the same tab open.
  clock += 3_600_000;
  expect(missing()).toBe(false);
  expect(reloads).toBe(2);
});
