import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { api } from "../src/lib/api.ts";
import { linkOf, releaseForSignOut, state, turnOn } from "../src/lib/push.ts";

/**
 * Sign-out releases this device's push subscription (A-wc-11): Perch forgets it while the session
 * still works, then the browser does, whatever Perch answered; and sign-out is never held up.
 * The browser's push objects are stand-ins; `bun test` has no service worker.
 */

type Calls = string[];

const scope = globalThis as Record<string, unknown>;
const saved = {
  window: Object.getOwnPropertyDescriptor(globalThis, "window"),
  navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  del: api.DELETE,
};

/** A browser with push, and a subscription (or none) in its worker. */
function browser(calls: Calls, subscribed: boolean): void {
  const subscription = {
    endpoint: "https://push.example.test/device-1",
    unsubscribe: async () => {
      calls.push("unsubscribe");
      return true;
    },
  };
  scope.window = { PushManager: class {}, Notification: class {} };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: {
      serviceWorker: {
        getRegistration: async () => ({
          pushManager: { getSubscription: async () => (subscribed ? subscription : null) },
        }),
      },
    },
  });
}

/** The api's DELETE as a stand-in that records what it was asked and answers as told. */
function deleteAnswers(calls: Calls, answer: () => Promise<unknown>): void {
  const stand = async (path: string, init: { body: { endpoint: string } }) => {
    calls.push(`DELETE ${path} ${init.body.endpoint}`);
    return answer();
  };
  api.DELETE = stand as unknown as typeof api.DELETE;
}

beforeEach(() => {
  api.DELETE = saved.del;
});

afterEach(() => {
  api.DELETE = saved.del;
  if (saved.window) Object.defineProperty(globalThis, "window", saved.window);
  else delete scope.window;
  if (saved.navigator) Object.defineProperty(globalThis, "navigator", saved.navigator);
});

describe("releaseForSignOut", () => {
  test("tells Perch to forget the device, then the browser", async () => {
    const calls: Calls = [];
    browser(calls, true);
    deleteAnswers(calls, async () => ({ response: new Response(null, { status: 204 }) }));
    await releaseForSignOut();
    expect(calls).toEqual([
      "DELETE /api/me/push-subscriptions https://push.example.test/device-1",
      "unsubscribe",
    ]);
  });

  test("the browser forgets the device even when Perch cannot be reached, and nothing throws", async () => {
    const calls: Calls = [];
    browser(calls, true);
    deleteAnswers(calls, async () => {
      throw new TypeError("network down");
    });
    await releaseForSignOut();
    expect(calls).toEqual([
      "DELETE /api/me/push-subscriptions https://push.example.test/device-1",
      "unsubscribe",
    ]);
  });

  test("a device with no subscription has nothing to release", async () => {
    const calls: Calls = [];
    browser(calls, false);
    deleteAnswers(calls, async () => ({ response: new Response(null, { status: 204 }) }));
    await releaseForSignOut();
    expect(calls).toEqual([]);
  });

  test("a browser without push is left alone", async () => {
    const calls: Calls = [];
    deleteAnswers(calls, async () => ({ response: new Response(null, { status: 204 }) }));
    await releaseForSignOut();
    expect(calls).toEqual([]);
  });
});

describe("turning notifications on", () => {
  const spies = [spyOn(api, "GET"), spyOn(api, "POST")] as const;
  const [get, post] = spies;
  afterEach(() => {
    for (const spy of spies) spy.mockReset();
  });
  afterAll(() => {
    for (const spy of spies) spy.mockRestore();
  });

  /** How often the browser made a subscription. */
  let times = 0;
  /** A browser that subscribes when it is asked, and forgets when it is told. */
  function willing(): void {
    let subscription: unknown = null;
    times = 0;
    const made = {
      endpoint: "https://push.example.test/device-1",
      getKey: () => new Uint8Array([1, 2]).buffer,
      unsubscribe: async () => {
        subscription = null;
        return true;
      },
    };
    const pushManager = {
      getSubscription: async () => subscription,
      subscribe: async () => {
        times += 1;
        subscription = made;
        return made;
      },
    };
    const Notification = { permission: "granted", requestPermission: async () => "granted" };
    scope.window = { PushManager: class {}, Notification };
    scope.Notification = Notification;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: { serviceWorker: { register: async () => ({ pushManager }), ready: true } },
    });
  }
  afterEach(() => {
    delete scope.Notification;
  });

  test("a subscription Perch did not get is not one, and the next try can be", async () => {
    willing();
    const ok = (data: unknown) =>
      ({ data, response: new Response(null, { status: 200 }) }) as never;
    const kept: { endpoint: string }[] = [];
    get.mockImplementation((async (path: string) =>
      ok(path.endsWith("push-key") ? { public_key: "AAAA" } : { subscriptions: kept })) as never);
    post.mockResolvedValue({ error: "no", response: new Response(null, { status: 502 }) } as never);
    expect(await turnOn().catch((error: unknown) => error)).toBeInstanceOf(Error);
    expect(await state()).toBe("off");
    post.mockImplementation((async (_path: string, init: { body: { endpoint: string } }) => {
      kept.push(init.body);
      return ok({});
    }) as never);
    expect(await turnOn()).toBe("on");
    expect(await state()).toBe("on");
    // Perch lost it, or has it as somebody else's: nothing comes here, and turning it on mends that
    // with a new one, since the old may be one its push service has given up.
    kept.length = 0;
    expect(await state()).toBe("off");
    const before = times;
    expect(await turnOn()).toBe("on");
    expect(times).toBe(before + 1);
    expect(await state()).toBe("on");
    // Perch does not answer: what the browser says is all there is.
    get.mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await state()).toBe("on");
  });
});

test("what a note links to is a path and its query, apart", () => {
  expect(linkOf("/nest/home/c?message=m")).toEqual({
    to: "/nest/home/c",
    search: { message: "m" },
  });
  expect(linkOf("/nest/home")).toEqual({ to: "/nest/home", search: {} });
  // A port stays a number, as it is when the address bar is read, and a card's name is a place.
  expect(linkOf("/nest/code/site?view=preview&port=3000")).toEqual({
    to: "/nest/code/site",
    search: { view: "preview", port: 3000 },
  });
  expect(linkOf("/nest/settings#bot-1")).toEqual({
    to: "/nest/settings",
    search: {},
    hash: "bot-1",
  });
});
