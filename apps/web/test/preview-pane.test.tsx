import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  environmentManager,
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act } from "react";
import { PreviewPane } from "../src/code/preview-pane.tsx";
import { api } from "../src/lib/api.ts";
import { fire, type Mounted, mount } from "./mini-dom.ts";

/**
 * The Preview tab and the origin previews run on (ADR-0197), which is never the page's own: how a
 * member stays let in there while the tab is open, and what the tab does when it cannot be reached.
 * The page these tests are on is http://perch.test.
 */

const MINUTE = 60_000;
/** A ticket's life (TICKET_MS in @perch/preview). */
const TICKET_MS = 15 * MINUTE;

/** Where the api says the preview is, and whether this browser reaches it. */
let address = "";
let reachable = true;
/** Tickets are numbered: every listing has a newer one, as the api's do. */
let minted = 0;
/** What the pane asked the preview's origin for. */
let asked: { at: number; url: URL; init: RequestInit }[] = [];

/** What the pane does every so often, on a clock these tests move. Every other timer is real. */
let now = 0;
const intervals = new Set<{ run: () => void; every: number; due: number }>();

const realTimers = { setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
const realFetch = globalThis.fetch;
const realGet = api.GET;

beforeEach(() => {
  // Nothing is asked again on a server, and that is what a process with no window is taken for.
  environmentManager.setIsServer(() => false);
  reachable = true;
  minted = 0;
  asked = [];
  Reflect.set(api, "GET", async (path: string) => {
    if (!path.endsWith("/previews")) return { data: { channels: [] }, response: new Response() };
    minted += 1;
    const port = {
      port: 5173,
      url: address,
      runner_id: "r",
      configured: true,
      ticket: `ticket-${minted}`,
    };
    const config = { command: null, port: 5173, path: "/", routes: [] };
    return { data: { ports: [port], shares: [], config }, response: new Response(null) };
  });
  Reflect.set(globalThis, "fetch", async (url: string, init: RequestInit = {}) => {
    asked.push({ at: now, url: new URL(url), init });
    if (!reachable) throw new TypeError("Failed to fetch");
    return new Response(null);
  });
  now = 0;
  intervals.clear();
  Reflect.set(globalThis, "setInterval", (run: () => void, every: number) => {
    const interval = { run, every, due: now + every };
    intervals.add(interval);
    return interval;
  });
  Reflect.set(globalThis, "clearInterval", (interval: never) => intervals.delete(interval));
});

afterEach(() => {
  for (const [name, real] of Object.entries(realTimers)) Reflect.set(globalThis, name, real);
  environmentManager.setIsServer(() => true);
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
  Reflect.set(globalThis, "fetch", realFetch);
  Reflect.set(api, "GET", realGet);
});

/** Lets time pass, and what it sets off be answered and drawn. */
async function pass(ms: number, step = 10_000): Promise<void> {
  for (const end = now + ms; now < end; ) {
    now = Math.min(now + step, end);
    await act(async () => {
      for (const one of intervals) {
        if (one.due > now) continue;
        while (one.due <= now) one.due += one.every;
        one.run();
      }
      await Bun.sleep(1);
    });
  }
}

async function open(at: string): Promise<Mounted> {
  address = at;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
  const pane = await mount(
    <QueryClientProvider client={client}>
      <PreviewPane workspaceId="w" projectId="p" projectName="Site" port={5173} onPort={() => {}} />
    </QueryClientProvider>,
  );
  await pass(3, 1);
  return pane;
}

const frameOf = (pane: Mounted) => pane.all("iframe")[0];
const framed = (pane: Mounted) => frameOf(pane) !== undefined;
const srcOf = (pane: Mounted) => new URL(frameOf(pane)?.getAttribute("src") ?? "about:blank");
const handedOver = () => asked.filter((one) => one.url.pathname.endsWith("/__perch/ticket"));

test("on a hostname of its own, a member stays let in for as long as the tab is open", async () => {
  for (const [at, path] of [
    ["https://previews.example.dev/p/w/5173/start", "/p/w/5173/__perch/ticket"],
    ["http://5173--nest.previews.perch.test/start", "/__perch/ticket"],
  ] as const) {
    asked = [];
    const opened = now;
    const pane = await open(at);
    const frame = frameOf(pane);
    const src = srcOf(pane).href;
    await pass(TICKET_MS);
    // Behind another window, where the listing is not asked for: the page is still being changed.
    focusManager.setFocused(false);
    await pass(2 * TICKET_MS);
    focusManager.setFocused(undefined);
    const handed = handedOver();
    // Never as long as a ticket lasts without a newer one, each with its cookie for that origin.
    const times = [opened, ...handed.map((one) => one.at), now];
    const gaps = times.slice(1).map((time, n) => time - (times[n] ?? 0));
    expect(Math.max(...gaps), at).toBeLessThan(TICKET_MS / 2);
    for (const { url, init } of handed) {
      expect(url.origin).toBe(new URL(at).origin);
      expect(url.pathname).toBe(path);
      expect(init).toMatchObject({ mode: "no-cors", credentials: "include" });
    }
    const tickets = handed.map((one) => one.url.searchParams.get("perch_preview"));
    expect(new Set(tickets).size).toBe(tickets.length);
    // The page itself is left alone.
    expect(frameOf(pane) === frame).toBe(true);
    expect(srcOf(pane).href).toBe(src);

    // And no longer than that: nothing goes on once the tab is closed.
    const last = asked.length;
    await pane.unmount();
    await pass(TICKET_MS, MINUTE);
    expect(asked).toHaveLength(last);
  }
});

test("on Perch's own host the session does that, and there is nothing to hand over", async () => {
  const pane = await open("http://perch.test:7373/p/w/5173/");
  await pass(TICKET_MS);
  expect(framed(pane)).toBe(true);
  expect(handedOver()).toEqual([]);
  await pane.unmount();
});

test("the way out to a tab of its own has a ticket that still opens it", async () => {
  const pane = await open("https://previews.example.dev/p/w/5173/");
  await pass(TICKET_MS);
  const link = pane.all("a").find((one) => one.getAttribute("target") === "_blank");
  const ticket = new URL(link?.getAttribute("href") ?? "").searchParams.get("perch_preview");
  expect(ticket).toBe(`ticket-${minted}`);
  await pane.unmount();
});

/** The network goes away and comes back, as it does when a laptop wakes. */
async function blink(): Promise<void> {
  await act(async () => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await Bun.sleep(1);
  });
}

