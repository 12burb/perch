import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BotTokens } from "../src/components/bots-section.tsx";
import { botTokensQuery } from "../src/lib/queries.ts";
import { mount } from "./mini-dom.ts";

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
