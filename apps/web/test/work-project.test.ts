import { expect, test } from "bun:test";
import type { CycleRow } from "../src/lib/queries.ts";
import { documentOf, storedIn } from "../src/work/description.tsx";
import type { Person } from "../src/work/people.ts";
import { toProject, type WorkSearch } from "../src/work/planning.tsx";
import { readQuickAdd } from "../src/work/quick-add.ts";

test("changing project leaves behind what the last one's board was narrowed by", () => {
  const search: Required<WorkSearch> = {
    project: "a",
    cycle: "a-cycle",
    module: "a-module",
    view: "a-view",
    item: "a-item",
    layout: "list",
    intake: "1",
    q: "a word",
    month: "2026-03",
  };
  // How both the board's picker and the sidebar go there: over whatever the URL already says.
  const there: WorkSearch = { ...search, ...toProject("b") } as WorkSearch;
  expect(there).toEqual({ project: "b", layout: "list", intake: "1", month: "2026-03" });
});

test("quick-add reads who, how urgent and which cycle, and leaves the rest a title", () => {
  const dawn: Person = { type: "bot", id: "b", name: "Dawn", handle: "dawn" };
  const cycle = (id: string, name: string, status = "planned") =>
    ({ id, name, status }) as CycleRow;
  const cycles = [cycle("old", "Cycle 12", "closed"), cycle("c", "Cycle 12"), cycle("s", "Spring")];
  const read = (line: string) => {
    const { assignee, cycle: at, ...rest } = readQuickAdd(line, [dawn], cycles);
    return { ...rest, who: assignee?.id, at: at?.id };
  };
  const all = { title: "fix login redirect", unknown: [], who: "b", priority: 1, at: "c" };
  expect(read("fix login redirect @dawn p1 cycle:12")).toEqual(all);
  expect(read("  P1 fix login @DAWN redirect cycle:Cycle-12 ")).toEqual(all);
  // A word that only looks like one is a word, and is said.
  const other = read("move @tiptap/react to p5 for @nobody in cycle:99, p2 parser p1");
  expect(other).toEqual({
    title: "move @tiptap/react to p5 for @nobody in cycle:99, parser p1",
    unknown: ["@nobody", "cycle:99,"],
    who: undefined,
    priority: 2,
    at: undefined,
  });
  expect(read("p1").title).toBe("");
});

test("a description the editor cannot draw is shown as its words", () => {
  const text = (words: string) => ({ type: "text", text: words });
  const paragraph = { type: "paragraph", content: [text("Twigs")] };
  const good = { type: "doc" as const, content: [paragraph] };
  expect(storedIn({ description: "Twigs", description_doc: good })).toBe(good);
  for (const content of [[{ type: "table", content: [paragraph] }], [text("Twigs")], "Twigs", []]) {
    const description_doc = { type: "doc" as const, content };
    const shown = storedIn({ description: "Twigs", description_doc });
    expect(shown).toEqual(documentOf("Twigs"));
  }
  expect(storedIn({ description: "Twigs", description_doc: null })).toEqual(documentOf("Twigs"));
});
