import { expect, test } from "bun:test";
import { redirectSearch, signInFirst } from "../src/lib/redirect.ts";

test("signing in comes back to the whole address, not only its path", () => {
  const first = signInFirst({
    pathname: "/acme/code/demo",
    searchStr: "?session=s1&file=src%2Fa.ts",
  });
  expect(first.to).toBe("/sign-in");
  // The sign-in page only honours what this lets through.
  expect(redirectSearch(first.search)).toEqual({
    redirect: "/acme/code/demo?session=s1&file=src%2Fa.ts",
  });
});
