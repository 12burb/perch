import { afterEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SessionsSection, useLiveSessions } from "../src/code/sessions-list.tsx";
import { agentsQuery, meQuery, modelProfilesQuery, sessionsQuery } from "../src/lib/queries.ts";
import { resetSocket } from "../src/lib/ws.ts";
import { AgentsSection } from "../src/shell/agents.tsx";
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

test("a session that waits needs its owner, and says so to nobody else", async () => {
  Reflect.set(globalThis, "WebSocket", QuietSocket);
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  client.setQueryData(meQuery.queryKey, { id: "bob" } as never);
  client.setQueryData(modelProfilesQuery("w").queryKey, []);
  const waits = (id: string, user_id: string) => ({
    id,
    user_id,
    kind: "session",
    title: `${user_id}'s`,
    status: "needs_you",
    state: "needs_you",
    url: "/w/code/p",
  });
  const both = [waits("1", "ann"), waits("2", "bob")];
  client.setQueryData(sessionsQuery("w", "p").queryKey, both as never);
  client.setQueryData(agentsQuery("w").queryKey, { agents: both } as never);
  const page = await mount(
    <QueryClientProvider client={client}>
      <SessionsSection workspaceId="w" projectId="p" activeSessionId={null} onOpen={() => {}} />
      <AgentsSection workspaceId="w" />
    </QueryClientProvider>,
  );
  const said = page
    .all("li")
    .map((one) => one.textContent ?? "")
    .filter((text) => text.includes("'s"));
  expect(said).toHaveLength(4);
  for (const text of said) {
    expect(text).toContain(text.includes("bob's") ? "Needs you" : "Waiting");
  }
  resetSocket();
  await page.unmount();
});
