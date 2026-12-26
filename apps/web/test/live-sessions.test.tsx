import { afterEach, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SessionsSection, useLiveSessions } from "../src/code/sessions-list.tsx";
import { api } from "../src/lib/api.ts";
import { agentsQuery, meQuery, modelProfilesQuery, sessionsQuery } from "../src/lib/queries.ts";
import { resetSocket } from "../src/lib/ws.ts";
import { AgentsSection } from "../src/shell/agents.tsx";
import { fire, mount } from "./mini-dom.ts";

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

test("the new-session form says what an engine cannot do, and offers its own choice of model", async () => {
  Reflect.set(globalThis, "WebSocket", QuietSocket);
  const post = spyOn(api, "POST").mockResolvedValue({
    data: { id: "s" },
    response: new Response(null, { status: 201 }),
  } as never);
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  client.setQueryData(meQuery.queryKey, { id: "bob" } as never);
  client.setQueryData(sessionsQuery("w", "p").queryKey, []);
  const brain = (id: string, credential_removed: boolean) => ({ id, name: id, credential_removed });
  client.setQueryData(modelProfilesQuery("w").queryKey, [
    brain("Cloud", false),
    brain("Old", true),
  ] as never);
  const page = await mount(
    <QueryClientProvider client={client}>
      <SessionsSection workspaceId="w" projectId="p" activeSessionId={null} onOpen={() => {}} />
    </QueryClientProvider>,
  );
  await fire(
    page.all("button").find((one) => one.textContent === "New session"),
    "onClick",
  );
  const form = () => page.all("form")[0]?.textContent ?? "";
  // An ACP agent may not have the model; OpenCode is told of it; a CLI has nobody to ask.
  expect(form()).toContain("One that does not have it says so");
  const [engine, model] = page.all("select");
  await fire(engine, "onChange", { target: { value: "opencode" } });
  expect(form()).not.toContain("One that does not have it says so");
  await fire(engine, "onChange", { target: { value: "cli-harness" } });
  expect(form()).toContain("no connections, no browser");
  // A brain whose credential is gone is there to be seen, and not to be picked.
  const options = page.all("option").filter((one) => one.textContent?.includes("Old"));
  expect(options.map((one) => one.textContent)).toEqual(["Old (its credential was removed)"]);
  expect(options[0]?.getAttribute("disabled")).not.toBeNull();
  await fire(model, "onChange", { target: { value: "own" } });
  await fire(page.all("form")[0], "onSubmit");
  expect(post.mock.calls[0]?.[1]).toMatchObject({
    body: { engine: "cli-harness", model: { provider: "engine", model_id: "default" } },
  });
  post.mockRestore();
  resetSocket();
  await page.unmount();
});
