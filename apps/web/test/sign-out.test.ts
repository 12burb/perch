import { afterAll, expect, test } from "bun:test";
import { createAuthClient } from "better-auth/react";
import type { authClient } from "../src/lib/auth-client.ts";
import { endSession } from "../src/lib/end-session.ts";
import { signInSearch } from "../src/lib/redirect.ts";
import { signOutHere } from "../src/lib/sign-out.ts";

/** Signing out: nothing of the person stays, and it only looks done when Perch said that it is. */

const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  },
});
afterAll(() => {
  if (before) Object.defineProperty(globalThis, "localStorage", before);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

/** Better-auth's own client, whose fetch answers as told: it reports a failure and does not throw. */
function auth(answer: () => Promise<Response>): () => ReturnType<typeof authClient.signOut> {
  const client = createAuthClient({
    basePath: "/api/auth",
    fetchOptions: { customFetchImpl: answer },
  });
  return () => client.signOut();
}

const answers: [string, () => Promise<Response>, string][] = [
  ["that it is done", async () => Response.json({ success: true }), "/sign-in"],
  ["a 500", async () => Response.json({}, { status: 500 }), "/sign-in?still=in"],
  ["a proxy's 502", async () => new Response("Bad Gateway", { status: 502 }), "/sign-in?still=in"],
  ["nothing", () => Promise.reject(new TypeError("Failed to fetch")), "/sign-in?still=in"],
];
for (const [what, answer, leads] of answers) {
  test(`signing out, answered with ${what}, leads to ${leads}`, async () => {
    store.set("perch.draft.dana/channel-1", "between you and me");
    store.set("perch.draft.robin/channel-1", "mine");
    const done: string[] = [];
    await signOutHere("dana", () => done.push("forgotten"), {
      release: async () => void done.push("released"),
      hangUp: () => void done.push("hung up"),
      end: () => endSession(auth(answer)),
      go: (path) => void done.push(path),
    });
    // The device lets go while the session still works, and the page is left last.
    expect(done).toEqual(["released", "hung up", "forgotten", leads]);
    expect([...store.keys()]).toEqual(["perch.draft.robin/channel-1"]);
  });
}

test("the sign-in page takes the one word that says so, and nothing else for it", () => {
  expect(signInSearch({ still: "in", redirect: "/nest/home" })).toEqual({
    still: "in",
    redirect: "/nest/home",
  });
  expect(signInSearch({ still: "<b>" })).toEqual({});
});
