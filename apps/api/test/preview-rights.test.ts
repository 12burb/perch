import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
    const { cookie, devPort, member, openSocket, previews, remove, share, ws } = world;
    const jay = await member("Jay");
    const link = await share(jay.cookie);
    const theirs = await openSocket({ cookie: jay.cookie });
    const guest = await openSocket({}, `?perch_share=${link.token}`);
    const owner = await openSocket({ cookie });
    const events = await fetch(`${previews}/p/${ws}/${devPort}/events`, {
      headers: { cookie: jay.cookie },
    });
    const reader = events.body?.getReader();
    expect(new TextDecoder().decode((await reader?.read())?.value)).toContain("tick");

    expect(await remove(jay.id)).toBe(204);
    await until("the member's socket closed", () => theirs.state.closed !== null, 2_000);
    await until("the socket their link opened closed", () => guest.state.closed !== null, 2_000);
    expect(theirs.state.closed).toBe(1008);
    // An event stream is the same open door, whatever protocol it is spoken in.
    const ended = (async () => {
      try {
        while (!(await reader?.read())?.done);
      } catch {
        // Cut off is ended too.
      }
      return true;
    })();
    expect(await Promise.race([ended, Bun.sleep(2_000).then(() => false)])).toBe(true);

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
