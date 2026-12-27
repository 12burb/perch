import { expect, test } from "bun:test";
import { passkeyHome } from "../src/lib/passkeys.ts";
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

test("a passkey is added where Perch has a name, which this machine's own address is not", () => {
  expect(passkeyHome({ hostname: "127.0.0.1", port: "3000" })).toBe("http://localhost:3000");
  expect(passkeyHome({ hostname: "[::1]", port: "" })).toBe("http://localhost");
  expect(passkeyHome({ hostname: "localhost", port: "3000" })).toBeNull();
  expect(passkeyHome({ hostname: "perch.example.com", port: "" })).toBeNull();
});
