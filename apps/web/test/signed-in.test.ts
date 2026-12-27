import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { createAuthClient } from "better-auth/react";
import { api } from "../src/lib/api.ts";
import type { authClient } from "../src/lib/auth-client.ts";
import { enter, signedIn } from "../src/lib/enter.ts";
import { meQuery, workspacesQuery } from "../src/lib/queries.ts";
import { refused, signInRefusal } from "../src/lib/refused.ts";

/**
 * Not being told is not being told no: while the api restarts, limits or cannot be reached, nobody
 * is sent to sign in, and nobody's password is called wrong.
 */

const get = spyOn(api, "GET");
afterEach(() => {
  get.mockReset();
});
afterAll(() => {
  get.mockRestore();
});

/** Better-auth's client, whose fetch answers as told. */
function auth(answer: () => Promise<Response>): () => ReturnType<typeof authClient.getSession> {
  const client = createAuthClient({
    basePath: "/api/auth",
    fetchOptions: { customFetchImpl: answer },
  });
  return () => client.getSession();
}

const here = { pathname: "/acme/home", searchStr: "?filter=x" };

/** An instance that is set up; `inside` when this tab has already read who it is. */
function client(inside: boolean) {
  const queries = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  queries.setQueryData(["instance"], { setup_complete: true });
  if (inside) {
    queries.setQueryData(meQuery.queryKey, { id: "u1" } as never);
    queries.setQueryData(workspacesQuery.queryKey, []);
  }
  return queries;
}

const outages: [string, () => Promise<Response>][] = [
  ["a proxy's 502", async () => new Response("<h1>Bad Gateway</h1>", { status: 502 })],
  ["a 429", async () => Response.json({ message: "Too many requests." }, { status: 429 })],
  ["no network", () => Promise.reject(new TypeError("Failed to fetch"))],
];

describe("going to a page", () => {
  test("somebody who is not signed in is sent to sign in, and back to where they were going", async () => {
    const nobody = auth(async () => Response.json(null));
    const sent = await enter(client(true), here, nobody).catch((thrown: unknown) => thrown);
    expect(sent).toMatchObject({
      options: { to: "/sign-in", search: { redirect: "/acme/home?filter=x" } },
    });
  });

  for (const [what, answer] of outages) {
    test(`${what} keeps the page somebody is on, and shows nobody the sign-in page`, async () => {
      const ask = auth(answer);
      expect(await enter(client(true), here, ask)).toMatchObject({
        me: { id: "u1" },
        workspaces: [],
      });
      // Whether Perch is set up is forgotten after some minutes on one page, and is not asked again.
      const later = client(true);
      later.removeQueries({ queryKey: ["instance"] });
      expect(await enter(later, here, ask)).toMatchObject({ me: { id: "u1" } });
      // Nothing is known yet in a tab that was just opened: an error to try again from.
      const thrown = await enter(client(false), here, ask).catch((error: unknown) => error);
      expect(thrown).toBeInstanceOf(Error);
      expect(get).not.toHaveBeenCalled();
      expect(await signedIn(ask).catch((error: unknown) => error)).toBeInstanceOf(Error);
    });
  }
});

describe("what a refused sign-in is called", () => {
  const wrong = () => "wrong password";
  const answer = (error: unknown) => refused(async () => ({ error }) as never, wrong);

  test("only an answer about the password says so", async () => {
    expect(await answer(null)).toBeNull();
    expect(await answer({ status: 401, code: "INVALID_EMAIL_OR_PASSWORD" })).toBe("wrong password");
    expect(await answer({ status: 429 })).toContain("Wait a minute");
    for (const status of [500, 502, 503, 504, 0, undefined]) {
      expect(await answer({ status })).toContain("did not answer");
    }
  });

  test("a sign-in refused for another reason than the password says that reason", async () => {
    const say = (error: unknown) => refused(async () => ({ error }) as never, signInRefusal);
    expect(await say({ status: 401, code: "INVALID_EMAIL_OR_PASSWORD" })).toContain("do not match");
    expect(await say({ status: 403, code: "INVALID_ORIGIN", message: "Invalid origin" })).toBe(
      "Invalid origin",
    );
    expect(await say({ status: 403 })).toBe("Something went wrong");
  });

  test("no network is an answer to the form as well, so that it can be sent again", async () => {
    const offline = () => Promise.reject(new TypeError("Failed to fetch"));
    expect(await refused(offline, wrong)).toContain("did not answer");
  });
});
