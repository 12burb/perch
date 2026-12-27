import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { api } from "../src/lib/api.ts";
import { type BotRow, botsQuery, channelsQuery } from "../src/lib/queries.ts";
import { button, fire, mount, settled } from "./mini-dom.ts";

/**
 * An admin's list has the private channels that nobody is left in, to look into and to archive
 * (ADR-0220). What posts into a channel is refused there, so no form offers one, first of all or at all.
 */
const router = { ...(await import("@tanstack/react-router")) };
// The connections page reads how a sign-in ended from the address, and there is no page here.
mock.module("@tanstack/react-router", () => ({ ...router, useSearch: () => ({}) }));
const { BotCard } = await import("../src/components/bots-section.tsx");
const { ConnectionsSection } = await import("../src/components/connections-section.tsx");
const { WebhooksSection } = await import("../src/components/webhooks-section.tsx");

const get = spyOn(api, "GET");
const post = spyOn(api, "POST");
afterAll(() => {
  get.mockRestore();
  post.mockRestore();
  mock.module("@tanstack/react-router", () => router);
});

const github = {
  id: "github",
  name: "GitHub",
  lanes: ["github_app"],
  callback_url: "https://perch.example/callback",
  webhook: { secret_from: "perch", secret_hint: null },
};
const HAS: Record<string, unknown> = {
  connections: { connections: [] },
  "connection-providers": { providers: [github] },
  "oauth-clients": { clients: [] },
  webhooks: { webhooks: [] },
  runs: { runs: [] },
  tokens: { tokens: [] },
};
const channels = [
  { id: "c-left", name: "abandoned", type: "private", member: false, archived: false },
  { id: "c-old", name: "archive", type: "public", member: true, archived: true },
  { id: "c-open", name: "general", type: "public", member: false, archived: false },
  { id: "c-mine", name: "ours", type: "private", member: true, archived: false },
];

async function shown(node: ReactNode) {
  const answer = (data: unknown) =>
    ({ data, response: new Response(null, { status: 200 }) }) as never;
  get.mockImplementation((async (route: string) =>
    answer(HAS[route.split("/").at(-1) ?? ""] ?? {})) as never);
  post.mockImplementation((async () => answer({ reply: "Hello" })) as never);
  post.mockClear();
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, retry: false } },
  });
  client.setQueryData(channelsQuery("w").queryKey, channels as never);
  client.setQueryData(botsQuery("w").queryKey, [] as never);
  const page = await mount(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
  await settled(client);
  return page;
}

for (const [what, node] of [
  ["GitHub's card", <ConnectionsSection key="c" workspaceId="w" canAdmin />],
  ["the webhooks", <WebhooksSection key="w" workspaceId="w" />],
] as const) {
  test(`${what} offer the channels a card can go in, and no other`, async () => {
    const page = await shown(node);
    const rooms = page
      .all("option")
      .map((one) => one.textContent)
      .filter((name) => name?.startsWith("#"));
    expect(rooms).toEqual(["#general", "#ours"]);
    await page.unmount();
  });
}

test("a bot in no channel is tried in one that its maker can be in", async () => {
  const bot = { id: "b", name: "Deputy", handle: "deputy", spec: {}, budget: {}, channels: [] };
  const page = await shown(
    <BotCard workspaceId="w" bot={bot as unknown as BotRow} canAdmin canChange />,
  );
  const ask = page.all("input").find((one) => one.getAttribute("id") === "test-b");
  await fire(ask, "onChange", { target: { value: "Hi" } });
  await fire(button(page, "Ask"), "onClick");
  expect(post.mock.calls.at(-1)?.[1]).toMatchObject({ body: { channel_id: "c-old" } });
  await page.unmount();
});
