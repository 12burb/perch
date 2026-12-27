import { describe, expect, test } from "bun:test";
import {
  decodeTunnelFrame,
  encodeTunnelFrame,
  TUNNEL_BACKLOG,
  TUNNEL_PIECE,
  TUNNEL_WINDOW,
  type TunnelFrame,
  TunnelInflow,
  TunnelOutflow,
} from "../src/http-tunnel.ts";

/**
 * Task 1.19 (spec §7.6 `http.open`): the tunnel's frames. A stream carries text, an HTTP body does
 * not, and a preview serves plenty of images — so the one thing this must never do is mangle bytes.
 */

function roundTrip(frame: TunnelFrame): TunnelFrame | null {
  return decodeTunnelFrame(encodeTunnelFrame(frame));
}

describe("the preview tunnel's frames", () => {
  test("bytes survive, whatever they are", () => {
    const data = new Uint8Array([0, 255, 127, 128, 10, 13, 34, 92, 159, 146, 150]);
    const back = roundTrip({ kind: "bytes", data });
    expect(back?.kind).toBe("bytes");
    expect([...(back as { data: Uint8Array }).data]).toEqual([...data]);

    // Bigger than the chunk the encoder splits at, so the split itself is exercised.
    const big = new Uint8Array(20_000);
    for (let i = 0; i < big.length; i++) big[i] = i % 256;
    const large = roundTrip({ kind: "bytes", data: big }) as { data: Uint8Array };
    expect(large.data.byteLength).toBe(big.byteLength);
    expect([...large.data.subarray(19_990)]).toEqual([...big.subarray(19_990)]);

    expect(roundTrip({ kind: "bytes", data: new Uint8Array(0) })).toEqual({
      kind: "bytes",
      data: new Uint8Array(0),
    });
  });

  test("text keeps its colons, newlines and unicode", () => {
    const text = 'a:b\nc: {"vite":"hmr"} 🕊';
    expect(roundTrip({ kind: "text", text })).toEqual({ kind: "text", text });
  });

  test("a response head keeps its status, reason and repeated headers", () => {
    const frame: TunnelFrame = {
      kind: "head",
      status: 206,
      statusText: "Partial Content",
      headers: [
        ["content-type", "text/html"],
        ["set-cookie", "a=1"],
        ["set-cookie", "b=2"],
      ],
    };
    expect(roundTrip(frame)).toEqual(frame);
  });

  test("open, end, close and error", () => {
    expect(roundTrip({ kind: "open", protocol: "vite-hmr" })).toEqual({
      kind: "open",
      protocol: "vite-hmr",
    });
    expect(roundTrip({ kind: "end" })).toEqual({ kind: "end" });
    expect(roundTrip({ kind: "close", code: 1001, reason: "going away" })).toEqual({
      kind: "close",
      code: 1001,
      reason: "going away",
    });
    expect(roundTrip({ kind: "error", message: "connection refused" })).toEqual({
      kind: "error",
      message: "connection refused",
    });
  });

  test("a frame this side cannot read is dropped, not guessed at", () => {
    expect(decodeTunnelFrame("")).toBeNull();
    expect(decodeTunnelFrame("nonsense")).toBeNull();
    expect(decodeTunnelFrame("z:whatever")).toBeNull();
    expect(decodeTunnelFrame("h:not json")).toBeNull();
    expect(decodeTunnelFrame("h:{}")).toBeNull();
  });

  test("a head is checked field by field before a Response is built from it", () => {
    const head = (status: unknown, headers: unknown) =>
      decodeTunnelFrame(`h:${JSON.stringify({ status, statusText: "", headers })}`);
    // A Response carries an integer status from 200 to 599; anything else would throw in the api.
    expect(head(200, [])).toEqual({ kind: "head", status: 200, statusText: "", headers: [] });
    expect(head(599, [["x-a", "1"]])).toMatchObject({ status: 599, headers: [["x-a", "1"]] });
    expect(head(199, [])).toBeNull();
    expect(head(600, [])).toBeNull();
    expect(head(200.5, [])).toBeNull();
    expect(head("200", [])).toBeNull();
    // Every header is a pair of strings, or the head is not one.
    expect(head(200, [["x-a"]])).toBeNull();
    expect(head(200, [["x-a", 1]])).toBeNull();
    expect(head(200, [[1, "x"]])).toBeNull();
    expect(head(200, ["x-a: 1"])).toBeNull();
    expect(head(200, [["x-a", "1", "2"]])).toBeNull();
    expect(head(200, { "x-a": "1" })).toBeNull();
    expect(head(200, null)).toBeNull();
    // A status text of the wrong shape is dropped, not the head.
    expect(
      decodeTunnelFrame(`h:${JSON.stringify({ status: 204, statusText: 7, headers: [] })}`),
    ).toEqual({ kind: "head", status: 204, statusText: "", headers: [] });
    // A close with nothing in it still means closed, on the default code.
    expect(decodeTunnelFrame("c:{}")).toEqual({ kind: "close", code: 1000, reason: "" });
  });
});