test("a preview that is showing is not taken away for a moment without a network", async () => {
  const pane = await open("https://previews.example.dev/p/w/5173/");
  const frame = frameOf(pane);
  expect(framed(pane)).toBe(true);
  reachable = false;
  await blink();
  await pass(MINUTE);
  reachable = true;
  await pass(MINUTE);
  // The same element: whatever was typed or open in the page is still there.
  expect(frameOf(pane) === frame).toBe(true);
  expect(pane.text()).not.toContain("cannot reach");

  // Whoever reloads asks for the page again, and is told when it is not there.
  reachable = false;
  await fire(
    pane.all("button").find((one) => one.getAttribute("aria-label") === "Reload"),
    "onClick",
  );
  await pass(1_000);
  expect(framed(pane)).toBe(false);
  expect(pane.text()).toContain("cannot reach");
  await pane.unmount();
});

test("a preview that comes within reach is opened with a ticket that is still good", async () => {
  reachable = false;
  const pane = await open("https://previews.example.dev/p/w/5173/");
  expect(framed(pane)).toBe(false);
  await pass(2 * TICKET_MS);
  reachable = true;
  // The next look is within seconds: whoever publishes the port is looking at this tab.
  await pass(10_000);
  const mintedBy = Number(srcOf(pane).searchParams.get("perch_preview")?.replace("ticket-", ""));
  expect(mintedBy).toBeGreaterThan(minted - 5);
  await pane.unmount();
});

test("what to look at is the port on Perch's own host, and the name on another", async () => {
  reachable = false;
  const hintAt = async (at: string) => {
    const pane = await open(at);
    const alert = pane.all("div").find((one) => one.getAttribute("role") === "alert");
    const [says, hint] = alert?.childNodes.map((node) => node.textContent) ?? [];
    expect(says).toContain(new URL(at).origin);
    await pane.unmount();
    return hint;
  };
  const beside = await hintAt("https://perch.test:7373/p/w/5173/");
  expect(beside).toContain("port 7373 is published");
  // The port is Perch's and speaks plain http, which a proxy's https address does not lead to.
  expect(beside).toContain("PERCH_PREVIEW_URL");
  for (const at of [
    "https://previews.example.dev/p/w/5173/",
    "http://5173--nest.previews.perch.test:3000/",
  ]) {
    const named = await hintAt(at);
    expect(named).toContain(new URL(at).hostname);
    expect(named).toContain("DNS");
    expect(named).not.toMatch(/port|443|3000/);
  }
});
