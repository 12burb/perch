import { expect, test } from "bun:test";
import { Changes } from "../src/chat/live.ts";
import {
  type MessageWindow,
  rereadOver,
  shownIn,
  withNewer,
  withOlder,
  withRows,
} from "../src/chat/window.ts";
import type { MessageRow } from "../src/lib/queries.ts";

/** What a page has of a conversation, and how events are followed without reading it all again. */

const row = (id: string, over: Partial<MessageRow> = {}) =>
  ({ id, thread_root_id: null, ...over }) as MessageRow;
const run = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => row(String(from + i).padStart(3, "0")));
const end = (rows: MessageRow[], older = true): MessageWindow => ({ rows, older, newer: false });
const ids = (window: MessageWindow) => window.rows.map((one) => one.id);

test("pages widen a window at either end, and it knows when there is no more", () => {
  const window = withOlder(end(run(5, 7)), run(3, 4), true);
  expect(ids(window)).toEqual(["003", "004", "005", "006", "007"]);
  expect(window.older).toBe(true);
  expect(withOlder(window, run(1, 2), false).older).toBe(false);
  const past = withNewer({ rows: run(1, 2), older: false, newer: true }, run(3, 3), false);
  expect(ids(past)).toEqual(["001", "002", "003"]);
  expect(past.newer).toBe(false);
});

test("reading the end again keeps what was read further back, unless there is a gap", () => {
  const known = end(run(1, 5), false);
  const over = rereadOver(known, end(run(4, 8)));
  expect(ids(over)).toEqual(ids(end(run(1, 8))));
  expect(over.older).toBe(false);
  // More was said than one reading covers: what is between was never read.
  expect(ids(rereadOver(known, end(run(9, 12))))).toEqual(ids(end(run(9, 12))));
  // What the api says now is what counts.
  const edited = [row("004", { blocks: [{ type: "text", text: "now" }] })];
  expect(rereadOver(known, end(edited, true)).rows[3]?.blocks).toEqual([
    { type: "text", text: "now" },
  ]);
});

test("a part that was read again says there may be more after what the page had", () => {
  // The page had read on to the end from here; what has been said since is only known to exist.
  const known: MessageWindow = { rows: run(1, 9), older: true, newer: false };
  const over = rereadOver(known, { rows: run(3, 5), older: true, newer: true });
  expect(ids(over)).toEqual(ids(end(run(1, 9))));
  expect(over.newer).toBe(true);
});

test("a message an event named lands where it belongs, and nowhere else", () => {
  const window = end(run(5, 7));
  expect(ids(withRows(window, [row("008")]))).toEqual(["005", "006", "007", "008"]);
  // Another thread's, and one from before what has been read.
  expect(withRows(window, [row("009", { thread_root_id: "005" })])).toBe(window);
  expect(withRows(window, [row("002")])).toBe(window);
  // Looking at the past, the newest message is not next to anything on screen.
  const past = { ...window, newer: true };
  expect(withRows(past, [row("020")])).toBe(past);
});

test("a thread opens with the message it answers once it has been read that far back", () => {
  const root = row("001");
  const window = { ...end(run(5, 6)), root };
  expect(shownIn(window).map((one) => one.id)).toEqual(["005", "006"]);
  expect(shownIn({ ...window, older: false })[0]).toBe(root);
  const counted = withRows(window, [row("001", { reply_count: 3 })]);
  expect(counted.root?.reply_count).toBe(3);
});

function following(most = 100) {
  const asked: string[][] = [];
  const landed: string[] = [];
  let all = 0;
  let work: (ids: string[]) => Promise<string[]> = async (one) => one;
  const changes = new Changes<string>({
    read: (one) => {
      asked.push(one);
      return work(one);
    },
    land: (rows) => landed.push(...rows),
    readAll: async () => {
      all += 1;
    },
    most,
    waitMs: 1,
    retryMs: 5,
  });
  return {
    changes,
    asked,
    landed,
    all: () => all,
    answer: (next: typeof work) => {
      work = next;
    },
  };
}

test("a burst of events is one read, and what comes meanwhile is one more", async () => {
  const { changes, asked, landed, answer } = following();
  answer((one) => Bun.sleep(20).then(() => one));
  for (let i = 0; i < 90; i += 1) changes.touch(`m${i % 30}`);
  await Bun.sleep(8);
  expect(asked).toHaveLength(1);
  expect(asked[0]).toHaveLength(30);
  // A bot goes on writing while the first read is out: its last word is still read.
  for (let i = 0; i < 10; i += 1) changes.touch("bot");
  expect(changes.expects("bot")).toBe(true);
  await Bun.sleep(60);
  expect(asked.slice(1)).toEqual([["bot"]]);
  expect(landed.at(-1)).toBe("bot");
  expect(changes.expects("bot")).toBe(false);
  changes.stop();
});

test("more changes than are worth naming are one reading of what is on screen", async () => {
  const { changes, asked, all } = following(100);
  for (let i = 0; i < 1000; i += 1) changes.touch(`m${i}`);
  await Bun.sleep(20);
  expect(asked).toEqual([]);
  expect(all()).toBe(1);
  changes.stop();
});

test("a read that fails is made again, and nothing it was for is forgotten", async () => {
  const { changes, landed, answer } = following();
  answer(async () => {
    throw new TypeError("Failed to fetch");
  });
  changes.touch("m1");
  await Bun.sleep(6);
  answer(async (one) => one);
  changes.touch("m2");
  await Bun.sleep(40);
  expect(landed.sort()).toEqual(["m1", "m2"]);
  changes.stop();
});