describe("a body goes as fast as it is taken (ADR-0209)", () => {
  test("no more than a window is on the way, and what is taken makes room", async () => {
    const out = new TunnelOutflow(TUNNEL_WINDOW);
    let sent = 0;
    const sending = (async () => {
      for await (const piece of out.pieces(new Uint8Array(3 * TUNNEL_WINDOW))) {
        expect(piece.byteLength).toBeLessThanOrEqual(TUNNEL_PIECE);
        sent += piece.byteLength;
      }
    })();
    await Bun.sleep(1);
    expect(sent).toBe(TUNNEL_WINDOW);
    out.taken(TUNNEL_PIECE);
    await Bun.sleep(1);
    expect(sent).toBe(TUNNEL_WINDOW + TUNNEL_PIECE);
    // Nobody left to take the rest: whoever is sending is let go of.
    out.close();
    await sending;
    expect(sent).toBe(TUNNEL_WINDOW + TUNNEL_PIECE);
  });

  test("with a side that names no window, all of it goes", async () => {
    let sent = 0;
    for await (const piece of new TunnelOutflow(undefined).pieces(
      new Uint8Array(3 * TUNNEL_WINDOW),
    )) {
      sent += piece.byteLength;
    }
    expect(sent).toBe(3 * TUNNEL_WINDOW);
  });

  test("what arrives is acknowledged when it is read, not when it comes", async () => {
    let acknowledged = 0;
    const inflow = new TunnelInflow({ ack: (bytes) => (acknowledged += bytes), leave: () => {} });
    for (let at = 0; at < TUNNEL_WINDOW; at += TUNNEL_PIECE)
      inflow.push(new Uint8Array(TUNNEL_PIECE));
    inflow.end();
    await Bun.sleep(1);
    expect(acknowledged).toBe(0);
    expect((await new Response(inflow.body).arrayBuffer()).byteLength).toBe(TUNNEL_WINDOW);
    expect(acknowledged).toBe(TUNNEL_WINDOW);
    expect(roundTrip({ kind: "ack", bytes: TUNNEL_WINDOW })).toEqual({
      kind: "ack",
      bytes: TUNNEL_WINDOW,
    });
    expect(decodeTunnelFrame("a:-1")).toBeNull();
  });

  test("a body that broke off is an error, and one nobody holds back is ended", async () => {
    const broken = new TunnelInflow({ ack: () => {}, leave: () => {} });
    broken.push(new Uint8Array(3));
    broken.fail(new Error("cut short"));
    await expect(new Response(broken.body).arrayBuffer()).rejects.toThrow("cut short");

    let left = 0;
    const flood = new TunnelInflow({ ack: () => {}, leave: () => (left += 1) });
    const piece = new Uint8Array(TUNNEL_BACKLOG / 4);
    for (let i = 0; i < 6; i += 1) flood.push(piece);
    expect(left).toBe(1);
  });
});
