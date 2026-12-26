import { afterEach, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PendingInvites } from "../src/components/pending-invites.tsx";
import { api } from "../src/lib/api.ts";
import { invitesQuery, membersQuery } from "../src/lib/queries.ts";
import { resetSocket } from "../src/lib/ws.ts";
import { fire, mount } from "./mini-dom.ts";

/** The invites that are out, whoever sent them, and Cancel beside each (ADR-0199). */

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
const get = spyOn(api, "GET");
const del = spyOn(api, "DELETE");
afterEach(() => {
  Reflect.set(globalThis, "WebSocket", real);
  get.mockReset();
  del.mockReset();
});

const invite = (id: string, email: string, by: string | null) => ({
  id,
  email,
  role: "admin" as const,
  expires_at: "2026-12-31T00:00:00.000Z",
  created_at: "2026-12-24T00:00:00.000Z",
  invited_by: by ? { user_id: "u", name: by } : null,
});

test("lists what is out, cancels one, and reads the list again when somebody else changes it", async () => {
  Reflect.set(globalThis, "WebSocket", QuietSocket);
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  const invites = invitesQuery("w").queryKey;
  client.setQueryData(invites, [
    invite("one", "cy@example.test", "Ada"),
    invite("two", "di@example.test", null),
  ]);
  client.setQueryData(membersQuery("w").queryKey, []);
  const page = await mount(
    <QueryClientProvider client={client}>
      <PendingInvites workspaceId="w" />
    </QueryClientProvider>,
  );
  const rows = page.all("li").map((row) => row.textContent);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toContain("cy@example.test");
  expect(rows[0]).toContain("From Ada");
  expect(rows[1]).not.toContain("From");

  del.mockResolvedValue({ response: new Response(null, { status: 204 }) } as never);
  get.mockResolvedValue({
    data: { invites: [invite("two", "di@example.test", null)] },
    response: new Response(null, { status: 200 }),
  } as never);
  await fire(page.all("button")[0], "onClick", {});
  await Bun.sleep(10);
  expect(del.mock.calls[0]?.[1]).toMatchObject({ params: { path: { ws: "w", invite: "one" } } });
  expect(page.all("li").map((row) => row.textContent)).toHaveLength(1);

  const hear = (type: string, topic = "ws:w") => {
    get.mockClear();
    QuietSocket.last?.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({ type, topic, seq: 1, ts: "", payload: {} }),
      }),
    );
    return get.mock.calls.length;
  };
  expect(hear("message.created")).toBe(0);
  expect(hear("invite.created", "ws:elsewhere")).toBe(0);
  expect(hear("invite.cancelled")).toBe(1);
  await Bun.sleep(5);
  expect(hear("member.added")).toBe(1);
  expect(client.getQueryState(membersQuery("w").queryKey)?.isInvalidated).toBe(true);
  resetSocket();
  await page.unmount();
});
