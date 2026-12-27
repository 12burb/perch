import { expect, test } from "bun:test";
import { connectOutcome, returnedTo } from "../src/lib/connect-outcome.ts";

/** Back from a provider's page: to the workspace it was started in, whatever was opened since. */
test("the outcome goes to the settings of the workspace it is about", () => {
  const [a, b] = [
    { id: "019b52a1-0000-7000-8000-00000000000a", slug: "a" },
    { id: "019b52a1-0000-7000-8000-00000000000b", slug: "b" },
  ];
  const back = connectOutcome({ connected: "github", workspace: a.id });
  expect(back).toEqual({ connected: "github", workspace: a.id });
  expect(returnedTo([b, a], back.workspace, "b")).toBe(a);
  // One this person is not in, or none: the last one they opened, then the first.
  expect(returnedTo([a, b], "019b52a1-0000-7000-8000-0000000000ff", "b")).toBe(b);
  expect(returnedTo([a, b], undefined, "b")).toBe(b);
  expect(returnedTo([a, b], undefined, "gone")).toBe(a);
  expect(returnedTo([], a.id, null)).toBeUndefined();
  expect(connectOutcome({ error: "no", workspace: 7 })).toEqual({ error: "no" });
});
