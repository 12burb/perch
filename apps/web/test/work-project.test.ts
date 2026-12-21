import { expect, test } from "bun:test";
import { toProject, type WorkSearch } from "../src/work/planning.tsx";

test("changing project leaves behind what the last one's board was narrowed by", () => {
  const search: Required<WorkSearch> = {
    project: "a",
    cycle: "a-cycle",
    module: "a-module",
    view: "a-view",
    item: "a-item",
    layout: "list",
    intake: "1",
  };
  // How both the board's picker and the sidebar go there: over whatever the URL already says.
  const there: WorkSearch = { ...search, ...toProject("b") } as WorkSearch;
  expect(there).toEqual({ project: "b", layout: "list", intake: "1" });
});
