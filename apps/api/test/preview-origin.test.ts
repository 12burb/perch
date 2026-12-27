import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mintPreviewTicket, type PreviewTicket } from "@perch/preview";
import { type PreviewWorld, startPreviewWorld, until } from "./fixtures/preview-world.ts";

/**
 * Path mode has an origin of its own (ADR-0197). A previewed page is somebody's program running in
 * the viewer's browser, so it must never run where Perch's own pages do: these tests ask for a
 * preview the way the web app does, at the address the api gives, and check what is served there and
 * what is not.
 */

let world: PreviewWorld;
let booted: PreviewWorld["booted"];
/** Perch's own listener, and the origin the api gives preview addresses on. */
let base = "";
let previews = "";
let cookie = "";
let ws = "";
let devPort = 0;

beforeAll(async () => {
  world = await startPreviewWorld();
  ({ base, booted, cookie, devPort, previews, ws } = world);
}, 60_000);

afterAll(async () => {
  await world.stop();
});

describe("a path preview runs on an origin of its own", () => {
  test("the address the api gives is not on Perch's origin, and the page is there", async () => {
    expect(previews).not.toBe(base);
    // The same host, so the same site: the browser goes on sending the cookies that let a member in.
    expect(new URL(previews).hostname).toBe("localhost");
    const page = await fetch(`${previews}/p/${ws}/${devPort}/`, { headers: { cookie } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("hello from the dev server");
  });

  test("Perch's own listener serves none of it: a navigation is sent on, the rest is refused", async () => {
    const path = `/p/${ws}/${devPort}/index.html?tab=1`;
    for (const headers of [
      { cookie, "sec-fetch-mode": "navigate" },
      // An older browser, or one on plain http, does not say; a link still has to work.
      { cookie } as Record<string, string>,
    ]) {
      const moved = await fetch(`${base}${path}`, { headers, redirect: "manual" });
      expect(moved.status).toBe(302);
      expect(moved.headers.get("location")).toBe(`${previews}${path}`);
      expect(await moved.text()).not.toContain("hello from the dev server");
    }
    const asked: RequestInit[] = [
      { headers: { cookie, "sec-fetch-mode": "cors" } },
      { headers: { cookie, "sec-fetch-mode": "no-cors" } },
      { headers: { cookie }, method: "POST", body: "x" },
    ];
    for (const init of asked) {
      const refused = await fetch(`${base}${path}`, { ...init, redirect: "manual" });
      expect(refused.status).toBe(403);
      expect(await refused.text()).not.toContain("hello from the dev server");
    }
    const upgrade = await fetch(`${base}/p/${ws}/${devPort}/hmr`, {
      headers: { cookie, connection: "Upgrade", upgrade: "websocket" },
      redirect: "manual",
    });
    expect(upgrade.status).toBe(403);
  });

  test("and the preview listener serves nothing else of Perch, whatever the Host", async () => {
    for (const host of [new URL(previews).host, "127.0.0.1:1", "perch.localhost"]) {
      for (const path of [
        "/",
        "/api/me",
        "/api/health",
        "/api/auth/get-session",
        "/mcp/x",
        "/v1/models",
      ]) {
        const res = await fetch(`${previews}${path}`, { headers: { cookie, host } });
        expect(res.status, `${host} ${path}`).toBe(404);
        expect(await res.text()).not.toContain("wren-origin@perch.test");
      }
      const wrote = await fetch(`${previews}/api/workspaces`, {
        method: "POST",
        headers: { cookie, host, origin: previews, "content-type": "application/json" },
        body: JSON.stringify({ name: "Made by a preview page" }),
      });
      expect(wrote.status).toBe(404);
    }
    const mine = await world.call<{ workspaces: { name: string }[] }>("/api/workspaces", cookie);
    expect(mine.body.workspaces.map((one) => one.name)).toEqual(["Origin Nest"]);
    // A name that is not this instance's is refused there as it is on Perch's own listener.
    const rebound = await fetch(`${previews}/p/${ws}/${devPort}/`, {
      headers: { cookie, host: "attacker.example" },
    });
    expect(rebound.status).toBe(403);
  });

  test("a dev server's answer reaches no cookie of Perch's, and only its own path", async () => {
    const answer = await fetch(`${previews}/p/${ws}/${devPort}/plant`, { headers: { cookie } });
    expect(answer.status).toBe(200);
    // Every port of a host shares its cookies, so a name Perch reads is dropped and the rest stay
    // with the preview they came from.
    const at = `/p/${ws}/${devPort}`;
    expect(answer.headers.getSetCookie()).toEqual([`theme=dark; Path=${at}; HttpOnly`]);
    expect(answer.headers.get("service-worker-allowed")).toBeNull();
    expect(answer.headers.get("clear-site-data")).toBeNull();
    // And comes back to it, by itself: what let the viewer in is Perch's.
    for (const [sent, kept] of [
      [cookie, null],
      [`${cookie}; theme=dark`, "theme=dark"],
    ] as const) {
      const seen = await fetch(`${previews}${at}/whoami`, { headers: { cookie: sent } });
      expect(await seen.json()).toEqual({ cookie: kept });
    }
  });

  test("nothing is served one level up from a preview, where the others are", async () => {
    // A script there would be in the directory all of a workspace's previews share, which is as far
    // as a service worker may reach; and a page's relative links would leave its preview.
    const before = world.asked.length;
    const headers: Record<string, string> = { cookie };
    const at = `/p/${ws}/${devPort}`;
    for (const [asked, init, to] of [
      [at, { headers }, at],
      [at, { headers, method: "POST" }, at],
      [at, { headers: { ...headers, "service-worker": "script" } }, at],
      // A port spelled another way is no other address.
      [`/p/${ws}/05173`, { headers }, `/p/${ws}/5173`],
    ] as [string, RequestInit, string][]) {
      const res = await fetch(`${previews}${asked}?a=1&b=%2F`, { ...init, redirect: "manual" });
      expect(res.status, asked).toBe(308);
      expect(res.headers.get("location")).toBe(`${to}/?a=1&b=%2F`);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe("");
    }
    expect(world.asked.slice(before)).toEqual([]);
    const followed = await fetch(`${previews}${at}?a=1`, { headers });
    expect(followed.status).toBe(200);
    expect(world.asked.slice(before)).toEqual(["/?a=1"]);
  });
});

describe("getting in without Perch's cookie", () => {
  /** The listing as the Preview tab has it: an address, and a ticket for it. */
  async function ticket(): Promise<string> {
    return (await world.list()).ports.find((one) => one.port === devPort)?.ticket ?? "";
  }

  /** The same ticket with this much of its life left. */
  async function aged(left: number): Promise<string> {
    const [body = ""] = (await ticket()).split(".");
    const claims = JSON.parse(Buffer.from(body, "base64url").toString()) as PreviewTicket;
    return mintPreviewTicket(booted.env.sessionSecret, { ...claims, exp: Date.now() + left });
  }

  test("the tab's ticket is let in once and kept for that preview alone", async () => {
    const at = `/p/${ws}/${devPort}`;
    const opened = await fetch(`${previews}${at}/?perch_preview=${await ticket()}`);
    expect(opened.status).toBe(200);
    // A member's pane: the page has the inspector in it, on the preview's own origin.
    expect(await opened.text()).toContain(`${at}/__perch/inspector.js`);
    const [kept = "", ...more] = opened.headers.getSetCookie();
    expect(more).toEqual([]);
    expect(kept).toStartWith("perch_preview_ticket=");
    expect(kept).toContain(`; Path=${at};`);
    expect(kept).toContain("; HttpOnly; SameSite=Lax; ");
    const jar = kept.split(";")[0] ?? "";
    const next = await fetch(`${previews}${at}/next`, { headers: { cookie: jar } });
    expect(next.status).toBe(200);
    // It is a ticket for one port, and nothing at all to Perch.
    const other = await fetch(`${previews}/p/${ws}/${devPort + 1}/`, { headers: { cookie: jar } });
    expect(other.status).toBe(404);
    const me = await fetch(`${base}/api/me`, { headers: { cookie: jar } });
    expect(me.status).toBe(403);
    expect((await fetch(`${previews}${at}/`)).status).toBe(404);
  });

  test("a tab that stays open hands over a newer ticket, and the dev server is not asked", async () => {
    const at = `/p/${ws}/${devPort}`;
    const newest = await ticket();
    const before = world.asked.length;
    const renewed = await fetch(`${previews}${at}/__perch/ticket?perch_preview=${newest}`);
    expect(renewed.status).toBe(204);
    expect(renewed.headers.getSetCookie().join()).toStartWith(
      `perch_preview_ticket=${newest}; Path=${at};`,
    );
    // It lets nobody in who was not: no ticket, or one that is over.
    expect((await fetch(`${previews}${at}/__perch/ticket`)).status).toBe(404);
    const over = await fetch(`${previews}${at}/__perch/ticket?perch_preview=${await aged(-1)}`);
    expect(over.status).toBe(404);
    expect(world.asked.slice(before)).toEqual([]);
  });

  test("a page that reloads itself is let in by the newer of its two tickets, and keeps it", async () => {
    const at = `${previews}/p/${ws}/${devPort}`;
    const cookie = `perch_preview_ticket=${await ticket()}`;
    // Its address still has the ticket it was opened with: over by now, or nearly.
    for (const left of [-1, 60_000]) {
      const again = await fetch(`${at}/?perch_preview=${await aged(left)}`, {
        headers: { cookie },
      });
      expect(again.status, `${left} ms left`).toBe(200);
      expect(again.headers.getSetCookie()).toEqual([]);
    }
    // The other way round it is the tab that opened it anew.
    const old = `perch_preview_ticket=${await aged(60_000)}`;
    const newest = await ticket();
    const opened = await fetch(`${at}/?perch_preview=${newest}`, { headers: { cookie: old } });
    expect(opened.headers.getSetCookie().join()).toContain(newest);
  });

  test("on a hostname of its own, behind TLS, the ticket survives the frame", async () => {
    const port = Number(new URL(previews).port);
    // What PERCH_PREVIEW_URL makes of it: the api itself still hears plain http from the proxy.
    booted.previews.listening(port, "https://previews.example.dev");
    try {
      const opened = await fetch(
        `${previews}/p/${ws}/${devPort}/?perch_preview=${await ticket()}`,
        { headers: { host: "previews.example.dev" } },
      );
      expect(opened.status).toBe(200);
      expect(opened.headers.getSetCookie().join()).toMatch(
        /; HttpOnly; SameSite=None; Expires=[^;]+; Secure; Partitioned$/,
      );
      // On Perch's own host the frame is same-site, and the cookie goes nowhere else.
      booted.previews.listening(port, "https://localhost:8443");
      const beside = await fetch(`${previews}/p/${ws}/${devPort}/?perch_preview=${await ticket()}`);
      expect(beside.headers.getSetCookie().join()).toMatch(
        /; HttpOnly; SameSite=Lax; Expires=[^;]+; Secure$/,
      );
    } finally {
      booted.previews.listening(port, previews);
    }
  });

  test("an app that signs people in with a token of its own does not sign the viewer out", async () => {
    // The page asks its own server with its own bearer, and the browser adds the viewer's session.
    const headers = { cookie, authorization: "Bearer app-jwt" };
    const asked = await fetch(`${previews}/p/${ws}/${devPort}/whoami`, { headers });
    expect(asked.status).toBe(200);
    // On Perch's own address a bearer is the caller, and that one is nobody.
    expect((await fetch(`${base}/api/me`, { headers })).status).toBe(403);
  });

  test("Perch opened by this machine's other name shows its previews by that name too", async () => {
    // To a browser these are two sites: over plain http the frame's cookie would not be kept.
    for (const name of ["127.0.0.1", "localhost"]) {
      const headers = { cookie, host: `${name}:${new URL(base).port}` };
      const { ports } = (await (await fetch(`${base}${world.listing}`, { headers })).json()) as {
        ports: { port: number; url: string }[];
      };
      const at = new URL(ports.find((one) => one.port === devPort)?.url ?? "");
      expect(at.origin).toBe(`http://${name}:${new URL(previews).port}`);
      // The inspector answers the page around it, and nobody else.
      const path = `${previews}/p/${ws}/${devPort}/__perch/inspector.js?nonce=n`;
      const client = await fetch(path, { headers: { cookie, host: at.host } });
      const own = new URL(booted.env.publicUrl);
      expect(await client.text()).toContain(`"${own.protocol}//${name}:${own.port}"`);
      // And a page whose policy allows inline scripts lets it in by the address the browser has for it.
      const strict = await fetch(`${previews}/p/${ws}/${devPort}/strict`, {
        headers: { cookie, host: at.host },
      });
      expect(strict.headers.get("content-security-policy")).toContain(
        `script-src 'unsafe-inline' ${at.origin}/p/${ws}/${devPort}/__perch/inspector.js`,
      );
    }
  });

  test("two shared previews open in one browser keep out of each other's way", async () => {
    const link = await world.share(cookie);
    const opened = await fetch(`${previews}/p/${ws}/${devPort}/?perch_share=${link.token}`);
    expect(opened.headers.getSetCookie().join()).toContain(`; Path=/p/${ws}/${devPort};`);
  });

  test("the preview listener is not itself a port to preview", async () => {
    const own = Number(new URL(previews).port);
    await until("the runner has seen it", () =>
      booted.runners.forWorkspace(ws).some((one) => one.ports.some((each) => each.port === own)),
    );
    expect((await world.list()).ports.map((one) => one.port)).not.toContain(own);
    const itself = await fetch(`${previews}/p/${ws}/${own}/`, { headers: { cookie } });
    expect(itself.status).toBe(403);
  });
});
