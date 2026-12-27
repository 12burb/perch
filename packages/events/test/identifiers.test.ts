import { describe, expect, test } from "bun:test";
import { identifiersIn } from "../src/identifiers.ts";

const names = (text: string) => identifiersIn(text).map((one) => one.identifier);

describe("Perch identifiers in a line of text (spec §1, §7.8)", () => {
  test("an item is named by its key and number, with item: in front or without", () => {
    expect(identifiersIn("can you look at NEST-123?")).toEqual([
      { identifier: "item:NEST-123", kind: "item", ref: "NEST-123" },
    ]);
    expect(names("item:nest-4 blocks (THE-SITE-12), says NEST-123.")).toEqual([
      "item:nest-4",
      "item:THE-SITE-12",
      "item:NEST-123",
    ]);
    // Somebody else's number, a branch, a version, a word, a date.
    const others = "https://x.test/NEST-1 perch/NEST-2-tidy NEST-3b covid-19 NEST- 2026-12-27";
    expect(names(others)).toEqual([]);
  });

  test("a link in the spec's form carries its workspace, and is asked for whole", () => {
    expect(identifiersIn("see perch://ws/nest/item/NEST-1.")).toEqual([
      {
        identifier: "perch://ws/nest/item/NEST-1",
        kind: "item",
        ref: "NEST-1",
        workspace: "nest",
      },
    ]);
    expect(names("perch://session/abcd perch://ws/nest/pr/42")).toEqual(["session:abcd"]);
  });

  test("they come in the order they were written, once each, without the sentence's full stop", () => {
    expect(names("NEST-1, then channel:general. Then session:abcd and NEST-1 again")).toEqual([
      "item:NEST-1",
      "channel:general",
      "session:abcd",
    ]);
  });
});
