import { expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { UsageSection } from "../src/components/usage-section.tsx";
import { api } from "../src/lib/api.ts";
import { botsQuery, budgetsQuery, membersQuery, usageQuery } from "../src/lib/queries.ts";
import { mount } from "./mini-dom.ts";

/** Spending: a list that leaves some of it out says so, because the total beside it does not. */
test("a list of only the most expensive says that it is one", async () => {
  const slice = (key: string) => ({
    key,
    calls: 1,
    estimated_calls: 0,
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
    client.setQueryData(membersQuery("w").queryKey, []);
    client.setQueryData(botsQuery("w").queryKey, []);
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

test("what Perch had to count itself is marked as an estimate", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  const slice = (key: string, estimated_calls: number) => ({
    key,
    calls: 2,
    estimated_calls,
    input_tokens: 1,
    output_tokens: 1,
    cost_usd: 1,
  });
  const show = async (slices: ReturnType<typeof slice>[]) => {
    const usage = { group_by: "model" as const, total_usd: 3, slices, truncated: false };
    client.setQueryData(usageQuery("w", "model").queryKey, usage);
    client.setQueryData(budgetsQuery("w").queryKey, { budgets: [] });
    client.setQueryData(membersQuery("w").queryKey, []);
    client.setQueryData(botsQuery("w").queryKey, []);
    const page = await mount(
      <QueryClientProvider client={client}>
        <UsageSection workspaceId="w" canAdmin={false} />
      </QueryClientProvider>,
    );
    // The last of the four columns.
    const costs = page.all("td").map((cell) => cell.textContent);
    const said = page.all("p").map((one) => one.textContent);
    await page.unmount();
    return { costs: costs.filter((_, at) => at % 4 === 3), said };
  };
  const why =
    "Where a provider does not say how many tokens a call used, Perch counts them itself, roughly.";
  const some = await show([slice("counted", 0), slice("half", 1), slice("silent", 2)]);
  expect(some.costs).toEqual(["$1.00", "$1.00 partly estimated", "$1.00 estimated"]);
  expect(some.said).toContain(why);
  expect((await show([slice("counted", 0)])).said).not.toContain(why);
});

test("the last 30 days, as the total is called, is what is asked for", async () => {
  const get = spyOn(api, "GET");
  // All the files run in one process, and one before this may have left its own calls on it.
  get.mockClear();
  get.mockResolvedValue({
    data: { group_by: "model", total_usd: 0, slices: [], truncated: false },
    response: new Response(),
  } as never);
  try {
    await new QueryClient().fetchQuery(usageQuery("w", "model"));
    // By its address: a page an earlier test file left behind may still be asking for something.
    const calls = get.mock.calls as unknown as [string, { params: { query: { from?: string } } }][];
    const asked = calls.find(([path]) => path === "/api/workspaces/{ws}/usage")?.[1];
    const from = Date.parse(asked?.params.query.from ?? "");
    expect(Math.abs(Date.now() - 30 * 86_400_000 - from)).toBeLessThan(60_000);
  } finally {
    get.mockRestore();
  }
});
