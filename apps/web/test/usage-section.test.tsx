import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { UsageSection } from "../src/components/usage-section.tsx";
import { budgetsQuery, usageQuery } from "../src/lib/queries.ts";
import { mount } from "./mini-dom.ts";

/** Spending: a list that leaves some of it out says so, because the total beside it does not. */
test("a list of only the most expensive says that it is one", async () => {
  const slice = (key: string) => ({
    key,
    calls: 1,
    input_tokens: 1,
    output_tokens: 1,
    cost_usd: 1,
  });
  const show = async (truncated: boolean) => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
    client.setQueryData(usageQuery("w", "model").queryKey, {
      group_by: "model" as const,
      total_usd: 250,
      slices: [slice("one"), slice("two")],
      truncated,
    });
    client.setQueryData(budgetsQuery("w").queryKey, { budgets: [] });
    const page = await mount(
      <QueryClientProvider client={client}>
        <UsageSection workspaceId="w" canAdmin={false} />
      </QueryClientProvider>,
    );
    const said = page.all("p").map((one) => one.textContent);
    await page.unmount();
    return said;
  };
  const note = "These are the 2 that cost the most. The total counts all of them.";
  expect(await show(true)).toContain(note);
  expect(await show(false)).not.toContain(note);
});
