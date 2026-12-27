import { expect, test } from "bun:test";
import { reloadOnMissingChunk } from "../src/lib/stale-build.ts";

function world() {
  const kept = new Map<string, string>();
  const seen = { reloads: 0, clock: 1_000_000, up: true };
  const page = Object.assign(new EventTarget(), {
    sessionStorage: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
    } as Storage,
    location: {
      reload: () => {
        seen.reloads += 1;
      },
    },
  });
  reloadOnMissingChunk(page as never, {
    now: () => seen.clock,
    answers: async () => seen.up,
    wait: () => Bun.sleep(1),
  });
  /** What Vite does: whoever prevents it keeps the import from failing. */
  const missing = () => page.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
  return { seen, missing };
}

test("a chunk that is gone loads the page again, once, and after that is an error like any other", async () => {
  const { seen, missing } = world();
  expect(missing()).toBe(false);
  await Bun.sleep(5);
  expect(seen.reloads).toBe(1);
  // The page is back and it is missing still.
  seen.clock += 5_000;
  expect(missing()).toBe(true);
  await Bun.sleep(5);
  expect(seen.reloads).toBe(1);
  // The next upgrade, with the same tab open.
  seen.clock += 3_600_000;
  expect(missing()).toBe(false);
  await Bun.sleep(5);
  expect(seen.reloads).toBe(2);
});

test("while Perch does not answer the page somebody is on stays, and it is loaded again when it does", async () => {
  const { seen, missing } = world();
  seen.up = false;
  // Two panels are opened meanwhile.
  expect(missing()).toBe(false);
  expect(missing()).toBe(false);
  await Bun.sleep(20);
  expect(seen.reloads).toBe(0);
  seen.up = true;
  await Bun.sleep(20);
  expect(seen.reloads).toBe(1);
});
