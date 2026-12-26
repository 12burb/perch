import { describe, expect, test } from "bun:test";
import type { WSContext } from "hono/ws";
import { StreamHub } from "../src/runners/streams.ts";

/** The stream hub at shutdown (ADR-0163): nothing awaiting a runner's socket is left hanging. */
describe("the stream hub", () => {
  test("closing the hub fails what was still waiting, rather than leaving it pending for ever", async () => {
    const hub = new StreamHub(60_000);
    const waiting = hub.open("runner-1", "token-1");
    expect(hub.pending).toBe(1);
    hub.closeAll();
    await expect(waiting).rejects.toThrow("the api is shutting down");
    expect(hub.pending).toBe(0);
  });

  test("a stream nobody asked for within the wait is closed, and a late claim finds nothing", async () => {
    const hub = new StreamHub(10);
    const waiting = hub.open("runner-1", "token-2");
    await expect(waiting).rejects.toThrow("did not open stream token-2");
    expect(hub.pending).toBe(0);
  });

  test("a runner taken out of the workspace loses its open streams too, and nobody else's (ADR-0199)", async () => {
    const hub = new StreamHub(60_000);
    const closed: string[] = [];
    const socket = (name: string) =>
      ({ readyState: 1, send() {}, close: () => closed.push(name) }) as unknown as WSContext;
    const open = async (runner: string, token: string) => {
      const claimed = hub.open(runner, token);
      hub.attach(runner, token, socket(token));
      return await claimed;
    };
    const theirs = await open("runner-1", "theirs");
    const other = await open("runner-2", "other");
    hub.attach("runner-1", "early", socket("early"));
    const waiting = hub.open("runner-1", "waiting");
    hub.closeRunner("runner-1");
    expect(theirs.closed).toBe(true);
    expect(other.closed).toBe(false);
    expect(closed.sort()).toEqual(["early", "theirs"]);
    await expect(waiting).rejects.toThrow("no longer one of this workspace's");
    expect(hub.pending).toBe(0);
  });
});
