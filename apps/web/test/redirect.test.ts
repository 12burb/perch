import { expect, test } from "bun:test";
import { passkeyHome } from "../src/lib/passkeys.ts";
import { redirectSearch, safeRedirect, signInFirst } from "../src/lib/redirect.ts";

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

/**
 * Where somebody goes after signing in is read from the address, which anybody can write. What a
 * browser does with an address is what decides, so each accepted one is resolved as a browser would.
 */
test("the address to go to after signing in is only ever a path of this app", () => {
  const home = "https://perch.example";
  const accepted = [
    "/",
    "/acme/home",
    "/acme/code/demo?session=s1&file=src%2Fa.ts#L10",
    "/invite/inv_abc",
    "/acme/home?next=https://elsewhere.example/",
    "/acme/%2F%2Felsewhere.example",
    "/%09/elsewhere.example",
    "/ä/b c",
  ];
  for (const value of accepted) {
    expect(safeRedirect(value)).toBe(value);
    const to = new URL(value, home);
    expect(to.origin).toBe(home);
    expect(to.pathname.startsWith("//")).toBe(false);
  }
  const refused: unknown[] = [
    "https://elsewhere.example/x",
    "javascript:alert(1)",
    "elsewhere.example",
    "",
    "//elsewhere.example/x",
    "///elsewhere.example/x",
    "/\\elsewhere.example/x",
    "\\\\elsewhere.example/x",
    "/acme\\home",
    // A browser drops these before it reads the address.
    "/\t/elsewhere.example/x",
    "/\n/elsewhere.example/x",
    "/\r/elsewhere.example/x",
    "\t//elsewhere.example/x",
    " //elsewhere.example/x",
    "/\u0000/elsewhere.example/x",
    "/acme/\u007fhome",
    // Its own address, but one whose path would be another site's to whoever reads it next.
    "/.//elsewhere.example/x",
    "/acme/..//elsewhere.example/x",
    "/%2e//elsewhere.example/x",
    // Not an address at all, and not a string.
    ["/acme/home"],
    { toString: () => "/acme/home" },
    1,
    null,
    undefined,
  ];
  for (const value of refused) {
    expect({ value, to: safeRedirect(value) }).toEqual({ value, to: undefined });
    expect(redirectSearch({ redirect: value })).toEqual({});
  }
});

test("a passkey is added where Perch has a name, which this machine's own address is not", () => {
  expect(passkeyHome({ hostname: "127.0.0.1", port: "3000" })).toBe("http://localhost:3000");
  expect(passkeyHome({ hostname: "[::1]", port: "" })).toBe("http://localhost");
  expect(passkeyHome({ hostname: "localhost", port: "3000" })).toBeNull();
  expect(passkeyHome({ hostname: "perch.example.com", port: "" })).toBeNull();
});
