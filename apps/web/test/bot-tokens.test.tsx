import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "../src/lib/api.ts";
import { type BotRow, botRunsQuery, botTokensQuery, channelsQuery } from "../src/lib/queries.ts";
import { button, fire, mount, PlainDialog, settled } from "./mini-dom.ts";

const ui = { ...(await import("@perch/ui")) };
mock.module("@perch/ui", () => ({ ...ui, Dialog: PlainDialog }));
const { BotCard, BotTokens } = await import("../src/components/bots-section.tsx");
afterAll(() => {
  mock.module("@perch/ui", () => ui);
});

/** A bot's tokens on its card: which of them work, whose they are, and why one does not (ADR-0199). */

const token = (name: string, more: Record<string, unknown> = {}) => ({
  id: name,
  name,
  hint: "pbot_…1234",
  scopes: ["chat:read"],
  last_used_at: "2026-12-24T00:00:00.000Z",
  expires_at: null,
  created_at: "2026-12-01T00:00:00.000Z",
  created_by: { user_id: "u", name: "Di" },
  ended: null,
  ...more,
});

const scribe: BotRow = {
  id: "b",
  handle: "scribe",
  name: "Scribe",
  level: "spec",
  orchestrator: false,
  created_at: "2026-12-01T00:00:00.000Z",
  spec: {},
  owner_id: "u",
  visibility: "workspace",
  status: "paused",
  source_error: "bots/scribe/bot.yaml is not in the repository any more",
  budget: {},
  channels: [],
};

test("a token that ended says why and what to do, and one that works says whose it is", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  client.setQueryData(botTokensQuery("w", "b").queryKey, [
    token("ci"),
    token("newsroom", { ended: "maker_left" }),
    token("laptop", { ended: "expired", expires_at: "2026-12-20T00:00:00.000Z" }),
    token("orphan", { ended: "maker_left", created_by: null }),
  ] as never);
  const page = await mount(
    <QueryClientProvider client={client}>
      <BotTokens workspaceId="w" botId="b" />
    </QueryClientProvider>,
  );
  const rows = page.all("li").map((row) => row.textContent ?? "");
  expect(rows).toHaveLength(4);
  expect(rows[0]).toContain("made by Di");
  expect(rows[0]).not.toContain("Ended");
  expect(rows[1]).toContain("Ended: Di left the workspace. Create a new one.");
  expect(rows[2]).toContain("Ended: it expired on");
  expect(rows[3]).toContain("Ended: whoever made it left the workspace. Create a new one.");
  await page.unmount();
});

test("a bot its repository switched off says why, and deleting one is asked about first", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  client.setQueryData(botTokensQuery("w", "b").queryKey, []);
  client.setQueryData(botRunsQuery("w", "b").queryKey, []);
  client.setQueryData(channelsQuery("w").queryKey, [] as never);
  const bot = scribe;
  const gone = spyOn(api, "DELETE").mockImplementation((async () => ({
    response: new Response(null, { status: 204 }),
  })) as never);
  const page = await mount(
    <QueryClientProvider client={client}>
      <BotCard workspaceId="w" bot={bot} canAdmin canChange />
    </QueryClientProvider>,
  );
  try {
    expect(page.text()).toContain("bots/scribe/bot.yaml is not in the repository any more");
    await fire(button(page, "Delete"), "onClick");
    expect(gone).not.toHaveBeenCalled();
    expect(page.text()).toContain("Delete Scribe?");
    await fire(button(page, "Delete the bot"), "onClick");
    await settled(client);
    expect(String(gone.mock.calls[0]?.[0])).toBe("/api/workspaces/{ws}/bots/{bot}");
    expect(page.all("dialog")).toHaveLength(0);
  } finally {
    await page.unmount();
    gone.mockRestore();
  }
});

test("a bot that runs outside Perch has no test chat: nothing here could answer it", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  client.setQueryData(botTokensQuery("w", "b").queryKey, []);
  client.setQueryData(botRunsQuery("w", "b").queryKey, []);
  client.setQueryData(channelsQuery("w").queryKey, [] as never);
  for (const [level, asks] of [
    ["ui", true],
    ["external", false],
  ] as const) {
    const page = await mount(
      <QueryClientProvider client={client}>
        <BotCard workspaceId="w" bot={{ ...scribe, level }} canAdmin canChange />
      </QueryClientProvider>,
    );
    const buttons = page.all("button").map((one) => one.textContent);
    await page.unmount();
    expect(buttons.includes("Ask")).toBe(asks);
  }
});
