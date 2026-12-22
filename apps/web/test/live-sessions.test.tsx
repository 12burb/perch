import { afterEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useLiveSessions } from "../src/code/sessions-list.tsx";
import { sessionsQuery } from "../src/lib/queries.ts";
import { resetSocket } from "../src/lib/ws.ts";
import { mount } from "./mini-dom.ts";

/** The sidebar's sessions say "Running" for as long as one runs, and no longer. */

class QuietSocket extends EventTarget {
  static readonly OPEN = 1;
  static last: QuietSocket | null = null;
  readyState = 0;
  constructor() {
    super();
    QuietSocket.last = this;
  }
  send(): void {}
  close(): void {}
}

const real = globalThis.WebSocket;
afterEach(() => Reflect.set(globalThis, "WebSocket", real));

test("a session's change of status has the project's list read again", async () => {
  Reflect.set(globalThis, "WebSocket", QuietSocket);
  const client = new QueryClient();
  const key = sessionsQuery("w", "p").queryKey;
  client.setQueryData(key, []);
  const Live = () => {
    useLiveSessions("w", "p");
    return null;
  };
  const page = await mount(
    <QueryClientProvider client={client}>
      <Live />
    </QueryClientProvider>,
  );
  const hear = (type: string, topic: string) =>
    QuietSocket.last?.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({ type, topic, seq: 1, ts: "", payload: { status: "idle" } }),
      }),
    );
  hear("message.created", "ws:w");
  hear("session.status", "ws:elsewhere");
  expect(client.getQueryState(key)?.isInvalidated).toBe(false);
  hear("session.status", "ws:w");
  expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  resetSocket();
  await page.unmount();
});
