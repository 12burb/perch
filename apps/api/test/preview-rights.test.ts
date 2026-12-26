import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@perch/db";
import { SHARE_MAX_MS } from "@perch/preview";
import { eq } from "drizzle-orm";
import { type PreviewWorld, startPreviewWorld, until } from "./fixtures/preview-world.ts";

/**
 * A preview ends with the right it was opened by (ADR-0197). Who may open one is asked when it is
 * opened; a link lasts up to thirty days, and a socket for as long as a tab is left open.
 */

let world: PreviewWorld;

beforeAll(async () => {
  world = await startPreviewWorld();
}, 60_000);

afterAll(async () => {
  await world.stop();
});

describe("who is let in stops being let in", () => {
  test("a share link ends when the person who made it leaves the workspace", async () => {
    const { devPort, list, member, previews, remove, share, ws } = world;
    const robin = await member("Robin");
    const link = await share(robin.cookie);
    const open = () => fetch(`${previews}/p/${ws}/${devPort}/?perch_share=${link.token}`);
    expect((await open()).status).toBe(200);
    expect((await list()).shares.map((one) => one.id)).toContain(link.id);
    expect(await remove(robin.id)).toBe(204);
    expect((await open()).status).toBe(403);
    // And it is off the list the others see: a link that opens nothing is not one to manage.
    expect((await list()).shares.map((one) => one.id)).not.toContain(link.id);
  }, 30_000);

  test("a removed member's open preview sockets close, and nobody else's", async () => {
    const { cookie, member, openEvents, openSocket, remove, share } = world;
    const jay = await member("Jay");
    const link = await share(jay.cookie);
    const theirs = await openSocket({ cookie: jay.cookie });
    const guest = await openSocket({}, `?perch_share=${link.token}`);
    const owner = await openSocket({ cookie });
    // An event stream is the same open door, whatever protocol it is spoken in.
    const events = await openEvents({ cookie: jay.cookie });

    expect(await remove(jay.id)).toBe(204);
    await until("the member's socket closed", () => theirs.state.closed !== null, 2_000);
    await until("the socket their link opened closed", () => guest.state.closed !== null, 2_000);
    expect(theirs.state.closed).toBe(1008);
    await until("the member's event stream ended", () => events.state.ended, 2_000);

    owner.socket.send("still here");
    await until("the owner's socket answers", () => owner.said.includes("echo:still here"));
    owner.socket.close();
  }, 30_000);

  test("revoking a link closes what was opened through it", async () => {
    const { call, cookie, openSocket, share } = world;
    const link = await share(cookie);
    const guest = await openSocket({}, `?perch_share=${link.token}`);
    const gone = await call(`/api/preview-shares/${link.id}`, cookie, { method: "DELETE" });
    expect(gone.status).toBe(204);
    await until("the guest's socket closed", () => guest.state.closed !== null, 2_000);
  }, 30_000);
});

/**
 * And with the credential: a page left open outlives a sign-out as easily as a removal. What the tab
 * was let in by is the session or api token itself, or a ticket, which carries the one it was minted
 * for (ADR-0199).
 */
