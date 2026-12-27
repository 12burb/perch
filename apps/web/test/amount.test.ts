import { expect, test } from "bun:test";
import { readAmount } from "../src/lib/amount.ts";

/** A limit somebody typed is the limit they meant, or an error: never no limit. */
test("an amount is read in the notation it was typed in", () => {
  const read: [string, number][] = [
    ["5", 5],
    ["2,5", 2.5],
    ["2.5", 2.5],
    [" 2,50 ", 2.5],
    [",5", 0.5],
    ["0.125", 0.125],
    ["0,0005", 0.0005],
    ["1,234.50", 1234.5],
    ["1.234,50", 1234.5],
    ["1 234,5", 1234.5],
    ["1\u202f234,5", 1234.5],
    ["1'234.5", 1234.5],
    ["1,234,567", 1234567],
    ["0", 0],
  ];
  for (const [typed, amount] of read) {
    for (const locale of ["en-US", "de-DE"]) {
      expect({ typed, amount: readAmount(typed, locale) }).toEqual({ typed, amount });
    }
  }
  // The one text that says two things goes by the person's language.
  expect(readAmount("1,234", "en-US")).toBe(1234);
  expect(readAmount("1,234", "de-DE")).toBe(1.234);
  expect(readAmount("1.234", "de-DE")).toBe(1234);
  expect(readAmount("1.234", "en-US")).toBe(1.234);
});

test("an empty box and one that cannot be read are two answers", () => {
  for (const empty of ["", "  "]) expect(readAmount(empty)).toBeNull();
  const unreadable = ["abc", "$5", "5 dollars", "-1", "1e3", "Infinity", "1,2,3", "1.2.3"];
  for (const typed of [...unreadable, "12 34", "1,23.4", "1.234.5", "5,", "0x10", "٢٫٥"]) {
    expect({ typed, amount: readAmount(typed) }).toEqual({ typed, amount: undefined });
  }
});