describe("what let it in ends", () => {
  /** Everything one way in can have open at once, all of it talking. */
  async function openAll(headers: Record<string, string>, query = "") {
    const socket = await world.openSocket(headers, query);
    const events = await world.openEvents(headers, query);
    return {
      async closed(why: string) {
        await until(`${why}: the socket closed`, () => socket.state.closed !== null, 2_000);
        expect(socket.state.closed).toBe(1008);
        await until(`${why}: the event stream ended`, () => events.state.ended, 2_000);
      },
      async open() {
        const said = `still here ${crypto.randomUUID()}`;
        socket.socket.send(said);
        await until("the socket answers", () => socket.said.includes(`echo:${said}`));
        expect(events.state.ended).toBe(false);
      },
      async leave() {
        socket.socket.close();
        await events.leave();
      },
    };
  }

  async function ticketQuery(headers: Record<string, string>): Promise<string> {
    const { base, devPort, ws } = world;
    const projects = await fetch(`${base}/api/workspaces/${ws}/projects`, { headers });
    const [project] = ((await projects.json()) as { projects: { id: string }[] }).projects;
    const listed = await fetch(`${base}/api/workspaces/${ws}/projects/${project?.id}/previews`, {
      headers,
    });
    const { ports } = (await listed.json()) as { ports: { port: number; ticket: string }[] };
    return `?perch_preview=${ports.find((one) => one.port === devPort)?.ticket}`;
  }

  /** What an address answers to a new request. */
  const answers = async (headers: Record<string, string>, query = "") =>
    (await fetch(`${world.previews}/p/${world.ws}/${world.devPort}/${query}`, { headers })).status;

  /** Whether a new socket is let in: 101, or what it is refused with. */
  const upgrades = async (headers: Record<string, string>, query = "") =>
    (
      await fetch(`${world.previews}/p/${world.ws}/${world.devPort}/hmr${query}`, {
        headers: {
          ...headers,
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": btoa("0123456789abcdef"),
        },
      })
    ).status;

  test("signing out closes what the session and its ticket opened, and nobody else's", async () => {
    const kai = await world.member("Kai");
    const query = await ticketQuery({ cookie: kai.cookie });
    const bySession = await openAll({ cookie: kai.cookie });
    const byTicket = await openAll({}, query);
    const owner = await openAll({ cookie: world.cookie });
    expect(await answers({}, query)).toBe(200);

    await world.signOut(kai.cookie);
    await bySession.closed("the session");
    await byTicket.closed("its ticket");
    await owner.open();
    await owner.leave();
    // The cookie reads as signed in for a few minutes more; what lets anything in is the row.
    expect(await upgrades({ cookie: kai.cookie })).toBe(403);
    expect(await answers({ cookie: kai.cookie })).toBe(403);
    expect(await upgrades({}, query)).toBe(403);
    expect(await answers({}, query)).toBe(403);
    // A share is a way in of its own, whoever else the browser says it was.
    const link = await world.share(world.cookie);
    const guest = await openAll({ cookie: kai.cookie }, `?perch_share=${link.token}`);
    await guest.open();
    await guest.leave();
  }, 30_000);

  test("revoking an api token closes what it and its ticket opened", async () => {
    const lee = await world.member("Lee");
    const made = await world.call<{ id: string; token: string }>("/api/me/tokens", lee.cookie, {
      method: "POST",
      json: { name: "preview", scopes: ["read"] },
    });
    expect(made.status).toBe(201);
    const headers = { authorization: `Bearer ${made.body.token}` };
    const query = await ticketQuery(headers);
    const byToken = await openAll(headers);
    const byTicket = await openAll({}, query);
    const bySession = await openAll({ cookie: lee.cookie });

    const gone = await world.call(`/api/me/tokens/${made.body.id}`, lee.cookie, {
      method: "DELETE",
    });
    expect(gone.status).toBe(204);
    await byToken.closed("the token");
    await byTicket.closed("its ticket");
    // The same person's session is another credential.
    await bySession.open();
    await bySession.leave();
    expect(await upgrades({}, query)).toBe(403);
  }, 30_000);

  test("a token that runs out ends what its ticket opened, on the hour and not a minute later", async () => {
    const mia = await world.member("Mia");
    const made = await world.call<{ id: string; token: string }>("/api/me/tokens", mia.cookie, {
      method: "POST",
      json: { name: "short", scopes: ["read"] },
    });
    const expiresAt = new Date(Date.now() + 1_500);
    await world.booted.db.db
      .update(schema.apiTokens)
      .set({ expiresAt })
      .where(eq(schema.apiTokens.id, made.body.id));
    const query = await ticketQuery({ authorization: `Bearer ${made.body.token}` });
    const byTicket = await openAll({}, query);
    await byTicket.closed("the token's hour");
    expect(Date.now()).toBeGreaterThanOrEqual(expiresAt.getTime());
  }, 30_000);

  test("a share's hour closes what was opened through it, and not another share's", async () => {
    const link = await world.share(world.cookie);
    const other = await world.share(world.cookie);
    const expiresAt = new Date(Date.now() + 1_500);
    // The longest a share may last is longer than one timer can wait.
    const longest = new Date(Date.now() + SHARE_MAX_MS);
    for (const [id, until] of [
      [link.id, expiresAt],
      [other.id, longest],
    ] as const) {
      await world.booted.db.db
        .update(schema.previewShares)
        .set({ expiresAt: until })
        .where(eq(schema.previewShares.id, id));
    }
    const guest = await openAll({}, `?perch_share=${link.token}`);
    const longer = await openAll({}, `?perch_share=${other.token}`);
    await guest.closed("the share");
    expect(Date.now()).toBeGreaterThanOrEqual(expiresAt.getTime());
    await longer.open();
    await longer.leave();
    expect(await answers({}, `?perch_share=${link.token}`)).toBe(403);
  }, 30_000);
});
